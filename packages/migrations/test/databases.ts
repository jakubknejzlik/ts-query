/** The databases behind one interface, with a new empty database per scenario. */
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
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
import { iceberg, type IcebergOptions } from "../src/targets/iceberg.js";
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

/** What happens to the n-th request that would change the catalog. */
export interface Failure {
  at: number;
  /** `lost` means that the catalog did the work, but the client never heard about it. */
  request: "refused" | "lost";
  /** Whether the catalog stays unreachable, as after a crash of the client. */
  forever: boolean;
}

/**
 * The reference REST catalog, behind a proxy with the limits of Amazon S3 Tables:
 * https://docs.aws.amazon.com/AmazonS3/latest/userguide/s3-tables-integrating-open-source.html
 */
export async function icebergServer() {
  let changes = 0;
  let failure: Failure | undefined;
  let unreachable = false;
  const proxy = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString();
    const { method = "GET", url = "/" } = request;
    const answer = (status: number, text: string) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(method === "HEAD" ? undefined : text);
    };
    const refuse = (message: string) =>
      answer(400, JSON.stringify({ error: { message, type: "BadRequestException", code: 400 } }));

    if (unreachable) return void request.socket.destroy();
    const changing = method === "DELETE" || (method === "POST" && !url.endsWith("/metrics"));
    const fails = changing && ++changes === failure?.at;
    if (fails) unreachable = failure!.forever;
    if (fails && failure!.request === "refused") return void request.socket.destroy();

    if (/transactions\/commit/.test(url)) return refuse("S3 Tables cannot commit several tables");
    if (/"stage-create":\s*true/.test(body)) return refuse("S3 Tables cannot stage a table");
    if (method === "DELETE" && /\/tables\//.test(url) && !/purgeRequested=true/i.test(url)) return refuse("S3 Tables has to purge");
    const name = method === "POST" && /\/tables$/.test(url) && JSON.parse(body).name;
    if (name && !/^[a-z0-9][a-z0-9_]*$/.test(name)) return refuse(`S3 Tables does not accept the name ${name}`);

    const result = await fetch(`http://127.0.0.1:18191${url}`, {
      method,
      headers: { "content-type": "application/json" },
      ...(body && { body }),
    });
    let text = await result.text();
    if (/\/v1\/config/.test(url)) {
      const config = JSON.parse(text);
      config.endpoints = config.endpoints.filter((endpoint: string) => !/transactions\/commit|view/.test(endpoint));
      text = JSON.stringify(config);
    }
    if (fails) return void request.socket.destroy();
    answer(result.status, text);
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const { port } = proxy.address() as AddressInfo;

  const open: { connection: DuckDBConnection; instance: DuckDBInstance }[] = [];
  return {
    /** Counts from now on. Without an argument, everything works again. */
    fail(next?: Failure) {
      changes = 0;
      unreachable = false;
      failure = next;
    },
    changes: () => changes,
    /** Each call is a new DuckDB, as in another process. */
    async connect(namespace: string, options?: IcebergOptions) {
      const instance = await DuckDBInstance.create(":memory:");
      const connection = await instance.connect();
      open.push({ connection, instance });
      for (const sql of [
        "INSTALL httpfs",
        "LOAD httpfs",
        "INSTALL iceberg",
        "LOAD iceberg",
        "SET http_retries = 0",
        "CREATE SECRET (TYPE s3, KEY_ID 'test', SECRET 'testtest', REGION 'us-east-1', ENDPOINT '127.0.0.1:19190', URL_STYLE 'path', USE_SSL false)",
        // The options that DuckDB sets by itself with ENDPOINT_TYPE s3_tables.
        `ATTACH 'warehouse' AS lake (TYPE iceberg, ENDPOINT 'http://127.0.0.1:${port}', AUTHORIZATION_TYPE 'none',
           ACCESS_DELEGATION_MODE 'none', STAGE_CREATE_TABLES false, PURGE_REQUESTED true, REMOVE_FILES_ON_DELETE false)`,
        `CREATE SCHEMA IF NOT EXISTS lake.${namespace}`,
        `USE lake.${namespace}`,
      ])
        await connection.run(sql);
      const query = async (sql: string) => (await connection.runAndReadAll(sql)).getRowObjectsJson() as Row[];
      return { ...iceberg(connection, options), query, connection };
    },
    namespace: () => `n${randomUUID().replaceAll("-", "")}`,
    async stop() {
      for (const { connection, instance } of open.splice(0)) {
        connection.closeSync();
        instance.closeSync();
      }
      proxy.closeAllConnections();
      await new Promise((resolve) => proxy.close(resolve));
    },
  };
}
