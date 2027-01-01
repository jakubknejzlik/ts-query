import { checksum, render, type Migration } from "./migration.js";
import { assertNoRaw } from "./raw.js";
import type { Target } from "./target.js";

export type MigrationErrorCode =
  | "duplicate"
  | "changed"
  | "missing"
  | "unfinished"
  | "not_empty"
  | "empty"
  | "failed"
  | "raw"
  | "invalid"
  | "dependency"
  | "incomplete";

const messages: Record<MigrationErrorCode, string> = {
  duplicate: "is in the list twice",
  changed: "was edited after it had been applied. Restore it and write a new migration",
  missing: "was applied to this database, but is not in the list",
  unfinished: "was interrupted. Check the database, then set applied_at in _migrations or delete the row",
  not_empty: "is already in the ledger, so this database cannot get a baseline",
  empty: "cannot be a baseline, because the database has no tables. Run `migrate` instead",
  failed: "failed",
  raw: "is not allowed with `allowRaw: false`",
  invalid: "does not fit the migrations before it",
  dependency: "breaks a dependency between packages",
  incomplete: "would leave schema.json incomplete, which `allowIncomplete: false` forbids",
};

export class MigrationError extends Error {
  constructor(
    readonly code: MigrationErrorCode,
    readonly key: string,
    options?: ErrorOptions
  ) {
    const cause = options?.cause instanceof Error ? `: ${options.cause.message}` : "";
    super(`Migration ${key} ${messages[code]}${cause}`, options);
    this.name = "MigrationError";
  }
}

export interface RawOptions {
  /** `false` refuses migrations with raw SQL: strings, and `Q.raw` inside a statement. Default `true`. */
  allowRaw?: boolean;
}

/** The migrations in the order in which they run. */
export function ordered(list: readonly Migration[], { allowRaw = true }: RawOptions): Migration[] {
  const keys = new Set<string>();
  for (const { key } of list) {
    if (keys.has(key)) throw new MigrationError("duplicate", key);
    keys.add(key);
  }
  const sorted = [...list].sort((a, b) => (a.key < b.key ? -1 : 1));
  if (!allowRaw)
    for (const { key, statements } of sorted)
      statements.forEach((statement, index) => {
        try {
          assertNoRaw(statement);
        } catch (error) {
          throw new MigrationError("raw", key, {
            cause: new Error(`statement ${index + 1}: ${(error as Error).message}`, { cause: error }),
          });
        }
      });
  return sorted;
}

async function prepare(target: Target, list: readonly Migration[], options: RawOptions) {
  return Promise.all(
    ordered(list, options).map(async (migration) => ({
      key: migration.key,
      row: { name: migration.key, checksum: await checksum(migration) },
      prepare: () => {
        if (target.prepare) return target.prepare(migration);
        const sql = render(migration, target.flavor);
        return async () => sql;
      },
    }))
  );
}

/**
 * Applies every migration that the database does not have yet, in the order of
 * their keys. Returns the keys applied by this run.
 */
export async function migrate(target: Target, list: readonly Migration[], options: RawOptions = {}): Promise<string[]> {
  const migrations = await prepare(target, list, options);
  await target.createLedger();
  return target.exclusively(async () => {
    // Check the whole history first: a run that must stop changes nothing.
    const ledger = await target.readLedger();
    const known = new Map(migrations.map((m) => [m.key, m.row.checksum]));
    for (const { name, checksum, applied_at } of ledger) {
      if (applied_at === null) throw new MigrationError("unfinished", name);
      if (!known.has(name)) throw new MigrationError("missing", name);
      if (known.get(name) !== checksum) throw new MigrationError("changed", name);
    }

    // Membership decides, not position: a migration older than the newest applied one still runs.
    const done = new Set(ledger.map((row) => row.name));
    // Prepare everything before the first change, so that an invalid definition stops the run too.
    const pending = migrations.filter((m) => !done.has(m.key)).map(({ key, row, prepare }) => ({ key, row, sql: prepare() }));
    const applied: string[] = [];
    for (const { key, row, sql } of pending) {
      try {
        await target.apply([row], await sql());
        applied.push(key);
      } catch (cause) {
        // Without a lock (SQLite, D1) another run may have been faster.
        const other = await target.readLedger().then(
          (rows) => rows.find((r) => r.name === key),
          () => undefined
        );
        if (other?.applied_at && other.checksum === row.checksum) continue;
        throw new MigrationError("failed", key, { cause });
      }
    }
    return applied;
  });
}

/**
 * Records migrations as applied without running them. For a database that had
 * the schema before it had migrations. Compare the schemas first.
 */
export async function baseline(target: Target, list: readonly Migration[], options: RawOptions = {}): Promise<void> {
  const migrations = await prepare(target, list, options);
  await target.createLedger();
  await target.exclusively(async () => {
    const [first] = await target.readLedger();
    if (first) throw new MigrationError("not_empty", first.name);
    const [oldest] = migrations;
    if (!oldest) return;
    if (!(await target.readSchema()).length) throw new MigrationError("empty", oldest.key);
    // All rows at once: after a half-recorded baseline, `migrate` would run the rest on real data.
    await target.apply(migrations.map((m) => m.row), []);
  });
}
