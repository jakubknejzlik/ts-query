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
      year: "(CAST(YEAR(`end`) AS SIGNED) - CAST(YEAR(`start`) AS SIGNED))",
      month: "TIMESTAMPDIFF(MONTH, `start`, `end`)",
      day: "DATEDIFF(`end`,`start`)",
      hour: "TIMESTAMPDIFF(HOUR, `start`, `end`)",
      minute: "TIMESTAMPDIFF(MINUTE, `start`, `end`)",
      second: "TIMESTAMPDIFF(SECOND, `start`, `end`)",
    },
    postgres: {
      year: '(EXTRACT(YEAR FROM "end") - EXTRACT(YEAR FROM "start"))',
      month:
        'CAST(EXTRACT(YEAR FROM AGE(CAST("end" AS TIMESTAMP), CAST("start" AS TIMESTAMP))) * 12 + EXTRACT(MONTH FROM AGE(CAST("end" AS TIMESTAMP), CAST("start" AS TIMESTAMP))) AS INTEGER)',
      day: '(CAST("end" AS DATE) - CAST("start" AS DATE))',
      hour: `CAST(TRUNC(EXTRACT(EPOCH FROM ("end" + INTERVAL '0 seconds' - "start")) / 3600) AS BIGINT)`,
      minute: `CAST(TRUNC(EXTRACT(EPOCH FROM ("end" + INTERVAL '0 seconds' - "start")) / 60) AS BIGINT)`,
      second: `CAST(TRUNC(EXTRACT(EPOCH FROM ("end" + INTERVAL '0 seconds' - "start")) / 1) AS BIGINT)`,
    },
    duckdb: {
      year: '(EXTRACT(YEAR FROM "end") - EXTRACT(YEAR FROM "start"))',
      month:
        'CAST(EXTRACT(YEAR FROM AGE(CAST("end" AS TIMESTAMP), CAST("start" AS TIMESTAMP))) * 12 + EXTRACT(MONTH FROM AGE(CAST("end" AS TIMESTAMP), CAST("start" AS TIMESTAMP))) AS INTEGER)',
      day: `DATE_DIFF('day', "start", "end")`,
      hour: `DATE_SUB('hour', "start", "end")`,
      minute: `DATE_SUB('minute', "start", "end")`,
      second: `DATE_SUB('second', "start", "end")`,
    },
    sqlite: {
      year: "(strftime('%Y', `end`, 'localtime') - strftime('%Y', `start`, 'localtime'))",
      month:
        "(strftime('%Y', `end`) * 12 + strftime('%m', `end`) - (strftime('%Y', `start`) * 12 + strftime('%m', `start`)) - CASE WHEN julianday(`end`) >= julianday(`start`) THEN strftime('%d %H:%M:%f', `end`) < strftime('%d %H:%M:%f', `start`) ELSE -(strftime('%d %H:%M:%f', `end`) > strftime('%d %H:%M:%f', `start`)) END)",
      day: "CAST(julianday(date(`end`, 'localtime')) - julianday(date(`start`, 'localtime')) AS INTEGER)",
      hour: "(CAST(ROUND((julianday(`end`) - julianday(`start`)) * 86400000) AS INTEGER) / 3600000)",
      minute:
        "(CAST(ROUND((julianday(`end`) - julianday(`start`)) * 86400000) AS INTEGER) / 60000)",
      second:
        "(CAST(ROUND((julianday(`end`) - julianday(`start`)) * 86400000) AS INTEGER) / 1000)",
    },
    awsTimestream: {
      year: '(YEAR("end") - YEAR("start"))',
      month: `date_diff('month', "start", "end")`,
      day: `date_diff('day', date_trunc('day', "start"), date_trunc('day', "end"))`,
      hour: `date_diff('hour', "start", "end")`,
      minute: `date_diff('minute', "start", "end")`,
      second: `date_diff('second', "start", "end")`,
    },
  };

  for (const [name, units] of Object.entries(expected)) {
    it.each(DATE_DIFF_UNITS)(`renders %s on ${name}`, (unit) => {
      const flavor = flavors[name as keyof typeof flavors];
      const query = Q.select().addField(Fn.dateDiff(unit, "start", "end"), "diff");
      const sql = Fn.dateDiff(unit, "start", "end").toSQL(flavor);
      expect(sql).toEqual(units[unit]);
      expect(Q.deserialize(query.serialize()).toSQL(flavor)).toContain(sql);
    });
  }

  // MySQL and Timestream do not run in Jest, so compare the operand order.
  describe.each(Object.entries(flavors))("%s", (_, flavor) => {
    it.each(DATE_DIFF_UNITS)("only swaps the operands of %s", (unit) => {
      const forward = Fn.dateDiff(unit, "start", "end").toSQL(flavor);
      const backward = Fn.dateDiff(unit, "end", "start").toSQL(flavor);
      const swap: Record<string, string> = { start: "end", end: "start" };
      expect(backward).not.toEqual(forward);
      expect(
        backward.replace(/([`"])(start|end)\1/g, (_, quote, name) =>
          `${quote}${swap[name]}${quote}`
        )
      ).toEqual(forward);
    });
  });

  it("rejects an unknown unit", () => {
    expect(() => Fn.dateDiff("week" as any, "a", "b")).toThrow(
      "Invalid DATEDIFF unit: week"
    );
  });

  it("keeps quoting month arguments as column names", () => {
    expect(
      Fn.dateDiff("month", "a) OR (1=1", "b").toSQL(flavors.mysql)
    ).toEqual("TIMESTAMPDIFF(MONTH, `a) OR (1=1`, `b`)");
    expect(() => Fn.dateDiff("month", "a#b", "b")).toThrow(
      'Column name cannot contain "#"'
    );
  });

  it("keeps the result of a day difference serialized by an older version", () => {
    const old = new FunctionExpression("DATEDIFF", "a", "b");
    expect(old.toSQL(flavors.mysql)).toEqual("DATEDIFF(`a`,`b`)");
    expect(old.toSQL(flavors.duckdb)).toEqual(`DATE_DIFF('day', "b", "a")`);
  });

  it("leaves a database's own DATEDIFF signature unchanged", () => {
    const native = new FunctionExpression("DATEDIFF", Q.value("day"), "a", "b");
    expect(native.toSQL(flavors.duckdb)).toEqual(`DATEDIFF('day',"a","b")`);
  });
});

// Every row is [end, start, year, month, day, hour, minute, second].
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

const allCases = cases.flatMap(([end, start, ...diffs]) => [
  { start, end, diffs },
  // Swapping the dates only changes the sign.
  { start: end, end: start, diffs: diffs.map((x) => (x === 0 ? 0 : -x)) },
]);

function describeExecution(
  flavor: ISQLFlavor,
  dateType: string,
  run: (sql: string, bindings?: unknown[]) => Promise<unknown[][]>
) {
  const select = (start: ExpressionValue, end: ExpressionValue) =>
    DATE_DIFF_UNITS.reduce(
      (query, unit) => query.addField(Fn.dateDiff(unit, start, end), unit),
      Q.select()
    );
  const numbers = (rows: unknown[][]) =>
    rows.map((row) => row.map((value) => Number(value)));

  it.each(allCases)("measures literals from $start to $end", async ({ start, end, diffs }) => {
    for (const [x, y] of [
      [Q.value(start), Q.value(end)],
      [Q.S(start), Q.S(end)],
    ]) {
      const query = select(x, y);
      expect(numbers(await run(query.toSQL(flavor)))).toEqual([diffs]);
      const bound = query.toSQLWithBindings(flavor);
      expect(numbers(await run(bound.sql, bound.bindings))).toEqual([diffs]);
    }
  });

  it.each(DATE_DIFF_UNITS)(
    "is positive for %s when the first date is earlier, negative when swapped",
    async (unit) => {
      const earlier = Q.value("2022-01-10 08:00:00");
      const later = Q.value("2024-03-15 09:30:30");
      const sign = async (start: ExpressionValue, end: ExpressionValue) => {
        const query = Q.select().addField(Fn.dateDiff(unit, start, end), "diff");
        return Math.sign(numbers(await run(query.toSQL(flavor)))[0][0]);
      };
      expect(await sign(earlier, later)).toEqual(1);
      expect(await sign(later, earlier)).toEqual(-1);
    }
  );

  it("measures columns, and from a column to a literal", async () => {
    await run(`CREATE TABLE d (id INTEGER, started ${dateType}, ended ${dateType})`);
    await run(
      Q.insert("d")
        .values(allCases.map((x, id) => ({ id, started: x.start, ended: x.end })))
        .toSQL(flavor)
    );
    const columns = select("started", "ended").from("d").orderBy("id");
    expect(numbers(await run(columns.toSQL(flavor)))).toEqual(
      allCases.map(({ diffs }) => diffs)
    );
    for (const [id, { end, diffs }] of allCases.entries()) {
      const mixed = select("started", Q.value(end))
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
    await run("INSERT INTO days VALUES ('2024-01-01', '2024-01-03')");
    const query = Q.select().addField(Fn.dateDiff("hour", "a", "b")).from("days");
    expect((await run(query.toSQL(flavors.postgres))).map(([x]) => Number(x))).toEqual([48]);
  });

  it("counts real elapsed hours across a daylight saving change", async () => {
    await run("SET TIME ZONE 'Europe/Prague'");
    await run("CREATE TABLE zoned (a TIMESTAMPTZ, b TIMESTAMPTZ)");
    await run(
      "INSERT INTO zoned VALUES ('2024-03-30 12:00:00', '2024-03-31 12:00:00')"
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
