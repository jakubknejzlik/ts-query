/** The databases behind one interface, with a new empty database per scenario. */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DuckDBInstance, type DuckDBConnection } from "@duckdb/node-api";
import { Q } from "@jakub.knejzlik/ts-query";
import { Miniflare } from "miniflare";
import mysql2 from "mysql2/promise";
import pg from "pg";
import type { Flavor, Target } from "../src/index.js";
import { d1 } from "../src/targets/d1.js";
import { duckdb } from "../src/targets/duckdb.js";
import { mysql } from "../src/targets/mysql.js";
import { postgres } from "../src/targets/postgres.js";
import { sqlite } from "../src/targets/sqlite.js";

export type Row = Record<string, unknown>;
export type Connection = Target & { query(sql: string): Promise<Row[]> };

export interface Database {
  connect(): Promise<Connection>;
  drop(): Promise<void>;
}

export interface Server {
  name: "SQLite" | "D1" | "PostgreSQL" | "MySQL" | "MariaDB" | "DuckDB";
  flavor: Flavor;
  create(): Promise<Database>;
  stop(): Promise<void>;
}

export const sqliteServer: Server = {
  name: "SQLite",
  flavor: Q.flavors.sqlite,
  async create() {
    const directory = mkdtempSync(join(tmpdir(), "migrations-"));
    const open: DatabaseSync[] = [];
    return {
      async connect() {
        const db = new DatabaseSync(join(directory, "test.db"));
        open.push(db);
        return { ...sqlite(db), query: async (sql) => db.prepare(sql).all() as Row[] };
      },
      async drop() {
        for (const db of open) db.close();
        rmSync(directory, { recursive: true });
      },
    };
  },
  stop: async () => {},
};

export const duckdbServer: Server = {
  name: "DuckDB",
  flavor: Q.flavors.duckdb,
  async create() {
    const directory = mkdtempSync(join(tmpdir(), "migrations-"));
    const instance = await DuckDBInstance.create(join(directory, "test.db"));
    const open: DuckDBConnection[] = [];
    return {
      async connect() {
        const db = await instance.connect();
        open.push(db);
        return { ...duckdb(db), query: async (sql) => (await db.runAndReadAll(sql)).getRowObjectsJson() as Row[] };
      },
      async drop() {
        for (const db of open) db.closeSync();
        instance.closeSync();
        rmSync(directory, { recursive: true });
      },
    };
  },
  stop: async () => {},
};

/** The local D1 of Miniflare, which `wrangler dev` uses too. */
export function d1Server(): Server {
  const names = Array.from({ length: 250 }, (_, i) => `DB${i}`);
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
    async create() {
      const name = names.shift();
      if (!name) throw new Error("Add more D1 bindings");
      return {
        async connect() {
          const db = await miniflare.getD1Database(name);
          return { ...d1(db), query: async (sql) => (await db.prepare(sql).all<Row>()).results };
        },
        drop: async () => {},
      };
    },
    stop: () => miniflare.dispose(),
  };
}

const databaseName = () => `m_${randomUUID().replaceAll("-", "")}`;

export function postgresServer(url = "postgres://postgres:migrations@127.0.0.1:15433"): Server {
  const admin = new pg.Pool({ connectionString: `${url}/postgres` });
  return {
    name: "PostgreSQL",
    flavor: Q.flavors.postgres,
    async create() {
      const name = databaseName();
      await admin.query(`CREATE DATABASE ${name}`);
      const open: pg.Client[] = [];
      return {
        async connect() {
          const db = new pg.Client({ connectionString: `${url}/${name}` });
          // A killed connection also emits an event, which would end the process without a listener.
          db.on("error", () => {});
          await db.connect();
          open.push(db);
          return { ...postgres(db), query: async (sql) => (await db.query(sql)).rows };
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

export function mysqlServer(name: "MySQL" | "MariaDB", port: number): Server {
  const options = { host: "127.0.0.1", port, user: "root", password: "migrations" };
  const admin = mysql2.createPool(options);
  return {
    name,
    flavor: Q.flavors.mysql,
    async create() {
      const name = databaseName();
      await admin.query(`CREATE DATABASE ${name}`);
      const open: mysql2.Connection[] = [];
      return {
        async connect() {
          const db = await mysql2.createConnection({ ...options, database: name });
          // A killed connection also emits an event, which would end the process without a listener.
          db.on("error", () => {});
          open.push(db);
          return { ...mysql(db), query: async (sql) => (await db.query(sql))[0] as Row[] };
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
