/** The four databases behind one interface, with a new empty database per scenario. */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Miniflare } from "miniflare";
import mysql from "mysql2/promise";
import pg from "pg";
import { Q } from "../../src/index";
import type { Flavor, LedgerRow, Target } from "./migrate";

export type Row = Record<string, unknown>;

export interface Connection extends Target {
  query(sql: string): Promise<Row[]>;
}

export interface Database {
  connect(): Promise<Connection>;
  drop(): Promise<void>;
}

export interface Server {
  name: "SQLite" | "D1" | "PostgreSQL" | "MySQL";
  flavor: Flavor;
  /** Lists columns and indexes, sorted, so that two databases can be compared. */
  schemaSQL: string;
  create(): Promise<Database>;
  stop(): Promise<void>;
}

const now = () => new Date().toISOString();
const READ = "SELECT name, checksum, applied_at FROM _migrations ORDER BY name";
const LEDGER =
  "CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, checksum TEXT NOT NULL, applied_at TEXT NOT NULL)";
const RECORD = "INSERT INTO _migrations (name, checksum, applied_at) VALUES (?, ?, ?)";
const withoutLock = <T>(run: () => Promise<T>) => run();

const sqliteSchema = `
  SELECT m.name AS "table", 'column' AS kind, c.name || ' ' || c.type || ' ' || c."notnull" || ' ' || c.pk AS item
    FROM sqlite_master m JOIN pragma_table_info(m.name) c
    WHERE m.type = 'table' AND m.name NOT LIKE '\\_%' ESCAPE '\\' AND m.name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
  UNION ALL
  SELECT tbl_name, 'index', sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL
  ORDER BY 1, 2, 3`;

export const sqlite: Server = {
  name: "SQLite",
  flavor: Q.flavors.sqlite,
  schemaSQL: sqliteSchema,
  async create() {
    const directory = mkdtempSync(join(tmpdir(), "migrations-"));
    const open: DatabaseSync[] = [];
    return {
      async connect() {
        const db = new DatabaseSync(join(directory, "test.db"));
        open.push(db);
        const query = async (sql: string) => db.prepare(sql).all() as Row[];
        return {
          flavor: Q.flavors.sqlite,
          query,
          createLedger: async () => db.exec(LEDGER),
          readLedger: async () => (await query(READ)) as unknown as LedgerRow[],
          exclusively: withoutLock,
          async apply({ name, checksum }, statements) {
            db.exec("BEGIN IMMEDIATE");
            try {
              // First, so that the slower of two runners fails before it changes anything.
              db.prepare(RECORD).run(name, checksum, now());
              for (const statement of statements) db.exec(statement);
              db.exec("COMMIT");
            } catch (error) {
              if (db.isTransaction) db.exec("ROLLBACK");
              throw error;
            }
          },
        };
      },
      async drop() {
        for (const db of open) db.close();
        rmSync(directory, { recursive: true });
      },
    };
  },
  stop: async () => {},
};

/** The local D1 of Miniflare, which `wrangler dev` uses too. */
export function d1(): Server {
  const names = Array.from({ length: 50 }, (_, i) => `DB${i}`);
  const miniflare = new Miniflare({
    workers: [
      {
        config: {
          name: "migrations",
          compatibilityDate: "2026-12-01",
          manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: "export default {}" } } },
          env: Object.fromEntries(names.map((name) => [name, { type: "d1" as const, id: name }])),
        },
      },
    ],
  });
  return {
    name: "D1",
    flavor: Q.flavors.sqlite,
    schemaSQL: sqliteSchema,
    async create() {
      const name = names.shift();
      if (!name) throw new Error("Add more D1 bindings");
      return {
        async connect() {
          const db = await miniflare.getD1Database(name);
          const query = async (sql: string) => (await db.prepare(sql).all<Row>()).results;
          return {
            flavor: Q.flavors.sqlite,
            query,
            createLedger: async () => void (await db.prepare(LEDGER).run()),
            readLedger: async () => (await query(READ)) as unknown as LedgerRow[],
            exclusively: withoutLock,
            // D1 refuses BEGIN and COMMIT. A batch is its only transaction.
            apply: async ({ name, checksum }, statements) =>
              void (await db.batch([
                db.prepare(RECORD).bind(name, checksum, now()),
                ...statements.map((statement) => db.prepare(statement)),
              ])),
          };
        },
        drop: async () => {},
      };
    },
    stop: () => miniflare.dispose(),
  };
}

const databaseName = () => `m_${randomUUID().replaceAll("-", "")}`;

export function postgres(url = "postgres://postgres:migrations@127.0.0.1:55433"): Server {
  const admin = new pg.Pool({ connectionString: `${url}/postgres` });
  return {
    name: "PostgreSQL",
    flavor: Q.flavors.postgres,
    schemaSQL: `
      SELECT table_name::text AS "table", 'column' AS kind, column_name || ' ' || data_type || ' ' || is_nullable AS item
        FROM information_schema.columns WHERE table_schema = 'public' AND table_name <> '_migrations'
      UNION ALL
      SELECT tablename, 'index', indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename <> '_migrations'
      ORDER BY 1, 2, 3`,
    async create() {
      const name = databaseName();
      await admin.query(`CREATE DATABASE ${name}`);
      const open: pg.Client[] = [];
      return {
        async connect() {
          const db = new pg.Client({ connectionString: `${url}/${name}` });
          await db.connect();
          open.push(db);
          return {
            flavor: Q.flavors.postgres,
            query: async (sql) => (await db.query(sql)).rows,
            // Two runners creating the same table at once can fail even with IF NOT EXISTS.
            createLedger: async () => {
              await db.query("SELECT pg_advisory_lock(hashtext('_migrations'))");
              await db.query(LEDGER).finally(() => db.query("SELECT pg_advisory_unlock(hashtext('_migrations'))"));
            },
            readLedger: async () => (await db.query(READ)).rows,
            async exclusively(run) {
              await db.query("SELECT pg_advisory_lock(hashtext('_migrations'))");
              return run().finally(() => db.query("SELECT pg_advisory_unlock(hashtext('_migrations'))"));
            },
            async apply({ name, checksum }, statements) {
              await db.query("BEGIN");
              try {
                await db.query("INSERT INTO _migrations (name, checksum, applied_at) VALUES ($1, $2, $3)", [
                  name,
                  checksum,
                  now(),
                ]);
                for (const statement of statements) await db.query(statement);
                await db.query("COMMIT");
              } catch (error) {
                await db.query("ROLLBACK");
                throw error;
              }
            },
          };
        },
        async drop() {
          await Promise.all(open.map((db) => db.end()));
          await admin.query(`DROP DATABASE ${name}`);
        },
      };
    },
    stop: () => admin.end(),
  };
}

const DATA_ONLY = /^(insert|update|delete|replace)\b/i;

export function mysqlServer(options = { host: "127.0.0.1", port: 53307, user: "root", password: "migrations" }): Server {
  const admin = mysql.createPool(options);
  return {
    name: "MySQL",
    flavor: Q.flavors.mysql,
    schemaSQL: `
      SELECT table_name AS \`table\`, 'column' AS kind, CONCAT(column_name, ' ', column_type, ' ', is_nullable) AS item
        FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name <> '_migrations'
      UNION ALL
      SELECT table_name, 'index', CONCAT(index_name, ' ', seq_in_index, ' ', column_name, ' ', non_unique)
        FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name <> '_migrations'
      ORDER BY 1, 2, 3`,
    async create() {
      const name = databaseName();
      await admin.query(`CREATE DATABASE ${name}`);
      const open: mysql.Connection[] = [];
      return {
        async connect() {
          const db = await mysql.createConnection({ ...options, database: name });
          // A killed connection also emits an event, which would end the process without a listener.
          db.on("error", () => {});
          open.push(db);
          const query = async (sql: string) => (await db.query(sql))[0] as Row[];
          return {
            flavor: Q.flavors.mysql,
            query,
            createLedger: async () =>
              void (await db.query(
                "CREATE TABLE IF NOT EXISTS _migrations (name VARCHAR(255) COLLATE utf8mb4_bin PRIMARY KEY, checksum CHAR(64) NOT NULL, applied_at VARCHAR(30) NULL)"
              )),
            readLedger: async () => (await query(READ)) as unknown as LedgerRow[],
            async exclusively(run) {
              // The lock name is shared by the whole server, so it contains the database.
              const [{ locked }] = await query(`SELECT GET_LOCK('${name}', 15) AS locked`);
              if (locked !== 1) throw new Error("Another migration run holds the lock");
              return run().finally(() => query(`SELECT RELEASE_LOCK('${name}')`).catch(() => {}));
            },
            async apply({ name, checksum }, statements) {
              const record = (at: string | null) => db.execute(RECORD, [name, checksum, at]);
              if (statements.every((statement) => DATA_ONLY.test(statement))) {
                await db.beginTransaction();
                try {
                  await record(now());
                  for (const statement of statements) await db.query(statement);
                  await db.commit();
                } catch (error) {
                  await db.rollback();
                  throw error;
                }
                return;
              }
              // MySQL commits before and after every schema change, so a transaction would
              // only pretend to work. A single statement is either done or not done at all.
              if (statements.length !== 1)
                throw new Error("on MySQL a schema change must be the only statement of its migration");
              await record(null);
              try {
                await db.query(statements[0]);
              } catch (error) {
                // The server refused the statement, so nothing changed and it can run again.
                // After a lost connection this delete fails too and the row stays unfinished.
                await db.execute("DELETE FROM _migrations WHERE name = ?", [name]).catch(() => {});
                throw error;
              }
              await db.execute("UPDATE _migrations SET applied_at = ? WHERE name = ?", [now(), name]);
            },
          };
        },
        async drop() {
          for (const db of open) db.destroy();
          await admin.query(`DROP DATABASE ${name}`);
        },
      };
    },
    stop: () => admin.end(),
  };
}
