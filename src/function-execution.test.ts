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
      `CREATE TABLE t (id INTEGER, i INTEGER, two INTEGER, big BIGINT, dec DECIMAL(20,2), dbl DOUBLE PRECISION, d ${date}, s VARCHAR(20), e ${date})`
    );
    await run(
      `INSERT INTO t VALUES (1, 7, 2, 7, 7, 7, '2025-12-31 23:30:00', 'abcdef', NULL), (2, -7, 2, -7, -7, -7, '2026-01-01 00:30:00', NULL, NULL), (3, NULL, 2, NULL, NULL, NULL, NULL, NULL, NULL)`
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

  it("divide by zero returns NULL", async () => {
    for (const zero of [Fn.subtract("two", "two"), Q.value(0), Q.S("0")]) {
      for (const column of ["i", "big", "dec", "dbl"]) {
        expect(await evaluate(Fn.divide(column, zero))).toEqual([null, null]);
      }
    }
    const last = Fn.divide("i", "two", Fn.subtract("dbl", "dbl"));
    expect(await evaluate(last)).toEqual([null, null]);
    // Large and decimal divisors keep their type.
    expect(await numbers(Fn.divide("i", Q.value(3.5)))).toEqual([2, 2]);
    expect(await numbers(Fn.divide(Q.value(14e9), Q.value(7e9)))).toEqual([2, 2]);
  });

  it("concat skips NULL", async () => {
    const evaluated = async (...values: ExpressionValue[]) =>
      evaluate(Fn.concat(...values), 3);
    expect(await evaluated("two", Q.value("-"), "i")).toEqual(["2-", "2-"]);
    expect(await evaluated("i", "d")).toEqual(["", ""]);
    expect(await evaluated("i")).toEqual(["", ""]);
    expect(await evaluated("two")).toEqual(["2", "2"]);
  });

  it.each([
    [1, 3, "abc"],
    [5, 9, "ef"],
    [9, 2, ""],
    [2, 0, ""],
    [-2, 2, "ef"],
    [-2, 9, "ef"],
    [-4, 2, "cd"],
    [-6, 6, "abcdef"],
    [-8, 8, "abcdef"],
    [-8, 3, "a"],
    [-8, 2, ""],
    [-3, 0, ""],
  ])("substring from %d with length %d is '%s'", async (start, length, text) => {
    const substring = Fn.substring("s", Q.value(start), Q.value(length));
    expect(await evaluate(substring)).toEqual([text, text]);
    expect(await evaluate(substring, 3)).toEqual([null, null]);
  });

  it("substring refuses a start of 0 and a negative length", () => {
    expect(() => Fn.substring("s", 0, 3).toSQL(flavor)).toThrow(
      "Invalid SUBSTRING start: 0"
    );
    expect(() => Fn.substring("s", 2, -1).toSQL(flavor)).toThrow(
      "Invalid SUBSTRING length: -1"
    );
  });

  it.each([
    ["2025-01-31 10:20:30", 1, "month", "2025-02-28 10:20:30"],
    ["2024-01-31 10:20:30", 1, "month", "2024-02-29 10:20:30"],
    ["2024-03-31 23:59:59", -1, "month", "2024-02-29 23:59:59"],
    ["2025-01-28 00:00:00", 1, "month", "2025-02-28 00:00:00"],
    ["2025-10-31 00:00:00", 14, "month", "2026-12-31 00:00:00"],
    ["2025-12-31 00:00:00", -13, "month", "2024-11-30 00:00:00"],
    ["2025-05-31 00:00:00", 0, "month", "2025-05-31 00:00:00"],
    ["2024-02-29 08:00:00", 1, "year", "2025-02-28 08:00:00"],
    ["2024-02-29 08:00:00", -4, "year", "2020-02-29 08:00:00"],
    ["2025-01-31 10:20:30", 1, "day", "2025-02-01 10:20:30"],
  ] as const)("dateAdd: %s plus %d %s is %s", async (from, n, unit, to) => {
    // Read the parts, because every driver returns dates differently.
    const text = async (date: ExpressionValue) => {
      const added = Fn.dateAdd(date, n, unit);
      const seconds = Fn.dateDiff("second", Q.value(to), added);
      return numbers(seconds);
    };
    expect(await text(Q.value(from))).toEqual([0, 0]);
    await run(`UPDATE t SET e = '${from}'`);
    expect(await text("e")).toEqual([0, 0]);
  });

  it("dateAdd of NULL is NULL", async () => {
    expect(await evaluate(Fn.dateAdd("d", 1, "month"), 3)).toEqual([null, null]);
  });
});
