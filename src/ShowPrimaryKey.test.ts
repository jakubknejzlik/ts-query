import { DuckDBInstance } from "@duckdb/node-api";
import { PGlite } from "@electric-sql/pglite";
import {
  DeserializeError,
  Q,
  ShowPrimaryKey,
  UnsupportedOperationError,
  summarize,
} from "./index";

type Row = { column_name: string; ordinal_position: number };
type Run = (sql: string, bindings?: any[]) => Promise<Row[]>;

const key = (...names: string[]): Row[] =>
  names.map((column_name, i) => ({ column_name, ordinal_position: i + 1 }));

/** `b` precedes `a` in the key but follows it in the table. */
const tables = [
  "CREATE TABLE single (id INTEGER PRIMARY KEY, name VARCHAR(10) UNIQUE)",
  "CREATE TABLE composite (a INTEGER, b INTEGER, c INTEGER UNIQUE, PRIMARY KEY (b, a))",
  "CREATE TABLE keyless (id INTEGER NOT NULL, code INTEGER UNIQUE)",
];

async function expectKeys(
  flavor: (typeof Q.flavors)[keyof typeof Q.flavors],
  run: Run,
  cases: [table: string, expected: Row[]][]
) {
  for (const [table, expected] of cases) {
    const node = Q.showPrimaryKey(table);
    expect(await run(node.toSQL(flavor))).toEqual(expected);
    const { sql, bindings } = node.toSQLWithBindings(flavor);
    expect(await run(sql, bindings)).toEqual(expected);
  }
}

describe("ShowPrimaryKey", () => {
  it("renders the catalog query of each flavor", () => {
    const sql = (flavor: keyof typeof Q.flavors, table: string) =>
      Q.showPrimaryKey(table).toSQL(Q.flavors[flavor]);
    expect(sql("mysql", "items")).toBe(
      "SELECT column_name AS column_name, ordinal_position AS ordinal_position FROM information_schema.key_column_usage WHERE constraint_name = 'PRIMARY' AND table_schema = DATABASE() AND table_name = \"items\" ORDER BY ordinal_position"
    );
    expect(sql("mysql", "app.items")).toContain(
      'table_schema = "app" AND table_name = "items"'
    );
    expect(sql("sqlite", "items")).toBe(
      "SELECT name AS column_name, pk AS ordinal_position FROM pragma_table_info('items') WHERE pk > 0 ORDER BY pk"
    );
    expect(sql("sqlite", "main.items")).toContain(
      "pragma_table_info('items', 'main')"
    );
    expect(sql("duckdb", "items")).toContain(
      "schema_name = current_schema() AND table_name = 'items'"
    );
    expect(sql("postgres", "app.items")).toContain(
      "n.nspname = 'app' AND t.relname = 'items'"
    );
  });
  it("binds the schema and table names", () => {
    const bindings = (flavor: keyof typeof Q.flavors) =>
      Q.showPrimaryKey("app.items").toSQLWithBindings(Q.flavors[flavor])
        .bindings;
    for (const flavor of ["mysql", "postgres", "duckdb"] as const)
      expect(bindings(flavor)).toEqual(["app", "items"]);
    expect(bindings("sqlite")).toEqual(["items", "app"]);
  });
  it("round trips and exposes the request", () => {
    const node = Q.showPrimaryKey("app.items");
    const copy = Q.deserialize(node.serialize({ compress: true, version: 1 }), {
      allowedNodes: ["show_primary_key"],
    });
    expect(copy).toBeInstanceOf(ShowPrimaryKey);
    expect(copy).toEqual(node);
    expect(node.clone()).toEqual(node);
    expect(node.toJSON()).toEqual({
      type: "show_primary_key",
      tableName: "app.items",
    });
    expect(summarize(node)).toMatchObject({
      tables: ["app.items"],
      kind: "show_primary_key",
    });
  });
  it("rejects invalid names, foreign nodes and unsupported flavors", () => {
    for (const name of ["a'; DROP TABLE x;--", "*", "a.b.c", ""])
      expect(() => Q.showPrimaryKey(name)).toThrow(DeserializeError);
    expect(() =>
      ShowPrimaryKey.fromJSON({ type: "show_columns", tableName: "t" })
    ).toThrow(DeserializeError);
    expect(() =>
      Q.showPrimaryKey("items").toSQL(Q.flavors.awsTimestream)
    ).toThrow(UnsupportedOperationError);
  });

  it("reads keys from DuckDB", async () => {
    const db = await DuckDBInstance.create(":memory:");
    const connection = await db.connect();
    try {
      for (const sql of [
        ...tables,
        "CREATE SCHEMA app",
        "CREATE TABLE app.single (other INTEGER PRIMARY KEY)",
        "ATTACH ':memory:' AS attached",
        "CREATE TABLE attached.main.single (elsewhere INTEGER PRIMARY KEY)",
      ])
        await connection.run(sql);
      await expectKeys(
        Q.flavors.duckdb,
        async (sql, bindings) =>
          (
            await connection.runAndReadAll(sql, bindings)
          ).getRowObjects() as any,
        [
          ["single", key("id")],
          ["main.composite", key("b", "a")],
          ["keyless", []],
          ["app.single", key("other")],
        ]
      );
    } finally {
      connection.closeSync();
      db.closeSync();
    }
  });
  it("reads keys from PostgreSQL, also as a read-only role", async () => {
    const db = new PGlite();
    try {
      for (const sql of [
        ...tables,
        "CREATE SCHEMA app",
        "CREATE TABLE app.single (other INTEGER PRIMARY KEY)",
        // A dropped column leaves a gap in the attribute numbers.
        "CREATE TABLE gap (x INTEGER, a INTEGER, b INTEGER, PRIMARY KEY (b, a))",
        "ALTER TABLE gap DROP COLUMN x",
        "CREATE ROLE reader",
        "GRANT USAGE ON SCHEMA app TO reader",
        "GRANT SELECT ON ALL TABLES IN SCHEMA public, app TO reader",
        "SET ROLE reader",
      ])
        await db.exec(sql);
      await expectKeys(
        Q.flavors.postgres,
        async (sql, bindings) => (await db.query<Row>(sql, bindings)).rows,
        [
          ["single", key("id")],
          ["public.composite", key("b", "a")],
          ["keyless", []],
          ["app.single", key("other")],
          ["gap", key("b", "a")],
        ]
      );
    } finally {
      await db.close();
    }
  }, 30000);

  let sqlite: any;
  try {
    sqlite = require("node:sqlite");
  } catch {
    // Node 20 has no built-in SQLite.
  }
  (sqlite ? it : it.skip)("reads keys from SQLite", async () => {
    const db = new sqlite.DatabaseSync(":memory:");
    try {
      for (const sql of [
        ...tables,
        "ATTACH ':memory:' AS app",
        "CREATE TABLE app.single (other INTEGER PRIMARY KEY)",
        "CREATE TABLE compact (a TEXT, b TEXT, PRIMARY KEY (b, a)) WITHOUT ROWID",
      ])
        db.exec(sql);
      await expectKeys(
        Q.flavors.sqlite,
        async (sql, bindings = []) =>
          db
            .prepare(sql)
            .all(...bindings)
            .map((row: Row) => ({ ...row })),
        [
          ["single", key("id")],
          ["main.composite", key("b", "a")],
          ["keyless", []],
          ["app.single", key("other")],
          ["compact", key("b", "a")],
        ]
      );
    } finally {
      db.close();
    }
  });
});
