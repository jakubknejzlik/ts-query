import { DuckDBInstance } from "@duckdb/node-api";
import { PGlite } from "@electric-sql/pglite";
import initSqlJs from "sql.js";
import { Cond, ISQLFlavor, L, Q, T } from "./index";

type Run = (sql: string, bindings?: unknown[]) => Promise<any[]>;
const text = T.string({ length: 191 });
const helpers = (run: Run, flavor: ISQLFlavor) => {
  const exec = (node: { toSQL(flavor: ISQLFlavor): string }) =>
    run(node.toSQL(flavor));
  return {
    exec,
    insert: (table: string, row: Record<string, any>) =>
      exec(Q.insert(table).values([row])),
    find: async (table: string, column: string, value: string) => {
      const { sql, bindings } = Q.select()
        .addField("id")
        .from(table)
        .where(Cond.equal(column, value))
        .toSQLWithBindings(flavor);
      return (await run(sql, bindings)).map((r) => Number(r.id));
    },
    list: async (table: string) => {
      const node = Q.showCollations(table);
      const rows = await exec(node);
      const { sql, bindings } = node.toSQLWithBindings(flavor);
      expect(await run(sql, bindings)).toEqual(rows);
      return rows.map((r) => [
        r.column_name,
        r.collation_name,
        r.is_case_insensitive === null ? null : !!r.is_case_insensitive,
      ]);
    },
  };
};
const users = (name: string) =>
  Q.createTable(name)
    .column("id", T.int32(), { primaryKey: true })
    .column("email", text, { collation: "caseInsensitive", nullable: false })
    .column("token", text, { collation: "caseSensitive" })
    .column("note", T.string())
    .unique(["email"])
    .unique(["token"]);

describe("SQLite collation execution", () => {
  let db: any;
  let h: ReturnType<typeof helpers>;
  const run: Run = async (sql, bindings) => {
    const statement = db.prepare(sql, bindings as any);
    const rows: any[] = [];
    while (statement.step()) rows.push(statement.getAsObject());
    statement.free();
    return rows;
  };
  beforeAll(async () => {
    db = new (await initSqlJs()).Database();
    db.run("ATTACH DATABASE ':memory:' AS app");
    h = helpers(run, Q.flavors.sqlite);
  });
  afterAll(() => db.close());

  it.each(["users", "app.users"])("enforces and lists %s", async (name) => {
    await h.exec(users(name));
    await h.insert(name, { id: 1, email: "Žofie@x.cz", token: "a" });
    await expect(
      h.insert(name, { id: 2, email: "ŽOFIE@X.cz", token: "b" })
    ).rejects.toThrow(/UNIQUE/);
    await h.insert(name, { id: 2, email: "žofie@x.cz", token: "A" });
    expect(await h.find(name, "email", "ŽOFIE@x.cz")).toEqual([1]);
    expect(await h.find(name, "token", "a")).toEqual([1]);
    await h.exec(
      Q.alterTable(name).addColumn("nick", T.string(), {
        collation: "caseInsensitive",
        default: L.string("x, COLLATE BINARY"),
      })
    );
    expect(await h.list(name)).toEqual([
      ["email", "NOCASE", true],
      ["token", "BINARY", false],
      ["note", "BINARY", false],
      ["nick", "NOCASE", true],
    ]);
  });
  it("reads definitions that only look like a collation", async () => {
    const sql =
      `create table "odd ( COLLATE NOCASE, name" ( -- a, COLLATE NOCASE (
      a text /* , COLLATE NOCASE ) */ default 'it''s, COLLATE NOCASE (',
      /**/ "b, COLLATE NOCASE" text not null,
      [c ) COLLATE] varchar(10)collate/*x*/"nocase",
      \`d\`\`COLLATE NOCASE\` text check (d COLLATE NOCASE <> ')'),
      collated text,
      e text generated always as (a || ',' COLLATE NOCASE) virtual,
      f text
        CoLLaTe
        rtrim unique,
      n numeric,
      m int collate nocase,
      g text collate nocase, unique (g collate binary, a)
    )`.replace("d COLLATE NOCASE <>", "f COLLATE NOCASE <>");
    db.run(sql);
    db.run(`alter table "odd ( COLLATE NOCASE, name" rename to Odd`);
    expect(await h.list("odd")).toEqual([
      ["a", "BINARY", false],
      ["b, COLLATE NOCASE", "BINARY", false],
      ["c ) COLLATE", "NOCASE", true],
      ["d`COLLATE NOCASE", "BINARY", false],
      ["collated", "BINARY", false],
      ["e", "BINARY", false],
      ["f", "RTRIM", false],
      ["m", "NOCASE", true],
      ["g", "NOCASE", true],
    ]);
  });
  it("does not guess for views and returns nothing for a missing table", async () => {
    db.run("CREATE TABLE base (a TEXT COLLATE NOCASE)");
    db.run("CREATE VIEW v AS SELECT a FROM base");
    db.run("CREATE TABLE copy AS SELECT a FROM base");
    expect(await h.list("v")).toEqual([["a", null, null]]);
    expect(await h.list("copy")).toEqual([["a", "BINARY", false]]);
    expect(await h.list("missing")).toEqual([]);
  });
});

describe("PostgreSQL collation execution", () => {
  let db: PGlite;
  let h: ReturnType<typeof helpers>;
  beforeAll(async () => {
    db = new PGlite();
    await db.waitReady;
    h = helpers(
      async (sql, bindings) => (await db.query<any>(sql, bindings)).rows,
      Q.flavors.postgres
    );
  }, 30000);
  afterAll(() => db.close());

  it("fails without the collation, then enforces and lists it", async () => {
    await expect(h.exec(users("users"))).rejects.toThrow(/case_insensitive/);
    // The README uses the 'und-u-ks-level2' spelling, which PGlite accepts but
    // ignores. PostgreSQL treats both as the same collation.
    await db.exec(
      "CREATE COLLATION case_insensitive (provider = icu, locale = '@colStrength=secondary', deterministic = false)"
    );
    await h.exec(users("users"));
    await h.insert("users", { id: 1, email: "Žofie@x.cz", token: "a" });
    await expect(
      h.insert("users", { id: 2, email: "žOFIE@X.cz", token: "b" })
    ).rejects.toThrow(/unique/);
    await h.insert("users", { id: 2, email: "zofie@x.cz", token: "A" });
    expect(await h.find("users", "email", "ŽOFIE@x.cz")).toEqual([1]);
    expect(await h.find("users", "token", "a")).toEqual([1]);
    expect(await h.list("users")).toEqual([
      ["email", "case_insensitive", true],
      ["token", "default", false],
      ["note", "default", false],
    ]);
  });
});

describe("DuckDB collation execution", () => {
  it("compares by collation but not in keys, hence the refusal", async () => {
    const db = await DuckDBInstance.create(":memory:");
    const connection = await db.connect();
    const h = helpers(
      async (sql, bindings) =>
        (await connection.runAndReadAll(sql, bindings as any)).getRowObjects(),
      Q.flavors.duckdb
    );
    // caseSensitive must win over a changed default.
    await connection.run("SET default_collation = 'NOCASE'");
    await h.exec(
      Q.createTable("t")
        .column("id", T.int32())
        .column("a", T.string(), { collation: "caseInsensitive" })
        .column("b", T.string(), { collation: "caseSensitive" })
    );
    await h.insert("t", { id: 1, a: "É", b: "x" });
    await h.insert("t", { id: 2, a: "é", b: "X" });
    expect(await h.find("t", "a", "é")).toEqual([1, 2]);
    expect(await h.find("t", "b", "X")).toEqual([2]);
    await connection.run("CREATE TABLE u (a VARCHAR COLLATE NOCASE UNIQUE)");
    await connection.run("INSERT INTO u VALUES ('a'), ('A')");
    connection.closeSync();
    db.closeSync();
  });
});
