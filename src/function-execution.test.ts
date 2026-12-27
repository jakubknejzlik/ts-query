import { DuckDBInstance } from "@duckdb/node-api";
import { PGlite } from "@electric-sql/pglite";
import initSqlJs from "sql.js";
import { ExpressionValue } from "./Expression";
import { Cond, Fn, ISQLFlavor, Q } from "./index";

// The same results were checked on MySQL 8.4, which cannot run inside Jest.
type Run = (sql: string, bindings?: unknown[]) => Promise<unknown[][]>;
const engines: [string, ISQLFlavor, () => Promise<[Run, () => unknown]>][] = [
  [
    "DuckDB",
    Q.flavors.duckdb,
    async () => {
      const db = await DuckDBInstance.create(":memory:");
      const connection = await db.connect();
      return [
        async (sql, bindings) =>
          (await connection.runAndReadAll(sql, bindings as any)).getRows(),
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
        async (sql, bindings) =>
          (await db.query<unknown[]>(sql, bindings, { rowMode: "array" })).rows,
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
          const rows: unknown[][] = [];
          while (statement.step()) rows.push(statement.get());
          statement.free();
          return rows;
        },
        () => db.close(),
      ];
    },
  ],
];

describe.each(engines)("Fn on %s", (name, flavor, open) => {
  let run: Run;
  let close: () => unknown;
  beforeAll(async () => {
    [run, close] = await open();
    const date = name === "SQLite" ? "TEXT" : "TIMESTAMP";
    await run(
      `CREATE TABLE t (id INTEGER, i INTEGER, two INTEGER, big BIGINT, dec DECIMAL(20,2), dbl DOUBLE PRECISION, d ${date})`
    );
    await run(
      `INSERT INTO t VALUES (1, 7, 2, 7, 7, 7, '2025-12-31 23:30:00'), (2, -7, 2, -7, -7, -7, '2026-01-01 00:30:00'), (3, NULL, 2, NULL, NULL, NULL, NULL)`
    );
  }, 30000);
  afterAll(() => close?.());

  /** One expression, inline and bound, for the row with the given id. */
  const evaluate = async (expression: ExpressionValue, id = 1) => {
    const query = Q.select()
      .addField(expression as any, "value")
      .from("t")
      .where(Cond.equal("id", id));
    const [[inline]] = await run(query.toSQL(flavor));
    const { sql, bindings } = query.toSQLWithBindings(flavor);
    const [[bound]] = await run(sql, bindings);
    return [inline, bound];
  };
  const numbers = async (expression: ExpressionValue, id?: number) =>
    (await evaluate(expression, id)).map(Number);

  it.each(["i", "big", "dec", "dbl"])(
    "divide keeps the decimal part of %s",
    async (column) => {
      expect(await numbers(Fn.divide(column, "two"))).toEqual([3.5, 3.5]);
      expect(await numbers(Fn.divide(column, "two"), 2)).toEqual([-3.5, -3.5]);
      expect(await evaluate(Fn.divide(column, "two"), 3)).toEqual([null, null]);
      expect(await numbers(Fn.divide(column, Q.value(2)))).toEqual([3.5, 3.5]);
      expect(await numbers(Fn.divide(Q.value(7), column))).toEqual([1, 1]);
    }
  );

  it("divide works with literals, several operands and nested functions", async () => {
    const two = Q.value(2);
    expect(await numbers(Fn.divide(Q.value(7), two))).toEqual([3.5, 3.5]);
    expect(await numbers(Fn.divide("i", two, two))).toEqual([1.75, 1.75]);
    expect(await numbers(Fn.divide("i", Fn.divide("two", Q.value(4))))).toEqual([14, 14]);
    expect(await numbers(Fn.divide(Fn.sum("i"), Fn.count("two")))).toEqual([7, 7]);
    expect(await numbers(Fn.divide(Fn.add("i", "two"), two))).toEqual([4.5, 4.5]);
  });

  it("the difference from the previous year keeps the decimal part", async () => {
    const diff = Fn.priceCurrentAndPreviousDiffField({
      thisYearColumn: "i",
      lastYearColumn: "two",
    });
    expect(await numbers(diff)).toEqual([2.5, 2.5]);
  });

  // DuckDB returns BIGINT as bigint; the other drivers must return a number.
  const integer = (value: number) => (name === "DuckDB" ? BigInt(value) : value);

  it("year and month return the stored value as a number", async () => {
    for (const [id, year, month] of [[1, 2025, 12], [2, 2026, 1]]) {
      expect(await evaluate(Fn.year("d"), id)).toEqual(Array(2).fill(integer(year)));
      expect(await evaluate(Fn.month("d"), id)).toEqual(Array(2).fill(integer(month)));
    }
    expect(await evaluate(Fn.year("d"), 3)).toEqual([null, null]);
    expect(await evaluate(Fn.month("d"), 3)).toEqual([null, null]);
  });

  it("year and month read date literals", async () => {
    for (const date of [Q.value("2026-01-31 10:00:00"), Q.S("2026-01-31")]) {
      expect(await numbers(Fn.year(date))).toEqual([2026, 2026]);
      expect(await numbers(Fn.month(date))).toEqual([1, 1]);
    }
  });

  it("year and month compare with numbers and join as text", async () => {
    const query = Q.select()
      .addField("id")
      .from("t")
      .where(Cond.equal(Fn.year("d"), 2026))
      .where(Cond.equal(Fn.month("d"), 1));
    const { sql, bindings } = query.toSQLWithBindings(flavor);
    expect(await run(query.toSQL(flavor))).toEqual([[2]]);
    expect(await run(sql, bindings)).toEqual([[2]]);
    const text = Fn.concat(Fn.year("d"), Q.value("-"), Fn.month("d"));
    expect(await evaluate(text, 2)).toEqual(["2026-1", "2026-1"]);
  });
});
