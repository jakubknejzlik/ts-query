import initSqlJs, { Database } from "sql.js";
import { L, Q, T } from "./index";

describe("SQLite table and column listings", () => {
  const flavor = Q.flavors.sqlite;
  let db: Database;
  /** Runs both renderings and checks that they return the same rows. */
  const rows = (node: ReturnType<typeof Q.showTables | typeof Q.showColumns>) => {
    const read = (sql: string, bindings: unknown[] = []) => {
      const statement = db.prepare(sql, bindings as any);
      const result = [];
      while (statement.step()) result.push(statement.getAsObject());
      statement.free();
      return result;
    };
    const result = read(node.toSQL(flavor));
    const bound = node.toSQLWithBindings(flavor);
    expect(read(bound.sql, bound.bindings)).toEqual(result);
    return result;
  };
  beforeAll(async () => {
    db = new (await initSqlJs()).Database();
    db.exec("ATTACH DATABASE ':memory:' AS app");
  });
  afterAll(() => db.close());

  it("lists tables and views of one schema without internal tables", () => {
    db.exec(`
      CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT);
      CREATE TABLE sqlitedata (id INTEGER);
      CREATE VIEW item_ids AS SELECT id FROM items;
      CREATE INDEX items_ix ON items (id);
      CREATE TABLE app.orders (id INTEGER);`);
    expect(rows(Q.showTables())).toEqual([
      { table_schema: "main", table_name: "item_ids", table_type: "VIEW" },
      { table_schema: "main", table_name: "items", table_type: "BASE TABLE" },
      {
        table_schema: "main",
        table_name: "sqlitedata",
        table_type: "BASE TABLE",
      },
    ]);
    expect(rows(Q.showTables({ schema: "app" }))).toEqual([
      { table_schema: "app", table_name: "orders", table_type: "BASE TABLE" },
    ]);
  });
  it("describes the columns of a table made by ts-query", () => {
    db.exec(
      Q.createTable("app.typed")
        .column("id", T.int64(), { primaryKey: true })
        .column("label", T.string(), {
          nullable: false,
          default: L.string("it's"),
        })
        .column("active", T.boolean())
        .toSQL(flavor)
    );
    // The same name in the main schema must not be mixed in.
    db.exec("CREATE TABLE typed (other TEXT)");
    const column = (
      ordinal_position: number,
      column_name: string,
      data_type: string,
      is_nullable: string,
      column_default: string | null = null,
      is_auto_increment = "NO"
    ) => ({
      column_name,
      data_type,
      is_nullable,
      column_default,
      ordinal_position,
      is_auto_increment,
    });
    for (const node of [
      Q.describeTable("app.typed"),
      Q.showColumns("app.typed"),
    ])
      expect(rows(node)).toEqual([
        column(1, "id", "INTEGER", "NO", null, "YES"),
        column(2, "label", "TEXT", "NO", "'it''s'"),
        column(3, "active", "BOOLEAN", "YES"),
      ]);
    expect(rows(Q.describeTable("typed"))).toEqual([
      column(1, "other", "TEXT", "YES"),
    ]);
    expect(rows(Q.describeTable("missing"))).toEqual([]);
  });
  it("lists generated columns", () => {
    db.exec("CREATE TABLE sums (a INT, b INT AS (a + 1), c INT AS (a) STORED)");
    expect(
      rows(Q.showColumns("sums")).map((column) => column.column_name)
    ).toEqual(["a", "b", "c"]);
  });
  it("reports NULL in primary keys the way SQLite accepts it", () => {
    db.exec(`
      CREATE TABLE text_key (id TEXT PRIMARY KEY);
      CREATE TABLE pair_key (a INTEGER, b INTEGER, PRIMARY KEY (a, b));
      CREATE TABLE strict_key (id TEXT PRIMARY KEY) WITHOUT ROWID;
      INSERT INTO text_key VALUES (NULL);
      INSERT INTO pair_key VALUES (NULL, NULL);`);
    const nullable = (table: string) =>
      rows(Q.showColumns(table)).map((column) => column.is_nullable);
    expect(nullable("text_key")).toEqual(["YES"]);
    expect(nullable("pair_key")).toEqual(["YES", "YES"]);
    expect(nullable("strict_key")).toEqual(["NO"]);
  });
});
