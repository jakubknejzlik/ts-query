import { Q } from "@jakub.knejzlik/ts-query";
import { now, READ_LEDGER, type Target } from "../target.js";

/** The part of a `pg` client that migrations use. */
export interface PostgresLike {
  query(sql: string, values?: any[]): Promise<{ rows: any[] }>;
}

const LOCK = "hashtext(current_schema() || '._migrations')";
const SCHEMA = `
  SELECT table_name::text AS "table", 'column' AS kind,
      column_name || ' ' || format_type(a.atttypid, a.atttypmod) || ' nullable=' || is_nullable
        || ' default=' || coalesce(column_default, '-') || ' identity=' || coalesce(identity_generation, '-')
        || ' collation=' || coalesce(collation_name, '-') || ' generated=' || coalesce(generation_expression, '-') AS item
    FROM information_schema.columns
    JOIN pg_attribute a ON a.attrelid = format('%I.%I', table_schema, table_name)::regclass AND a.attname = column_name
    WHERE table_schema = current_schema() AND table_name <> '_migrations'
  UNION ALL
  SELECT r.relname::text, 'constraint', c.conname || ' ' || pg_get_constraintdef(c.oid)
    FROM pg_constraint c JOIN pg_class r ON r.oid = c.conrelid
    WHERE c.connamespace = current_schema()::regnamespace AND r.relname <> '_migrations'
  UNION ALL
  SELECT tablename::text, 'index', indexdef FROM pg_indexes
    WHERE schemaname = current_schema() AND tablename <> '_migrations'
  ORDER BY 1, 2, 3`;

/** Needs a single connected client. A pool would run the lock and the transaction on different connections. */
export function postgres(db: PostgresLike): Target {
  if ("totalCount" in db) throw new TypeError("Migrations need a single client, not a pool. Use `await pool.connect()`");
  const exclusively = async <T>(run: () => Promise<T>) => {
    await db.query(`SELECT pg_advisory_lock(${LOCK})`);
    // Losing the connection releases the lock too, and must not hide the original error.
    return run().finally(() => db.query(`SELECT pg_advisory_unlock(${LOCK})`).catch(() => {}));
  };
  return {
    flavor: Q.flavors.postgres,
    // Two runs that create the same table at once can fail even with IF NOT EXISTS.
    createLedger: () =>
      exclusively(async () => {
        await db.query(
          "CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, checksum TEXT NOT NULL, applied_at TEXT NOT NULL)"
        );
      }),
    readLedger: async () => (await db.query(READ_LEDGER)).rows,
    readSchema: async () => (await db.query(SCHEMA)).rows,
    exclusively,
    async apply(rows, statements) {
      await db.query("BEGIN");
      try {
        for (const row of rows)
          await db.query("INSERT INTO _migrations (name, checksum, applied_at) VALUES ($1, $2, $3)", [
            row.name,
            row.checksum,
            now(),
          ]);
        for (const statement of statements) await db.query(statement);
        await db.query("COMMIT");
      } catch (error) {
        await db.query("ROLLBACK").catch(() => {});
        throw error;
      }
    },
  };
}
