import { Q } from "@jakub.knejzlik/ts-query";
import { INSERT_LEDGER, now, READ_LEDGER, type LedgerRow, type Target } from "../target.js";
import { readableRefusal, SQLITE_LEDGER, SQLITE_SCHEMA, sqliteSchema, type SQLiteObject } from "./sqlite-common.js";
import { prepareSQLite } from "./sqlite-rebuild.js";

/** The part of a synchronous driver that migrations use. `DatabaseSync` of `node:sqlite` fits. */
export interface SQLiteLike {
  exec(sql: string): unknown;
  prepare(sql: string): { all(): unknown[]; run(...values: any[]): unknown };
}

export const sqlite = (db: SQLiteLike): Target => ({
  flavor: Q.flavors.sqlite,
  createLedger: async () => void db.exec(SQLITE_LEDGER),
  readLedger: async () => db.prepare(READ_LEDGER).all() as LedgerRow[],
  readSchema: async () => sqliteSchema(db.prepare(SQLITE_SCHEMA).all() as SQLiteObject[]),
  // The ledger row goes first, so the slower of two runs fails before it changes anything.
  exclusively: (run) => run(),
  prepare: (migration) => prepareSQLite(migration, async (sql) => db.prepare(sql).all()),
  async apply(rows, statements) {
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const row of rows) db.prepare(INSERT_LEDGER).run(row.name, row.checksum, now());
      for (const statement of statements) db.exec(statement);
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // SQLite has already rolled back after some errors.
      }
      throw readableRefusal(error);
    }
  },
});
