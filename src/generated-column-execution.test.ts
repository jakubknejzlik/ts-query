import { DuckDBInstance } from "@duckdb/node-api";
import { PGlite } from "@electric-sql/pglite";
import initSqlJs from "sql.js";
import { Cond, Fn, ISQLFlavor, Q, T } from "./index";

type Run = (sql: string, bindings?: unknown[]) => Promise<any[]>;
const text = T.string({ length: 100 });
/** Every supported function, with its result for the rows of `check`. */
const columns = [
  ["g_column", text, "a", ["Ann", null]],
  [
    "g_concat",
    text,
    Fn.concat("a", Q.S(" it's "), "n"),
    ["Ann it's 7", " it's "],
  ],
  ["g_ifnull", text, Fn.ifnull("a", Q.value("none")), ["Ann", "none"]],
  [
    "g_if",
    text,
    Fn.if(
      Cond.or([Cond.in("a", ["Ann"]), Cond.equal("n", 1)]),
      Q.S("yes"),
      Q.null()
    ),
    ["yes", null],
  ],
  ["g_start", text, Fn.substring("a", 1, 2), ["An", null]],
  ["g_end", text, Fn.substring("a", -2, 2), ["nn", null]],
  [
    "g_math",
    T.int32(),
    Fn.subtract(Fn.multiply(Fn.add("n", Q.value(1)), Q.value(2)), "n"),
    [9, null],
  ],
  ["g_divide", T.float64(), Fn.divide("n", Q.value(2)), [3.5, null]],
  ["g_zero", T.float64(), Fn.divide("n", Q.value(0)), [null, null]],
  ["g_abs", T.int32(), Fn.abs(Fn.subtract(Q.value(0), "n")), [7, null]],
] as const;
async function check(
  run: Run,
  flavor: ISQLFlavor,
  storage: "virtual" | "stored",
  name = `t_${storage}`
) {
  let table = Q.createTable(name)
    .column("id", T.int32())
    .column("a", text)
    .column("n", T.int32());
  for (const [column, type, as] of columns)
    table = table.column(column, type, { generated: { as, storage } });
  await run(table.toSQL(flavor));
  const insert = Q.insert(name).values([
    { id: 1, a: "Ann", n: 7 },
    { id: 2, a: null, n: null },
  ]);
  const { sql, bindings } = insert.toSQLWithBindings(flavor);
  await run(sql, bindings);
  const rows = await run(Q.select().from(name).orderBy("id").toSQL(flavor));
  for (const [column, , , expected] of columns)
    expect([column, rows.map((row) => row[column])]).toEqual([
      column,
      expected,
    ]);
  const node = Q.showGeneratedColumns(name);
  const shown = await run(node.toSQL(flavor));
  const bound = node.toSQLWithBindings(flavor);
  expect(await run(bound.sql, bound.bindings)).toEqual(shown);
  expect(shown.map((row) => [row.column_name, row.storage])).toEqual(
    columns.map(([column]) => [column, storage])
  );
  for (const row of shown) expect(row.expression).toMatch(/\S/);
}

describe("SQLite generated columns", () => {
  let db: any;
  const run: Run = async (sql, bindings) => {
    const statement = db.prepare(sql, bindings as any);
    const rows: any[] = [];
    while (statement.step()) rows.push(statement.getAsObject());
    statement.free();
    return rows;
  };
  const sqlite = Q.flavors.sqlite;
  beforeAll(async () => {
    db = new (await initSqlJs()).Database();
    db.run("PRAGMA foreign_keys = ON");
    db.run("ATTACH DATABASE ':memory:' AS app");
  });
  afterAll(() => db.close());

  it.each(["virtual", "stored"] as const)("computes %s values", (storage) =>
    check(run, sqlite, storage)
  );
  it("works in an attached database", () =>
    check(run, sqlite, "stored", "app.people"));
  it("reads the year and month of a date", async () => {
    db.run(
      Q.createTable("dates")
        .column("d", T.string())
        .column("y", T.int32(), {
          generated: { as: Fn.year("d"), storage: "stored" },
        })
        .column("m", T.int32(), {
          generated: { as: Fn.month("d"), storage: "virtual" },
        })
        .toSQL(sqlite)
    );
    db.run("INSERT INTO dates (d) VALUES ('2026-03-31')");
    expect(await run("SELECT y, m FROM dates")).toEqual([{ y: 2026, m: 3 }]);
  });
  it("adds a required column to a table with rows, with a key and an index", async () => {
    db.run("CREATE TABLE parent (id TEXT PRIMARY KEY)");
    db.run("INSERT INTO parent VALUES ('o1')");
    db.run("CREATE TABLE memberships (organization_id TEXT NOT NULL)");
    db.run("INSERT INTO memberships VALUES ('o1')");
    db.run(
      Q.alterTable("memberships")
        .addColumn("scope_id", T.string(), {
          nullable: false,
          generated: { as: "organization_id", storage: "virtual" },
          references: { table: "parent", column: "id", onDelete: "CASCADE" },
        })
        .toSQL(sqlite)
    );
    db.run(
      Q.createIndex("scope")
        .on("memberships")
        .column("scope_id")
        .unique()
        .toSQL(sqlite)
    );
    expect(await run("SELECT * FROM memberships")).toEqual([
      { organization_id: "o1", scope_id: "o1" },
    ]);
    expect(() => db.run("INSERT INTO memberships VALUES ('o1')")).toThrow(
      /UNIQUE/
    );
    db.run("DELETE FROM parent");
    expect(await run("SELECT * FROM memberships")).toEqual([]);
  });
  it("reads definitions not made by ts-query", async () => {
    db.run(`create table odd ( -- x as (1),
      "as" int default (1 + 1),
      a int /* b as (2) */ check (cast("as" as text) <> ')'),
      v text as ( "as" || ',)(' /* ) , */ || 'it''s' -- )
      ) unique,
      [c, as (1)] int generated always as(abs(a)) stored not null,
      z int, unique (a, z)
    )`);
    const list = async (name: string) =>
      (await run(Q.showGeneratedColumns(name).toSQL(sqlite))).map(
        Object.values
      );
    expect(await list("ODD")).toEqual([
      ["v", "virtual", `"as" || ',)(' /* ) , */ || 'it''s' -- )`],
      ["c, as (1)", "stored", "abs(a)"],
    ]);
    db.run("CREATE VIEW odd_view AS SELECT * FROM odd");
    expect(await list("odd_view")).toEqual([]);
    expect(await list("missing")).toEqual([]);
  });
  it("creates and reports WITHOUT ROWID tables", async () => {
    for (const name of ["compact", "app.compact"])
      db.run(
        Q.createTable(name)
          .column("a", T.string())
          .column("b", T.string())
          .primaryKey(["a", "b"])
          .withoutRowid()
          .toSQL(sqlite)
      );
    db.run("CREATE TABLE ordinary (a TEXT PRIMARY KEY)");
    expect(() => db.run("SELECT rowid FROM compact")).toThrow(/rowid/);
    const show = async (name: string) => {
      const { sql, bindings } =
        Q.showTableOptions(name).toSQLWithBindings(sqlite);
      return run(sql, bindings);
    };
    expect(await show("compact")).toEqual([
      { table_name: "compact", without_rowid: 1 },
    ]);
    expect(await show("app.Compact")).toEqual([
      { table_name: "compact", without_rowid: 1 },
    ]);
    expect(await show("ordinary")).toEqual([
      { table_name: "ordinary", without_rowid: 0 },
    ]);
    expect(await show("missing")).toEqual([]);
  });
});

describe("PostgreSQL generated columns", () => {
  let db: PGlite;
  const postgres = Q.flavors.postgres;
  const run: Run = async (sql, bindings) =>
    (await db.query<any>(sql, bindings as any[])).rows;
  beforeAll(async () => {
    db = new PGlite();
    await db.waitReady;
  }, 30000);
  afterAll(() => db.close());

  it.each(["virtual", "stored"] as const)("computes %s values", (storage) =>
    check(run, postgres, storage)
  );
  it("uses stored columns in keys and adds columns to a table with rows", async () => {
    await run("CREATE TABLE parent (y INT PRIMARY KEY)");
    await run("INSERT INTO parent VALUES (2026)");
    await run(
      Q.createTable("dates")
        .column("d", T.timestamp())
        .column("y", T.int32(), {
          nullable: false,
          generated: { as: Fn.year("d"), storage: "stored" },
        })
        .column("m", T.int32(), {
          generated: { as: Fn.month("d"), storage: "stored" },
        })
        .primaryKey(["y", "m"])
        .unique(["m"])
        .foreignKey(["y"], {
          table: "parent",
          columns: ["y"],
          onDelete: "CASCADE",
        })
        .toSQL(postgres)
    );
    await run("INSERT INTO dates (d) VALUES ('2026-03-31')");
    for (const storage of ["virtual", "stored"] as const)
      await run(
        Q.alterTable("dates")
          .addColumn(storage, T.int32(), {
            nullable: false,
            generated: { as: Fn.month("d"), storage },
          })
          .toSQL(postgres)
      );
    expect(await run("SELECT y, m, virtual, stored FROM dates")).toEqual([
      { y: 2026, m: 3, virtual: 3, stored: 3 },
    ]);
  });
});

describe("DuckDB generated columns", () => {
  it("computes virtual values", async () => {
    const db = await DuckDBInstance.create(":memory:");
    const connection = await db.connect();
    const run: Run = async (sql, bindings) =>
      (await connection.runAndReadAll(sql, bindings as any)).getRowObjects();
    await check(run, Q.flavors.duckdb, "virtual");
    await run(
      Q.createTable("dates")
        .column("d", T.date())
        .column("y", T.int32(), {
          generated: { as: Fn.year("d"), storage: "virtual" },
        })
        .toSQL(Q.flavors.duckdb)
    );
    await run("INSERT INTO dates VALUES ('2026-03-31')");
    expect(await run("SELECT y FROM dates")).toEqual([{ y: 2026 }]);
    connection.closeSync();
    db.closeSync();
  });
});
