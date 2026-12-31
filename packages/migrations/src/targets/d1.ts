import { Q } from "@jakub.knejzlik/ts-query";
import { INSERT_LEDGER, now, READ_LEDGER, type LedgerRow, type Target } from "../target.js";
import { readableRefusal, SQLITE_LEDGER, SQLITE_SCHEMA, sqliteSchema, type SQLiteObject } from "./sqlite-common.js";
import { prepareSQLite } from "./sqlite-rebuild.js";

/** The part of a D1 binding that migrations use. */
export interface D1Like {
  prepare(sql: string): D1StatementLike;
  batch(statements: any[]): Promise<unknown>;
}
export interface D1StatementLike {
  bind(...values: any[]): any;
  run(): Promise<unknown>;
  all(): Promise<{ results: unknown[] }>;
}

export const d1 = (db: D1Like): Target => ({
  flavor: Q.flavors.sqlite,
  createLedger: async () => void (await db.prepare(SQLITE_LEDGER).run()),
  readLedger: async () => (await db.prepare(READ_LEDGER).all()).results as LedgerRow[],
  readSchema: async () => sqliteSchema((await db.prepare(SQLITE_SCHEMA).all()).results as SQLiteObject[]),
  // D1 has no lock. The ledger row goes first, so the slower of two runs fails before it changes anything.
  exclusively: (run) => run(),
  prepare: (migration) => prepareSQLite(migration, async (sql) => (await db.prepare(sql).all()).results),
  // D1 refuses BEGIN and COMMIT. A batch is its only transaction.
  async apply(rows, statements) {
    try {
      await db.batch([
        ...rows.map((row) => db.prepare(INSERT_LEDGER).bind(row.name, row.checksum, now())),
        ...statements.map((statement) => db.prepare(statement)),
      ]);
    } catch (error) {
      throw readableRefusal(error);
    }
  },
});
