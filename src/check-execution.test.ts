import { DuckDBInstance } from "@duckdb/node-api";
import { PGlite } from "@electric-sql/pglite";
import initSqlJs from "sql.js";
import { Cond, ISQLFlavor, L, Q, T } from "./index";

type Run = (sql: string, bindings?: unknown[]) => Promise<any[]>;
const engines: [string, ISQLFlavor, () => Promise<[Run, () => unknown]>][] = [
  [
    "DuckDB",
    Q.flavors.duckdb,
    async () => {
      const db = await DuckDBInstance.create(":memory:");
      const connection = await db.connect();
      return [
        async (sql, bindings) =>
          (
            await connection.runAndReadAll(sql, bindings as any)
          ).getRowObjects(),
        () => {
          connection.closeSync();
          db.closeSync();
        },
      ];
    },
  ],
  [
    "PostgreSQL",
    Q.flavors.postgres,
    async () => {
      const db = new PGlite();
      await db.waitReady;
      return [
        async (sql, bindings) => (await db.query<any>(sql, bindings)).rows,
        () => db.close(),
      ];
    },
  ],
  [
    "SQLite",
    Q.flavors.sqlite,
    async () => {
      const db = new (await initSqlJs()).Database();
      return [
        async (sql, bindings) => {
          const statement = db.prepare(sql, bindings as any);
          const rows: any[] = [];
          while (statement.step()) rows.push(statement.getAsObject());
          statement.free();
          return rows;
        },
        () => db.close(),
      ];
    },
  ],
];

describe.each(engines)("%s check execution", (name, flavor, open) => {
  let run: Run;
  let close: () => unknown;
  const exec = (node: { toSQL(flavor: ISQLFlavor): string }) =>
    run(node.toSQL(flavor));
  const insert = (table: string, row: Record<string, any>) =>
    exec(Q.insert(table).values([row]));
  const list = async (table: string) => {
    const node = Q.showChecks(table);
    const rows = await exec(node);
    const { sql, bindings } = node.toSQLWithBindings(flavor);
    expect(await run(sql, bindings)).toEqual(rows);
    return rows;
  };
  const named = name === "DuckDB" ? {} : { name: "status_ck" };
  beforeAll(async () => {
    [run, close] = await open();
    await run(
      name === "SQLite"
        ? "ATTACH DATABASE ':memory:' AS app"
        : "CREATE SCHEMA app"
    );
  }, 30000);
  afterAll(() => close());

  it.each(["orders", "app.orders"])("enforces and lists %s", async (table) => {
    await exec(
      Q.createTable(table)
        .column("price", T.int32(), {
          check: { condition: Cond.greaterThan("price", 0) },
        })
        .column("paid", T.int32())
        .column("status", T.string())
        .column("active", T.boolean())
        .check(Cond.in("status", ["new", "it's (ok)"]), named)
        .check(Cond.columnLessThanOrEqual("paid", "price"))
        .check(Cond.or([Cond.equal("active", true), Cond.isNull("paid")])!)
    );
    const row = { price: 5, paid: 5, status: "it's (ok)", active: true };
    await insert(table, row);
    // A condition that is not known because of NULL passes.
    await insert(table, { price: null, paid: null, status: null });
    for (const change of [
      { price: 0, paid: null },
      { paid: 6 },
      { status: "old" },
      { active: false },
    ])
      await expect(insert(table, { ...row, ...change })).rejects.toThrow(
        /check/i
      );
    const checks = await list(table);
    expect(checks).toHaveLength(4);
    const status = checks.find((c) => c.expression.includes("it''s (ok)"));
    expect(status.constraint_name).toBe(
      name === "DuckDB" ? "orders_status_check" : "status_ck"
    );
    expect(await list("missing")).toEqual([]);
  });

  it("adds a column with a check", async () => {
    await exec(Q.createTable("base").column("id", T.int32()));
    await insert("base", { id: 1 });
    const node = Q.alterTable("base").addColumn("n", T.int32(), {
      default: L.number(3),
      check: { condition: Cond.lessThan("n", 9) },
    });
    if (name === "DuckDB") {
      expect(() => node.toSQL(flavor)).toThrow();
      await expect(
        run('ALTER TABLE base ADD COLUMN "n" INT CHECK ("n" < 9)')
      ).rejects.toThrow(/not supported/);
      return;
    }
    await exec(node);
    await insert("base", { id: 2, n: 8 });
    await expect(insert("base", { id: 3, n: 9 })).rejects.toThrow(/check/i);
    expect(await list("base")).toHaveLength(1);
  });

  if (name === "PostgreSQL")
    it("adds and drops a check on an existing table", async () => {
      const alter = Q.alterTable("late");
      const add = alter.addCheck(Cond.greaterThan("n", 0), { name: "n_ck" });
      await exec(
        Q.createTable("late").column("n", T.int32(), { nullable: false })
      );
      await insert("late", { n: -1 });
      await expect(exec(add)).rejects.toThrow(/violated/);
      await run("DELETE FROM late");
      await exec(add);
      await expect(insert("late", { n: -1 })).rejects.toThrow(/n_ck/);
      // NOT NULL is a constraint too since PostgreSQL 18, but not a check.
      expect(await list("late")).toEqual([
        { constraint_name: "n_ck", expression: "(n > 0)" },
      ]);
      await exec(alter.dropCheck("n_ck"));
      await insert("late", { n: -1 });
    });
  if (name === "DuckDB")
    it("discards names and cannot alter checks, hence the refusals", async () => {
      await run("CREATE TABLE d (a INT, CONSTRAINT my_name CHECK (a > 0))");
      expect(await list("d")).toEqual([
        { constraint_name: "d_a_check", expression: "(a > 0)" },
      ]);
      for (const change of ["ADD CHECK (a > 1)", "DROP CONSTRAINT d_a_check"])
        await expect(run(`ALTER TABLE d ${change}`)).rejects.toThrow(
          /No support/
        );
    });
  if (name === "SQLite")
    it("finds checks in any CREATE TABLE text", async () => {
      await run(`create table "odd ( check (1)" ( -- check (0)
        a int /* check (a) ) */ default (1 + (2)) check(a > (1) and a <> ')' /* ) */),
        "check" text default 'check (x', "check (b)" text not null,
        [c]varchar(10)constraint "my "/**/ check
          ( [c] in ('(', "check") ) collate nocase,
        d int constraint \`d ck\` CHECK (d > 0) constraint e check (d > 1),
        constraint u unique (a), CONSTRAINT /* x */ last_ck
          Check (a < d),
        check (length(d) > 0)
      )`);
      await run('alter table "odd ( check (1)" rename to odd');
      expect(await list("ODD")).toEqual([
        { constraint_name: null, expression: "a > (1) and a <> ')' /* ) */" },
        { constraint_name: "my ", expression: `[c] in ('(', "check")` },
        { constraint_name: "d ck", expression: "d > 0" },
        { constraint_name: "e", expression: "d > 1" },
        { constraint_name: "last_ck", expression: "a < d" },
        { constraint_name: null, expression: "length(d) > 0" },
      ]);
      await run("CREATE VIEW v AS SELECT a FROM odd");
      expect(await list("v")).toEqual([]);
    });
});
