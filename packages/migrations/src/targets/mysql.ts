import { Q } from "@jakub.knejzlik/ts-query";
import { INSERT_LEDGER, now, READ_LEDGER, type LedgerRow, type SchemaItem, type Target } from "../target.js";

/** The part of a `mysql2/promise` connection that migrations use. */
export interface MySQLLike {
  query(sql: string): Promise<[any, ...any[]]>;
  execute(sql: string, values: any[]): Promise<[any, ...any[]]>;
  beginTransaction(): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
}

export interface MySQLOptions {
  /** How many seconds to wait for another run to finish. 60 by default. */
  lockTimeout?: number;
}

const DATA_ONLY = /^\s*(insert|update|delete|replace)\b/i;
// The name of the lock is shared by the whole server, so it contains the database.
const LOCK = "SHA1(CONCAT(DATABASE(), '._migrations'))";
// Only MySQL runs /*!80013 */, because MariaDB has no indexes on expressions. Only MariaDB runs /*M! */:
// there, the name of a check is unique in its table, not in the database.
const SCHEMA = `
  SELECT table_name AS \`table\`, 'column' AS kind,
      CONCAT(column_name, ' ', column_type, ' nullable=', is_nullable, ' default=', IFNULL(column_default, '-'), ' ', extra,
        ' collation=', IFNULL(collation_name, '-'), ' generated=', IFNULL(generation_expression, '-')) AS item
    FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name <> '_migrations'
  UNION ALL
  SELECT table_name, 'index', CONCAT(index_name, ' ', seq_in_index, ' ', COALESCE(column_name /*!80013 , expression */), ' ', IFNULL(sub_part, '-'),
      ' ', IFNULL(collation, '-'), ' non_unique=', non_unique)
    FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name <> '_migrations'
  UNION ALL
  SELECT k.table_name, 'foreign key', CONCAT(k.constraint_name, ' ', k.ordinal_position, ' ', k.column_name, ' -> ',
      k.referenced_table_name, '.', k.referenced_column_name, ' ', r.update_rule, ' ', r.delete_rule)
    FROM information_schema.key_column_usage k
    JOIN information_schema.referential_constraints r
      ON r.constraint_schema = k.constraint_schema AND r.constraint_name = k.constraint_name AND r.table_name = k.table_name
    WHERE k.table_schema = DATABASE() AND k.referenced_table_name IS NOT NULL
  UNION ALL
  SELECT t.table_name, 'check', CONCAT(c.constraint_name, ' ', c.check_clause)
    FROM information_schema.check_constraints c
    JOIN information_schema.table_constraints t
      ON t.constraint_schema = c.constraint_schema AND t.constraint_name = c.constraint_name /*M! AND t.table_name = c.table_name */
    WHERE t.table_schema = DATABASE() AND t.table_name <> '_migrations'
  ORDER BY 1, 2, 3`;

/** Needs a single connection, not a pool, because the lock and the transaction belong to a connection. */
export function mysql(db: MySQLLike, { lockTimeout = 60 }: MySQLOptions = {}): Target {
  return {
    flavor: Q.flavors.mysql,
    createLedger: async () =>
      void (await db.query(
        "CREATE TABLE IF NOT EXISTS _migrations (name VARCHAR(255) COLLATE utf8mb4_bin PRIMARY KEY, checksum CHAR(64) NOT NULL, applied_at VARCHAR(30) NULL)"
      )),
    readLedger: async () => (await db.query(READ_LEDGER))[0] as LedgerRow[],
    readSchema: async () => (await db.query(SCHEMA))[0] as SchemaItem[],
    async exclusively(run) {
      const [rows] = await db.execute(`SELECT GET_LOCK(${LOCK}, ?) AS locked`, [lockTimeout]);
      if (rows[0].locked !== 1) throw new Error(`Another migration run did not finish in ${lockTimeout} seconds`);
      // Losing the connection releases the lock too, and must not hide the original error.
      return run().finally(() => db.query(`SELECT RELEASE_LOCK(${LOCK})`).catch(() => {}));
    },
    async apply(rows, statements) {
      const record = async (at: string | null) => {
        for (const row of rows) await db.execute(INSERT_LEDGER, [row.name, row.checksum, at]);
      };
      if (statements.every((statement) => DATA_ONLY.test(statement))) {
        await db.beginTransaction();
        try {
          await record(now());
          for (const statement of statements) await db.query(statement);
          await db.commit();
        } catch (error) {
          await db.rollback().catch(() => {});
          throw error;
        }
        return;
      }
      // MySQL commits before and after every schema change, so a transaction would
      // only pretend to work. A single statement is either done or not done at all.
      const [statement, ...rest] = statements;
      const [row] = rows;
      if (!statement || !row || rest.length)
        throw new Error("on MySQL a schema change must be the only statement of its migration");
      await record(null);
      try {
        await db.query(statement);
      } catch (error) {
        // The server refused the statement, so nothing changed and it can run again.
        // After a lost connection this delete fails too and the row stays unfinished.
        await db.execute("DELETE FROM _migrations WHERE name = ?", [row.name]).catch(() => {});
        throw error;
      }
      await db.execute("UPDATE _migrations SET applied_at = ? WHERE name = ?", [now(), row.name]);
    },
  };
}
