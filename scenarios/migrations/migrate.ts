/**
 * The smallest runner that follows docs/migrations.md. It exists to test the
 * procedure and is not part of the published package.
 */
import { createHash } from "node:crypto";
import type { Q } from "../../src/index";

export type Flavor = (typeof Q.flavors)[keyof typeof Q.flavors];

/** Anything built with ts-query, or a string with SQL that it cannot describe. */
export type Statement = string | { toSQL(flavor: Flavor): string; toJSON(): unknown };

export interface Migration {
  /** Unique, starts with a UTC time: yyyymmddhhmmss_what_changes */
  key: string;
  statements: readonly Statement[];
}

export interface LedgerRow {
  name: string;
  checksum: string;
  /** NULL only on MySQL: the migration started and nobody knows how it ended. */
  applied_at: string | null;
}

/** What the runner needs from a database. */
export interface Target {
  flavor: Flavor;
  createLedger(): Promise<void>;
  readLedger(): Promise<LedgerRow[]>;
  /**
   * Runs the statements and records the migration. When it fails, neither the
   * statements nor the ledger row may stay, except for MySQL (see databases.ts).
   */
  apply(row: { name: string; checksum: string }, statements: string[]): Promise<void>;
  /** Keeps other runners out while `run` works, where the database can do it. */
  exclusively<T>(run: () => Promise<T>): Promise<T>;
}

export class MigrationError extends Error {
  constructor(
    readonly code: "duplicate" | "changed" | "missing" | "unfinished" | "failed",
    readonly key: string,
    options?: ErrorOptions
  ) {
    const cause = options?.cause instanceof Error ? `: ${options.cause.message}` : "";
    super(`Migration ${key} ${code}${cause}`, options);
  }
}

export function migration(key: string, statements: readonly Statement[]): Migration {
  if (!/^\d{14}_[a-z0-9_]+$/.test(key)) throw new Error(`Invalid migration key ${key}`);
  return { key, statements };
}

/**
 * Covers the definition, not the SQL. A new version of ts-query may render the
 * same definition differently, and that must not look like an edited migration.
 */
export const checksum = ({ statements }: Migration) =>
  createHash("sha256").update(JSON.stringify(statements)).digest("hex");

/** The SQL that a migration runs, for example to show it in a review. */
export const render = ({ statements }: Migration, flavor: Flavor) =>
  statements.map((statement) => (typeof statement === "string" ? statement : statement.toSQL(flavor)));

/** Returns the keys applied by this run, in the order they ran. */
export async function migrate(target: Target, list: readonly Migration[]): Promise<string[]> {
  const migrations = [...list].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const known = new Map(migrations.map((m) => [m.key, m]));
  if (known.size !== migrations.length)
    throw new MigrationError("duplicate", migrations.find((m) => known.get(m.key) !== m)!.key);

  await target.createLedger();
  return target.exclusively(async (): Promise<string[]> => {
    // Check the whole history first: a run that must stop changes nothing.
    const ledger = await target.readLedger();
    for (const row of ledger) {
      const found = known.get(row.name);
      if (row.applied_at === null) throw new MigrationError("unfinished", row.name);
      if (!found) throw new MigrationError("missing", row.name);
      if (checksum(found) !== row.checksum) throw new MigrationError("changed", row.name);
    }

    // Membership decides, not position: a migration older than the newest applied one still runs.
    const done = new Set(ledger.map((row) => row.name));
    // Render everything first, so that an invalid definition stops the run before any change too.
    const pending = migrations
      .filter((m) => !done.has(m.key))
      .map((m) => ({ key: m.key, row: { name: m.key, checksum: checksum(m) }, sql: render(m, target.flavor) }));
    const applied: string[] = [];
    for (const { key, row, sql } of pending) {
      try {
        await target.apply(row, sql);
        applied.push(key);
      } catch (cause) {
        // Without a lock (SQLite, D1) another runner may have been faster.
        const other = await target
          .readLedger()
          .then((rows) => rows.find((r) => r.name === key))
          .catch(() => undefined);
        if (other?.applied_at && other.checksum === row.checksum) continue;
        throw new MigrationError("failed", key, { cause });
      }
    }
    return applied;
  });
}
