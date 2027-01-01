import { Q } from "@jakub.knejzlik/ts-query";
import { now, READ_LEDGER, type LedgerRow, type Target } from "../target.js";
import { sqliteSchema, type SQLiteObject } from "./sqlite-common.js";

/** The part of a `@duckdb/node-api` connection that migrations use. */
export interface DuckDBLike {
  run(sql: string, values?: any[]): Promise<unknown>;
  runAndReadAll(sql: string): Promise<{ getRowObjectsJson(): Record<string, unknown>[] }>;
}

// DuckDB writes these definitions itself, always in the same form, so their text can be compared as on SQLite.
const SCHEMA = [
  "SELECT 'table' AS type, table_name AS tbl_name, sql FROM duckdb_tables()",
  "SELECT 'index', table_name, sql FROM duckdb_indexes()",
  "SELECT 'view', view_name, sql FROM duckdb_views()",
  "SELECT 'sequence', sequence_name, sql FROM duckdb_sequences()",
]
  .map((select) => `${select} WHERE database_name = current_database() AND schema_name = current_schema()`)
  .join(" UNION ALL ");
const DATABASE = `
  SELECT database_name AS name, type, coalesce(path, database_name) AS place
  FROM duckdb_databases() WHERE database_name = current_database()`;

/** The last run on each database. Only one process can write to a DuckDB file, so a lock in memory is enough. */
const runs = new Map<string, Promise<unknown>>();

/** Needs a connection that nothing else uses during the run, because the transaction belongs to it. */
export function duckdb(db: DuckDBLike): Target {
  const read = async (sql: string) => (await db.runAndReadAll(sql)).getRowObjectsJson();
  const exclusively = async <T>(run: () => Promise<T>) => {
    const [database] = (await read(DATABASE)) as { name: string; type: string; place: string }[];
    // Others have no primary keys, and may not change two tables in one transaction.
    if (database?.type === "iceberg")
      throw new Error(`"${database.name}" is an Iceberg catalog. Use \`iceberg\` from @jakub.knejzlik/ts-query-migrations/iceberg`);
    if (database?.type !== "duckdb")
      throw new Error(`Migrations need a DuckDB database, but "${database?.name}" is ${database?.type ?? "unknown"}`);
    const { place } = database;
    const current = (runs.get(place) ?? Promise.resolve()).then(run);
    const settled = current.catch(() => {});
    runs.set(place, settled);
    return current.finally(() => {
      if (runs.get(place) === settled) runs.delete(place);
    });
  };
  return {
    flavor: Q.flavors.duckdb,
    // Two connections that create the same table at once fail even with IF NOT EXISTS.
    createLedger: () =>
      exclusively(async () => {
        await db.run(
          "CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, checksum TEXT NOT NULL, applied_at TEXT NOT NULL)"
        );
      }),
    readLedger: async () => (await read(READ_LEDGER)) as unknown as LedgerRow[],
    readSchema: async () =>
      sqliteSchema(((await read(SCHEMA)) as unknown as SQLiteObject[]).filter((row) => row.tbl_name !== "_migrations")),
    exclusively,
    async apply(rows, statements) {
      await db.run("BEGIN");
      try {
        for (const row of rows)
          await db.run("INSERT INTO _migrations (name, checksum, applied_at) VALUES ($1, $2, $3)", [
            row.name,
            row.checksum,
            now(),
          ]);
        for (const statement of statements) await db.run(statement);
        await db.run("COMMIT");
      } catch (error) {
        // A failed COMMIT has already ended the transaction.
        await db.run("ROLLBACK").catch(() => {});
        throw error;
      }
    },
  };
}
