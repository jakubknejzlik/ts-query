import { DuckDBInstance } from "@duckdb/node-api";
import { PGlite } from "@electric-sql/pglite";
import { DATE_DIFF_UNITS, DateDiffUnit } from "./date-diff";
import { ExpressionValue, FunctionExpression } from "./Expression";
import { Cond, DuckDBFlavor, Fn, Q } from "./index";
import { ISQLFlavor } from "./Flavor";

const flavors = { ...Q.flavors, duckdb: new DuckDBFlavor() };

describe("Fn.dateDiff SQL", () => {
  const expected: Record<string, Record<DateDiffUnit, string>> = {
    mysql: {
      year: "(CAST(YEAR(`a`) AS SIGNED) - CAST(YEAR(`b`) AS SIGNED))",
      month: "TIMESTAMPDIFF(MONTH, `b`, `a`)",
      day: "DATEDIFF(`a`,`b`)",
      hour: "TIMESTAMPDIFF(HOUR, `b`, `a`)",
      minute: "TIMESTAMPDIFF(MINUTE, `b`, `a`)",
      second: "TIMESTAMPDIFF(SECOND, `b`, `a`)",
    },
    postgres: {
      year: '(EXTRACT(YEAR FROM "a") - EXTRACT(YEAR FROM "b"))',
      month:
        'CAST(EXTRACT(YEAR FROM AGE(CAST("a" AS TIMESTAMP), CAST("b" AS TIMESTAMP))) * 12 + EXTRACT(MONTH FROM AGE(CAST("a" AS TIMESTAMP), CAST("b" AS TIMESTAMP))) AS INTEGER)',
      day: '(CAST("a" AS DATE) - CAST("b" AS DATE))',
      hour: `CAST(TRUNC(EXTRACT(EPOCH FROM ("a" + INTERVAL '0 seconds' - "b")) / 3600) AS BIGINT)`,
      minute: `CAST(TRUNC(EXTRACT(EPOCH FROM ("a" + INTERVAL '0 seconds' - "b")) / 60) AS BIGINT)`,
      second: `CAST(TRUNC(EXTRACT(EPOCH FROM ("a" + INTERVAL '0 seconds' - "b")) / 1) AS BIGINT)`,
    },
    duckdb: {
      year: '(EXTRACT(YEAR FROM "a") - EXTRACT(YEAR FROM "b"))',
      month:
        'CAST(EXTRACT(YEAR FROM AGE(CAST("a" AS TIMESTAMP), CAST("b" AS TIMESTAMP))) * 12 + EXTRACT(MONTH FROM AGE(CAST("a" AS TIMESTAMP), CAST("b" AS TIMESTAMP))) AS INTEGER)',
      day: `DATE_DIFF('day', "b", "a")`,
      hour: `DATE_SUB('hour', "b", "a")`,
      minute: `DATE_SUB('minute', "b", "a")`,
      second: `DATE_SUB('second', "b", "a")`,
    },
    sqlite: {
      year: "(strftime('%Y', `a`, 'localtime') - strftime('%Y', `b`, 'localtime'))",
      month:
        "(strftime('%Y', `a`) * 12 + strftime('%m', `a`) - (strftime('%Y', `b`) * 12 + strftime('%m', `b`)) - CASE WHEN julianday(`a`) >= julianday(`b`) THEN strftime('%d %H:%M:%f', `a`) < strftime('%d %H:%M:%f', `b`) ELSE -(strftime('%d %H:%M:%f', `a`) > strftime('%d %H:%M:%f', `b`)) END)",
      day: "CAST(julianday(date(`a`, 'localtime')) - julianday(date(`b`, 'localtime')) AS INTEGER)",
      hour: "(CAST(ROUND((julianday(`a`) - julianday(`b`)) * 86400000) AS INTEGER) / 3600000)",
      minute:
        "(CAST(ROUND((julianday(`a`) - julianday(`b`)) * 86400000) AS INTEGER) / 60000)",
      second:
        "(CAST(ROUND((julianday(`a`) - julianday(`b`)) * 86400000) AS INTEGER) / 1000)",
    },
    awsTimestream: {
      year: '(YEAR("a") - YEAR("b"))',
      month: `date_diff('month', "b", "a")`,
      day: `date_diff('day', date_trunc('day', "b"), date_trunc('day', "a"))`,
      hour: `date_diff('hour', "b", "a")`,
      minute: `date_diff('minute', "b", "a")`,
      second: `date_diff('second', "b", "a")`,
    },
  };

  for (const [name, units] of Object.entries(expected)) {
    it.each(DATE_DIFF_UNITS)(`renders %s on ${name}`, (unit) => {
      const flavor = flavors[name as keyof typeof flavors];
      const query = Q.select().addField(Fn.dateDiff(unit, "a", "b"), "diff");
      const sql = Fn.dateDiff(unit, "a", "b").toSQL(flavor);
      expect(sql).toEqual(units[unit]);
      expect(Q.deserialize(query.serialize()).toSQL(flavor)).toContain(sql);
    });
  }

  it("rejects an unknown unit", () => {
    expect(() => Fn.dateDiff("week" as any, "a", "b")).toThrow(
      "Invalid DATEDIFF unit: week"
    );
  });

  it("keeps quoting month arguments as column names", () => {
    expect(
      Fn.dateDiff("month", "a) OR (1=1", "b").toSQL(flavors.mysql)
    ).toEqual("TIMESTAMPDIFF(MONTH, `b`, `a) OR (1=1`)");
    expect(() => Fn.dateDiff("month", "a#b", "b")).toThrow(
      'Column name cannot contain "#"'
    );
  });

  it("leaves a database's own DATEDIFF signature unchanged", () => {
    const native = new FunctionExpression("DATEDIFF", Q.value("day"), "a", "b");
    expect(native.toSQL(flavors.duckdb)).toEqual(`DATEDIFF('day',"a","b")`);
  });
});

// Every row is [a, b, year, month, day, hour, minute, second] for a - b.
// The same results were checked on MySQL 8.4, which cannot run inside Jest.
const cases: [string, string, ...number[]][] = [
  ["2026-01-01 10:00:00", "2026-01-01 08:00:00", 0, 0, 0, 2, 120, 7200],
  ["2026-01-01 09:59:59", "2026-01-01 08:00:00", 0, 0, 0, 1, 119, 7199],
  ["2024-01-01 00:30:00", "2023-12-31 23:45:00", 1, 0, 1, 0, 45, 2700],
  ["2024-02-29 12:00:00", "2024-01-31 12:00:00", 0, 0, 29, 696, 41760, 2505600],
  ["2024-03-30 12:00:00", "2024-01-31 12:00:00", 0, 1, 59, 1416, 84960, 5097600],
  ["2024-03-15 11:00:00", "2024-02-15 12:00:00", 0, 0, 29, 695, 41700, 2502000],
  ["2025-03-01 00:00:00", "2024-02-29 00:00:00", 1, 12, 366, 8784, 527040, 31622400],
  ["2024-05-05 05:05:05", "2024-05-05 05:05:05", 0, 0, 0, 0, 0, 0],
];

const allCases = cases.flatMap(([a, b, ...diffs]) => [
  { a, b, diffs },
  // Swapping the dates only changes the sign.
  { a: b, b: a, diffs: diffs.map((x) => (x === 0 ? 0 : -x)) },
]);

function describeExecution(
  flavor: ISQLFlavor,
  dateType: string,
  run: (sql: string, bindings?: unknown[]) => Promise<unknown[][]>
) {
  const select = (a: ExpressionValue, b: ExpressionValue) =>
    DATE_DIFF_UNITS.reduce(
      (query, unit) => query.addField(Fn.dateDiff(unit, a, b), unit),
      Q.select()
    );
  const numbers = (rows: unknown[][]) =>
    rows.map((row) => row.map((value) => Number(value)));

  it.each(allCases)("subtracts literals $a - $b", async ({ a, b, diffs }) => {
    for (const [x, y] of [
      [Q.value(a), Q.value(b)],
      [Q.S(a), Q.S(b)],
    ]) {
      const query = select(x, y);
      expect(numbers(await run(query.toSQL(flavor)))).toEqual([diffs]);
      const bound = query.toSQLWithBindings(flavor);
      expect(numbers(await run(bound.sql, bound.bindings))).toEqual([diffs]);
    }
  });

  it("subtracts columns, and a literal from a column", async () => {
    await run(`CREATE TABLE d (id INTEGER, a ${dateType}, b ${dateType})`);
    await run(
      Q.insert("d")
        .values(allCases.map(({ a, b }, id) => ({ id, a, b })))
        .toSQL(flavor)
    );
    const columns = select("a", "b").from("d").orderBy("id");
    expect(numbers(await run(columns.toSQL(flavor)))).toEqual(
      allCases.map(({ diffs }) => diffs)
    );
    for (const [id, { b, diffs }] of allCases.entries()) {
      const mixed = select("a", Q.value(b))
        .from("d")
        .where(Cond.equal("id", id));
      expect(numbers(await run(mixed.toSQL(flavor)))).toEqual([diffs]);
      const bound = mixed.toSQLWithBindings(flavor);
      expect(numbers(await run(bound.sql, bound.bindings))).toEqual([diffs]);
    }
  });
}

describe("Fn.dateDiff on PostgreSQL", () => {
  let db: PGlite;
  const run = async (sql: string, bindings?: unknown[]) =>
    (await db.query<unknown[]>(sql, bindings, { rowMode: "array" })).rows;
  beforeAll(async () => {
    db = new PGlite();
    await db.waitReady;
  }, 30000);
  afterAll(() => db?.close());

  describeExecution(flavors.postgres, "TIMESTAMP", run);

  it("counts whole elapsed hours between DATE columns", async () => {
    await run("CREATE TABLE days (a DATE, b DATE)");
    await run("INSERT INTO days VALUES ('2024-01-03', '2024-01-01')");
    const query = Q.select().addField(Fn.dateDiff("hour", "a", "b")).from("days");
    expect((await run(query.toSQL(flavors.postgres))).map(([x]) => Number(x))).toEqual([48]);
  });

  it("counts real elapsed hours across a daylight saving change", async () => {
    await run("SET TIME ZONE 'Europe/Prague'");
    await run("CREATE TABLE zoned (a TIMESTAMPTZ, b TIMESTAMPTZ)");
    await run(
      "INSERT INTO zoned VALUES ('2024-03-31 12:00:00', '2024-03-30 12:00:00')"
    );
    const query = Q.select()
      .addField(Fn.dateDiff("hour", "a", "b"))
      .from("zoned");
    const rows = await run(query.toSQL(flavors.postgres));
    expect(rows.map(([x]) => Number(x))).toEqual([23]);
  });
});

describe("Fn.dateDiff on DuckDB", () => {
  let db: DuckDBInstance;
  let connection: Awaited<ReturnType<DuckDBInstance["connect"]>>;
  beforeAll(async () => {
    db = await DuckDBInstance.create(":memory:");
    connection = await db.connect();
  });
  afterAll(() => {
    connection?.closeSync();
    db?.closeSync();
  });
  describeExecution(flavors.duckdb, "TIMESTAMP", async (sql, bindings) =>
    (await connection.runAndReadAll(sql, bindings as any)).getRows()
  );
});

const sqlite = (() => {
  try {
    return require("node:sqlite");
  } catch {
    return undefined; // Node 20 has no built-in SQLite.
  }
})();

(sqlite ? describe : describe.skip)("Fn.dateDiff on SQLite", () => {
  // YEAR and day differences use local time, as stored dates are UTC. Fix the
  // zone so that the expected calendar days do not depend on the machine.
  const zone = process.env.TZ;
  let db: any;
  beforeAll(() => {
    process.env.TZ = "UTC";
    db = new sqlite.DatabaseSync(":memory:");
  });
  afterAll(() => {
    db?.close();
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });
  describeExecution(flavors.sqlite, "TEXT", async (sql, bindings = []) =>
    db
      .prepare(sql)
      .all(...bindings)
      .map((row: object) => Object.values(row))
  );
});
