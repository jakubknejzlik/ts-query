/**
 * The smallest runner that follows docs/migrations.md. It exists to test the
 * procedure and is not part of the published package.
 */
import { createHash } from "node:crypto";

/** One committed SQL file. The file name is the key of the migration. */
export interface Migration {
  filename: string;
  sql: string;
}

export interface LedgerRow {
  filename: string;
  checksum: string;
  /** NULL only on MySQL: the migration started and nobody knows how it ended. */
  applied_at: string | null;
}

/** What the runner needs from a database. */
export interface Target {
  createLedger(): Promise<void>;
  readLedger(): Promise<LedgerRow[]>;
  /**
   * Runs the statements and records the migration. When it fails, neither the
   * statements nor the ledger row may stay, except for MySQL (see databases.ts).
   */
  apply(row: { filename: string; checksum: string }, statements: string[]): Promise<void>;
  /** Keeps other runners out while `run` works, where the database can do it. */
  exclusively<T>(run: () => Promise<T>): Promise<T>;
}

export class MigrationError extends Error {
  constructor(
    readonly code: "invalid_filename" | "changed" | "missing" | "unfinished" | "failed",
    readonly filename: string,
    options?: ErrorOptions
  ) {
    const cause = options?.cause instanceof Error ? `: ${options.cause.message}` : "";
    super(`Migration ${filename} ${code}${cause}`, options);
  }
}

export const BREAKPOINT = "--> statement-breakpoint";
// New files start with a UTC time (yyyymmddhhmmss). Shorter numbers of older projects sort before it.
const FILENAME = /^\d{4,14}_[a-zA-Z0-9_-]+\.sql$/;

export const checksum = (sql: string) => createHash("sha256").update(sql).digest("hex");

/** Splits on an explicit marker, so nothing here has to parse SQL. */
export const splitStatements = (sql: string) =>
  sql
    .split(BREAKPOINT)
    .map((statement) => statement.trim())
    .filter(Boolean);

const byFilename = (a: { filename: string }, b: { filename: string }) =>
  a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0;

/** Returns the file names applied by this run, in the order they ran. */
export async function migrate(target: Target, files: readonly Migration[]): Promise<string[]> {
  const migrations = [...files].sort(byFilename);
  for (const { filename } of migrations)
    if (!FILENAME.test(filename)) throw new MigrationError("invalid_filename", filename);

  await target.createLedger();
  return target.exclusively(async () => {
    // Check the whole history first: a run that must stop changes nothing.
    const ledger = await target.readLedger();
    const known = new Map(migrations.map((m) => [m.filename, m]));
    for (const row of ledger) {
      const migration = known.get(row.filename);
      if (row.applied_at === null) throw new MigrationError("unfinished", row.filename);
      if (!migration) throw new MigrationError("missing", row.filename);
      if (checksum(migration.sql) !== row.checksum) throw new MigrationError("changed", row.filename);
    }

    // Membership decides, not position: a file older than the newest applied one still runs.
    const done = new Set(ledger.map((row) => row.filename));
    const applied: string[] = [];
    for (const { filename, sql } of migrations) {
      if (done.has(filename)) continue;
      const row = { filename, checksum: checksum(sql) };
      try {
        await target.apply(row, splitStatements(sql));
        applied.push(filename);
      } catch (cause) {
        // Without a lock (SQLite, D1) another runner may have been faster.
        const other = await target
          .readLedger()
          .then((rows) => rows.find((r) => r.filename === filename))
          .catch(() => undefined);
        if (other?.applied_at && other.checksum === row.checksum) continue;
        throw new MigrationError("failed", filename, { cause });
      }
    }
    return applied;
  });
}
