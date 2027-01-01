import {
  migrate,
  MigrationError,
  schemaJson,
  type Migration,
} from "@jakub.knejzlik/ts-query-migrations";
import { sqlite } from "@jakub.knejzlik/ts-query-migrations/sqlite";
import sqlite3InitModule, { type Database } from "@sqlite.org/sqlite-wasm";

export interface Result {
  db: Database;
  tables: string[];
  /** Keys of the migrations that are in the database. */
  applied: string[];
  failed?: { key?: string; message: string };
  /** Of the applied migrations. */
  schema: string;
}

let module: ReturnType<typeof sqlite3InitModule> | undefined;

/** Runs the migrations in a new SQLite database in the page. */
export async function run(migrations: Migration[]): Promise<Result> {
  const sqlite3 = await (module ??= sqlite3InitModule());
  const db = new sqlite3.oo1.DB(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  const target = sqlite({
    exec: (sql) => db.exec(sql),
    prepare: (sql) => ({
      all: () => db.selectObjects(sql),
      run: (...bind) => db.exec({ sql, bind }),
    }),
  });

  let failed: Result["failed"];
  try {
    await migrate(target, migrations);
  } catch (error) {
    failed = {
      key: error instanceof MigrationError ? error.key : undefined,
      message: error instanceof Error ? error.message : String(error),
    };
  }
  const applied = (await target.readLedger()).map((row) => row.name);
  return {
    db,
    tables: db.selectValues(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
    ) as string[],
    applied,
    failed,
    schema: schemaJson(migrations.filter((m) => applied.includes(m.key))),
  };
}
