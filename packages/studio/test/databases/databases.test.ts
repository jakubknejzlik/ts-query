import mysql from "mysql2/promise";
import pg from "pg";
import { Cond, Fn, Q, T, schemaNodeKinds } from "@jakub.knejzlik/ts-query";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  addColumn,
  addForeignKey,
  buildRowsRequest,
  buildRowDelete,
  buildRowUpdate,
  checkStructure,
  columnKind,
  columnValues,
  createIndex,
  createSource,
  createTable,
  dropColumn,
  dropForeignKey,
  dropIndex,
  dropTable,
  emptyTable,
  filterOperators,
  isEditable,
  needsValue,
  newType,
  parseCellValue,
  parseFilterValue,
  readBooleans,
  readRows,
  renameColumn,
  truncateTable,
  valueText,
  type FilterOperator,
  type QueryResult,
  type RowsRequest,
  type RowUpdate,
  type StructureQuery,
  type StudioColumn,
  type StudioRow,
  type ViewState,
} from "../../src/core/index.js";

interface Database {
  columns: StudioColumn[];
  /** Creates the table again, with the rows below. */
  reset(): Promise<void>;
  run(sql: string, bindings: unknown[]): Promise<QueryResult>;
  flavor: (typeof Q.flavors)[keyof typeof Q.flavors];
  close(): Promise<void>;
}

const column = (
  name: string,
  type: string,
  rest: Partial<StudioColumn> = {}
): StudioColumn => ({ name, type, nullable: true, ...rest });

const key = { nullable: false, primaryKey: true };

// The first id does not fit a JavaScript number.
const ROWS = `
  (9007199254740993, 1, 'Ann', 'line one\nline two', 10, 1234.5600, 0.1, 0.1,
    true, '2026-02-28', '2026-02-28 10:20:30.123456', '{"a": 1, "b": [1, 2]}', 'new',
    '0b8f7f3e-52a5-4c0e-9d55-0a4c6f1f2a10', '10:20:30.123456'),
  (9007199254740993, 2, 'Bob', NULL, NULL, NULL, NULL, NULL,
    NULL, NULL, NULL, NULL, NULL, NULL, NULL),
  (9007199254740994, 1, 'O''Hara', '', -5, -0.0001, 1e10, 3.14,
    false, '1999-12-31', '1999-12-31 23:59:59', '[]', 'Paid', NULL, '23:59:59')`;

async function openPostgres(): Promise<Database> {
  const client = new pg.Client({
    connectionString:
      process.env.POSTGRES_URL ??
      "postgres://postgres:studio@127.0.0.1:15432/postgres",
  });
  // Dates and times stay the text that PostgreSQL prints.
  for (const type of [
    pg.types.builtins.DATE,
    pg.types.builtins.TIMESTAMP,
    pg.types.builtins.TIMESTAMPTZ,
  ])
    client.setTypeParser(type, (text) => text);
  await client.connect();
  return {
    flavor: Q.flavors.postgres,
    columns: [
      column("id", "bigint", key),
      column("line", "integer", key),
      column("name", "varchar(50)", { nullable: false }),
      column("body", "text"),
      column("qty", "integer"),
      column("price", "numeric(14,4)"),
      column("ratio", "double precision"),
      column("ratio4", "real"),
      column("active", "boolean"),
      column("day", "date"),
      column("at", "timestamp with time zone"),
      column("meta", "jsonb"),
      column("status", "enum('new', 'Paid', 'it''s', 'a\\b', '')"),
      column("ref", "uuid"),
      column("clock", "time without time zone"),
    ],
    async reset() {
      await client.query(`
        DROP TABLE IF EXISTS samples;
        DROP TYPE IF EXISTS sample_status;
        CREATE TYPE sample_status AS ENUM ('new', 'Paid', 'it''s', 'a\\b', '');
        CREATE TABLE samples (
          id bigint, line integer, name varchar(50) NOT NULL, body text,
          qty integer, price numeric(14,4), ratio double precision, ratio4 real,
          active boolean, day date, at timestamptz, meta jsonb,
          status sample_status, ref uuid, clock time, PRIMARY KEY (id, line)
        );
        INSERT INTO samples VALUES ${ROWS};`);
    },
    async run(sql, bindings) {
      const { rows, rowCount } = await client.query(sql, bindings);
      return { rows, affectedRows: rowCount ?? 0 };
    },
    close: () => client.end(),
  };
}

const MYSQL_URL =
  process.env.MYSQL_URL ?? "mysql://root:studio@127.0.0.1:13306/studio";

const openMariaDB = (port: number) => () =>
  openMySQL(
    `mysql://root:studio@127.0.0.1:${port}/studio`,
    Q.flavors.mariadb
  );

async function openMySQL(
  uri = MYSQL_URL,
  flavor: Database["flavor"] = Q.flavors.mysql
): Promise<Database> {
  const connection = await mysql.createConnection({
    uri,
    multipleStatements: true,
    supportBigNumbers: true,
    dateStrings: true,
  });
  return {
    flavor,
    columns: [
      column("id", "bigint", key),
      column("line", "int", key),
      column("name", "varchar(50)", { nullable: false }),
      column("body", "text"),
      column("qty", "int"),
      column("price", "decimal(14,4)"),
      column("ratio", "double"),
      column("ratio4", "float"),
      column("active", "tinyint(1)"),
      column("day", "date"),
      column("at", "datetime(6)"),
      column("meta", "json"),
      column("status", "enum('new','Paid','it''s','a\\b','')"),
      column("ref", "char(36)"),
      column("clock", "time(6)"),
    ],
    async reset() {
      await connection.query(`
        DROP TABLE IF EXISTS samples;
        CREATE TABLE samples (
          id bigint, line int, name varchar(50) NOT NULL, body text,
          qty int, price decimal(14,4), ratio double, ratio4 float,
          active tinyint(1), day date, at datetime(6), meta json,
          status enum('new','Paid','it''s','a\\\\b',''), ref char(36), clock time(6), PRIMARY KEY (id, line)
        );
        INSERT INTO samples VALUES ${ROWS.replace(/\n(?=line)/, "\\n")};`);
    },
    async run(sql, bindings) {
      const [result] = await connection.query(sql, bindings);
      return Array.isArray(result)
        ? { rows: result as StudioRow[] }
        : { affectedRows: (result as { affectedRows: number }).affectedRows };
    },
    close: () => connection.end(),
  };
}

/** The statement and its answer travel as text between Studio and an API. */
const overHttp = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** What an API does with a statement, after it has checked the user. */
async function api(db: Database, body: string): Promise<QueryResult> {
  const query = Q.deserialize(body, {
    allowedNodes: [
      "SelectQuery",
      "InsertMutation",
      "UpdateMutation",
      "DeleteMutation",
      ...schemaNodeKinds,
    ],
  });
  const { sql, bindings } = query.toSQLWithBindings(db.flavor);
  return db.run(sql, bindings);
}

/** Another valid value for every kind of column, as a user would type it. */
const TYPED: Record<string, string> = {
  name: `it's "new" \\ 100% 🎉`,
  body: "first\nsecond\\",
  qty: "42",
  price: "99.9900",
  ratio: "0.3",
  ratio4: "2.5",
  active: "false",
  day: "2027-01-31",
  at: "2027-01-31 08:09:10.5",
  meta: '{"a": {"b": "it\'s"}}',
  status: "Paid",
  ref: "c2d6a1de-8a63-4a53-8d3e-6f1b8f0b7c21",
  clock: "08:09:10.5",
};

it("does not edit a row whose key mysql2 has rounded", async () => {
  const db = await openMySQL();
  const rounding = await mysql.createConnection(MYSQL_URL);
  try {
    await db.reset();
    const [rows] = await rounding.query("SELECT * FROM samples ORDER BY id");
    const row = (rows as StudioRow[])[0]!;
    // The database holds …993, and …992 may be another row.
    expect(row.id).toBe(9007199254740992);
    expect(() =>
      buildRowUpdate("samples", db.columns, row, { name: "Eva" })
    ).toThrow("may be rounded");
  } finally {
    await rounding.end();
    await db.close();
  }
});

describe.each([
  ["PostgreSQL", "postgres", openPostgres],
  ["MySQL", "mysql", () => openMySQL()],
  // Studio has no dialect of its own for MariaDB; only the API uses another flavor.
  ["MariaDB 10.11", "mysql", openMariaDB(13310)],
  ["MariaDB 11.4", "mysql", openMariaDB(13311)],
] as const)("%s", (_, dialect, open) => {
  let db: Database;
  beforeAll(async () => {
    db = await open();
  });
  beforeEach(() => db.reset());
  afterAll(() => db?.close());

  const { signal } = new AbortController();
  const source = createSource({
    dialect,
    execute: async (query) => overHttp(await api(db, query.serialize())),
  });
  const select = async (request: RowsRequest) =>
    readBooleans(db.columns, await source.selectRows(request, { signal }));
  const rows = (state: Partial<ViewState> = {}) =>
    select(
      buildRowsRequest(
        {
          table: "samples",
          filters: [],
          search: "",
          sort: null,
          page: 0,
          pageSize: 25,
          ...state,
        },
        db.columns
      )
    );
  const write = (update: RowUpdate) => source.updateRow(update);
  const edited = (name: string, text: string) => {
    const parsed = parseCellValue(
      db.columns.find((item) => item.name === name)!,
      text
    );
    if (parsed.error !== undefined) throw new Error(parsed.error);
    return { [name]: parsed.value };
  };

  it("reads keys and decimals without losing a digit", async () => {
    const [first] = await rows();
    expect(first).toMatchObject({
      id: "9007199254740993",
      price: "1234.5600",
      name: "Ann",
    });
  });

  it("sorts, searches and pages", async () => {
    const names = async (state: Partial<ViewState>) =>
      (await rows(state)).map((row) => row.name);
    expect(await names({ sort: { column: "name", direction: "desc" } })).toEqual(
      ["O'Hara", "Bob", "Ann"]
    );
    expect(await names({ search: "o'h" })).toEqual(["O'Hara"]);
    expect(await names({ page: 1, pageSize: 2 })).toEqual(["O'Hara"]);
  });

  it("finds % and _ as they are typed", async () => {
    const store = async (body: string) => {
      const [row] = await rows();
      const update = buildRowUpdate("samples", db.columns, row!, { body });
      expect(await write(update)).toBe(true);
    };
    await store("100% wool_x! \\");
    const found = async (state: Partial<ViewState>) =>
      (await rows(state)).map(({ body }) => body);
    for (const search of ["100%", "L_X", "%", "!", "! \\"])
      expect(await found({ search }), search).toHaveLength(1);
    expect(await found({ search: "1%w" })).toEqual([]);
    await store("C:\\dir");
    for (const search of ["C:\\dir", "\\"])
      expect(await found({ search }), search).toEqual(["C:\\dir"]);
    await store("100%");
    expect(await found({ search: "\\" })).toEqual([]);
    const startsWith = (value: string) => ({
      filters: [{ column: "body", operator: "startsWith" as const, value }],
    });
    expect(await found(startsWith("100%"))).toHaveLength(1);
    expect(await found(startsWith("1_0"))).toEqual([]);
  });

  // The tests of ts-query cannot run on MySQL, so its functions are checked here.
  // Keep the cases in step with src/function-execution.test.ts.
  it("gives functions the same result as the other databases", async () => {
    const cases: [ReturnType<typeof Fn.concat> | ReturnType<typeof Fn.divide>, unknown][] = [
      [Fn.divide("qty", Q.value(4)), 2.5],
      [Fn.divide("qty", Q.value(0)), null],
      [Fn.divide("qty", Fn.subtract("ratio", "ratio")), null],
      [Fn.concat("name", Q.value("-"), "ref"), "Ann-"],
      [Fn.concat("ref", "ref"), ""],
      [Fn.substring("name", 2, 5), "nn"],
      [Fn.substring("name", -2, 1), "n"],
      [Fn.substring("name", -2, 9), "nn"],
      [Fn.substring("name", -5, 3), "A"],
      [Fn.substring("name", -5, 5), "Ann"],
      [Fn.substring("name", -5, 2), ""],
      ...(
        [
          ["2025-01-31 10:20:30", 1, "month", "2025-02-28 10:20:30"],
          ["2024-03-31 23:59:59", -1, "month", "2024-02-29 23:59:59"],
          ["2024-02-29 08:00:00", 1, "year", "2025-02-28 08:00:00"],
        ] as const
      ).map(([from, amount, unit, to]): [ReturnType<typeof Fn.concat>, unknown] => [
        Fn.dateDiff("second", Q.value(to), Fn.dateAdd(Q.value(from), amount, unit)),
        0,
      ]),
    ];
    await db.run("UPDATE samples SET ref = NULL", []);
    for (const [expression, expected] of cases) {
      const query = Q.select()
        .addField(expression, "value")
        .from("samples")
        .where(Cond.equal("name", "Ann"));
      const bound = query.toSQLWithBindings(db.flavor);
      for (const [sql, bindings] of [
        [query.toSQL(db.flavor), []],
        [bound.sql, bound.bindings],
      ] as const) {
        const value = (await db.run(sql, [...bindings])).rows![0]!.value;
        // Drivers return decimal numbers as text.
        expect(
          typeof expected === "number" ? Number(value) : value,
          sql
        ).toEqual(expected);
      }
    }
    // MySQL refuses a division by zero in UPDATE, unless the divisor is NULL.
    const update = Q.update("samples").set({
      ratio: Fn.divide("qty", Fn.subtract("qty", "qty")),
    });
    await db.run(update.toSQL(db.flavor), []);
    const { rows: ratios } = await db.run("SELECT DISTINCT ratio FROM samples", []);
    expect(ratios).toEqual([{ ratio: null }]);
  });

  // Keep it in step with src/check-execution.test.ts.
  it("enforces, lists and changes checks", async () => {
    const run = (query: { serialize(): string }) => api(db, query.serialize());
    const insert = (row: Record<string, unknown>) =>
      run(Q.insert("checked").values([row as never]));
    const alter = Q.alterTable("checked");
    const list = async () => (await run(Q.showChecks("checked"))).rows;
    await run(Q.dropTable("checked", { ifExists: true }));
    try {
      await run(
        Q.createTable("checked")
          .column("price", T.int32(), {
            check: { condition: Cond.greaterThan("price", 0) },
          })
          .column("status", T.string({ length: 20 }))
          .check(Cond.in("status", ["new", "it's"]), { name: "status_ck" })
      );
      await insert({ price: 1, status: "it's" });
      await insert({ price: null, status: null });
      await expect(insert({ price: 0, status: "new" })).rejects.toThrow();
      await expect(insert({ price: 1, status: "old" })).rejects.toThrow();
      await run(
        alter.addColumn("paid", T.int32(), {
          check: {
            name: "paid_ck",
            condition: Cond.columnLessThanOrEqual("paid", "price"),
          },
        })
      );
      await expect(insert({ price: 1, paid: 2 })).rejects.toThrow("paid_ck");
      await run(alter.addCheck(Cond.lessThan("price", 9), { name: "max_ck" }));
      await expect(insert({ price: 9 })).rejects.toThrow("max_ck");
      const mysql = dialect === "mysql";
      const mariadb = db.flavor === Q.flavors.mariadb;
      const condition = (left: string, rest: string, right = "") =>
        mariadb
          ? `\`${left}\` ${rest}${right && `\`${right}\``}`
          : mysql
          ? `(\`${left}\` ${rest}${right && `\`${right}\``})`
          : `(${left} ${rest}${right})`;
      expect(await list()).toEqual([
        {
          constraint_name: mariadb
            ? "CONSTRAINT_1"
            : mysql
            ? "checked_chk_1"
            : "checked_price_check",
          expression: condition("price", "> 0"),
        },
        { constraint_name: "max_ck", expression: condition("price", "< 9") },
        { constraint_name: "paid_ck", expression: condition("paid", "<= ", "price") },
        {
          constraint_name: "status_ck",
          expression: expect.stringContaining(mysql ? "'it\\'s'" : "'it''s'"),
        },
      ]);
      await run(alter.dropCheck("max_ck"));
      await insert({ price: 9 });
      expect(await list()).toHaveLength(3);
    } finally {
      await run(Q.dropTable("checked"));
    }
  });

  it.each(["virtual", "stored"] as const)("computes and lists %s columns", async (storage) => {
    const text = T.string({ length: 100 });
    const cases = [
      ["g_concat", text, Fn.concat("a", Q.S(" it's é🎉 "), "n"), ["Ann it's é🎉 7", " it's é🎉 "]],
      ["g_ifnull", text, Fn.ifnull("a", Q.value("none")), ["Ann", "none"]],
      ["g_if", text, Fn.if(Cond.in("a", ["Ann"]), Q.S("yes"), Q.null()), ["yes", null]],
      ["g_end", text, Fn.substring("a", -2, 2), ["nn", null]],
      ["g_math", T.int32(), Fn.abs(Fn.subtract(Q.value(1), Fn.multiply("n", Q.value(2)))), [13, null]],
      ["g_divide", T.float64(), Fn.divide("n", Q.value(2)), [3.5, null]],
      ["g_zero", T.float64(), Fn.divide("n", Fn.subtract("n", "n")), [null, null]],
      ["g_year", T.int32(), Fn.year("d"), [2026, null]],
      ["g_month", T.int32(), Fn.month("d"), [3, null]],
    ] as const;
    let table = Q.createTable("computed")
      .column("id", T.int32())
      .column("a", text)
      .column("n", T.int32())
      .column("d", T.date());
    for (const [name, type, as] of cases)
      table = table.column(name, type, { generated: { as, storage } });
    const mariadb = db.flavor === Q.flavors.mariadb;
    const add = Q.alterTable("computed").addColumn("added", T.int32(), {
      // MariaDB has no NOT NULL for generated columns.
      ...(mariadb ? {} : { nullable: false }),
      generated: { as: Fn.ifnull("n", Q.value(0)), storage },
    });
    const rowsOf = async (sql: string) => (await db.run(sql, [])).rows ?? [];
    const sql = (query: { toSQL(flavor: typeof db.flavor): string }) =>
      rowsOf(query.toSQL(db.flavor));
    await sql(Q.dropTable("computed", { ifExists: true }));
    try {
      await sql(table);
      await sql(
        Q.insert("computed").values([
          { id: 1, a: "Ann", n: 7, d: "2026-03-31" },
          { id: 2, a: null, n: null, d: null },
        ])
      );
      await sql(add);
      const rows = await sql(Q.select().from("computed").orderBy("id"));
      for (const [name, , , expected] of cases)
        expect([name, rows.map((row) => row[name])]).toEqual([name, expected]);
      expect(rows.map((row) => row.added)).toEqual([7, 0]);
      const shown = await sql(Q.showGeneratedColumns("computed"));
      expect(shown.map((row) => [row.column_name, row.storage])).toEqual(
        [...cases.map(([name]) => name), "added"].map((name) => [name, storage])
      );
      // MariaDB lists a character outside the basic plane as question marks.
      expect(shown[0]?.expression).toContain(mariadb ? "é?" : "é🎉");
      // The text the database keeps is valid SQL there.
      for (const { column_name, expression } of mariadb ? shown.slice(1) : shown)
        expect(
          (await rowsOf(`SELECT ${expression} AS value FROM computed ORDER BY id`)).map(
            ({ value }) => (value === null ? null : String(Number(value) || value))
          )
        ).toEqual(
          rows.map((row) =>
            row[column_name as string] === null ? null : String(row[column_name as string])
          )
        );
    } finally {
      await sql(Q.dropTable("computed", { ifExists: true }));
    }
  });

  it.runIf(dialect === "mysql")("compares by collation and describes JSON", async () => {
    const run = async (query: { toSQL(flavor: typeof db.flavor): string }) =>
      (await db.run(query.toSQL(db.flavor), [])).rows ?? [];
    const word = T.string({ length: 20 });
    await run(Q.dropTable("words", { ifExists: true }));
    await run(
      Q.createTable("words")
        .column("any_case", word, { collation: "caseInsensitive" })
        .column("exact", word, { collation: "caseSensitive" })
        .column("meta", T.json())
        .unique(["any_case"])
        .check(Cond.isNotNull("exact"), { name: "exact_ck" })
    );
    try {
      const insert = (any_case: string, exact: string) =>
        run(Q.insert("words").values([{ any_case, exact, meta: "{}" }]));
      await insert("Ana", "Ana");
      await insert("Aná", "b");
      await insert("Ana ", "c");
      await expect(insert("ANA", "d")).rejects.toThrow(/duplicate/i);
      for (const text of ["ana", "Ana "])
        expect(await run(Q.select().from("words").where(Cond.equal("exact", text)))).toEqual([]);
      const collations = await run(Q.showCollations("words"));
      expect(collations.map((row) => [row.column_name, row.is_case_insensitive])).toEqual([
        ["any_case", 1],
        ["exact", 0],
      ]);
      const columns = await run(Q.describeTable("words"));
      expect(columns.map((row) => row.column_default)).toEqual([null, null, null]);
      expect(columns[2]!.data_type).toBe("json");
      // MariaDB adds a check of its own to a JSON column.
      const checks = await run(Q.showChecks("words"));
      expect(checks.map((row) => row.constraint_name)).toEqual(["exact_ck"]);
    } finally {
      await run(Q.dropTable("words"));
    }
  });

  it("opens a table without a key, whatever its types", async () => {
    const postgres = db.flavor === Q.flavors.postgres;
    await db.run("DROP TABLE IF EXISTS plain", []);
    await db.run(
      `CREATE TABLE plain (a point, b ${
        postgres ? "json[], c xml, d int[], e polygon, f bytea" : "json, f blob"
      }, g integer)`,
      []
    );
    try {
      await db.run("INSERT INTO plain (g) VALUES (2), (1)", []);
      const columns = await source.describeTable("plain", { signal });
      const request = buildRowsRequest(
        {
          table: "plain",
          filters: [],
          search: "",
          sort: null,
          page: 0,
          pageSize: 25,
        },
        columns
      );
      expect(
        (await source.selectRows(request, { signal })).map(({ g }) => g)
      ).toEqual([1, 2]);
    } finally {
      await db.run("DROP TABLE plain", []);
    }
  });

  it("runs every filter offered for every column", async () => {
    const typed = (item: StudioColumn, operator: FilterOperator) => {
      if (!needsValue(operator)) return {};
      const text =
        columnKind(item) === "datetime" ? "2027-01-31 08:09" : TYPED[item.name];
      const value = parseFilterValue(item, text ?? "1");
      if (value === null) throw new Error(`${item.name}: ${text}`);
      return { value };
    };
    for (const item of db.columns)
      for (const operator of filterOperators(item))
        await expect(
          rows({
            filters: [{ column: item.name, operator, ...typed(item, operator) }],
          }),
          `${item.name} ${operator}`
        ).resolves.toBeInstanceOf(Array);
  });

  it.each(Object.keys(TYPED))("edits %s and takes it back", async (name) => {
    const item = db.columns.find((other) => other.name === name)!;
    const before = await rows();
    for (const [index, row] of before.entries()) {
      const set = edited(name, TYPED[name]!);
      expect(await write(buildRowUpdate("samples", db.columns, row, set))).toBe(true);
      const after = await rows();
      // Nothing else has changed: no other column and no other row.
      expect(after).toEqual(
        before.map((other, at) =>
          at === index ? { ...row, [name]: after[at]![name] } : other
        )
      );
      // What the user sees and leaves as it is, is a valid value again.
      const text = valueText(item, after[index]![name]);
      expect(parseCellValue(item, text)).not.toHaveProperty("error");

      const undo = buildRowUpdate(
        "samples",
        db.columns,
        { ...row, ...set },
        { [name]: row[name] ?? null }
      );
      expect(await write(undo)).toBe(true);
      expect(await rows()).toEqual(before);
    }
  });

  it.each(["name", "body", "qty", "price", "active", "day", "at", "status", "ref", "clock"])(
    "does not overwrite a newer %s",
    async (name) => {
      const [row] = await rows();
      const mine = buildRowUpdate(
        "samples",
        db.columns,
        row!,
        edited(name, TYPED[name]!)
      );
      expect(Object.keys(mine.expected)).toEqual([name]);
      const theirs = {
        name: "Zoe",
        body: null,
        qty: 11,
        price: "1234.5601",
        active: null,
        day: "2026-03-01",
        at: "2026-02-28 10:20:30.123457",
        status: null,
        ref: null,
        clock: "10:20:30.123457",
      }[name]!;
      expect(await write({ ...mine, expected: {}, set: { [name]: theirs } })).toBe(true);
      expect(await write(mine)).toBe(false);
      expect((await rows())[0]![name]).not.toEqual(mine.set[name]);
    }
  );

  it.each([
    ["name", "ANN"],
    ["name", "Ann "],
    ["name", "Ánn"],
    ["status", "Paid"],
  ])("sees that %s was changed to '%s'", async (name, theirs) => {
    const [row] = await rows();
    const mine = buildRowUpdate("samples", db.columns, row!, { [name]: "it's" });
    const all = buildRowDelete("samples", db.columns, row!);
    expect(await write({ ...mine, expected: {}, set: { [name]: theirs } })).toBe(true);
    expect(await write(mine)).toBe(false);
    expect(await source.deleteRow(all)).toBe(false);
    const { key } = mine;
    const fresh = await source.selectRow({ table: "samples", key }, db.columns);
    expect(fresh![name]).toBe(theirs);
    expect(
      await write(buildRowUpdate("samples", db.columns, fresh!, { [name]: "it's" }))
    ).toBe(true);
  });

  it("compares text of another character set", async () => {
    const latin = dialect === "mysql" ? " CHARACTER SET latin1" : "";
    await db.run("DROP TABLE IF EXISTS words", []);
    await db.run(
      `CREATE TABLE words (id int PRIMARY KEY, word varchar(20)${latin}, code char(5))`,
      []
    );
    try {
      await db.run("INSERT INTO words VALUES (1, 'Café', 'ab')", []);
      const columns = await source.describeTable("words", { signal });
      const key = { table: "words", key: { id: 1 } };
      const row = await source.selectRow(key, columns);
      expect(row!.word).toBe("Café");
      const set = { word: "CAFÉ", code: "AB" };
      expect(await write(buildRowUpdate("words", columns, row!, set))).toBe(true);
      expect(await write(buildRowUpdate("words", columns, row!, set))).toBe(false);
    } finally {
      await db.run("DROP TABLE words", []);
    }
  });

  it("edits and deletes rows with a binary key", async () => {
    const postgres = db.flavor === Q.flavors.postgres;
    await db.run("DROP TABLE IF EXISTS files", []);
    await db.run(
      `CREATE TABLE files (id ${postgres ? "bytea" : "binary(16)"} PRIMARY KEY, name varchar(20))`,
      []
    );
    const id = (last: string) => Buffer.from(`00ff27${"5c".repeat(12)}${last}`, "hex");
    const one = postgres ? "$1" : "?";
    try {
      await db.run(`INSERT INTO files VALUES (${one}, 'a')`, [id("01")]);
      await db.run(`INSERT INTO files VALUES (${one}, 'b')`, [id("02")]);
      const columns = await source.describeTable("files", { signal });
      const read = async () =>
        readRows(
          columns,
          await source.selectRows(
            { table: "files", columns: ["id", "name"], filters: [], orderBy: [{ column: "id", direction: "asc" }], limit: 9, offset: 0 },
            { signal }
          ),
          source.dialect
        );
      const [row] = await read();
      expect(String(row!.id)).toBe(`0x${id("01").toString("hex")}`);
      const update = buildRowUpdate("files", columns, row!, { name: "c" });
      expect(await write(update)).toBe(true);
      expect((await read()).map(({ name }) => name)).toEqual(["c", "b"]);
      expect(await write(update)).toBe(false);
      const [changed] = await read();
      expect(await source.deleteRow(buildRowDelete("files", columns, changed!))).toBe(true);
      expect((await read()).map(({ name }) => name)).toEqual(["b"]);
    } finally {
      await db.run("DROP TABLE files", []);
    }
  });

  it("orders a table without a key by its index", async () => {
    await db.run("DROP TABLE IF EXISTS log", []);
    await db.run("CREATE TABLE log (actor varchar(20), at timestamp NOT NULL, n integer)", []);
    try {
      await db.run("CREATE INDEX log_at_idx ON log (at DESC)", []);
      await db.run(
        "INSERT INTO log VALUES ('b', '2026-01-01', 1), ('a', '2026-01-01', 2), ('c', '2026-01-02', 3)",
        []
      );
      const columns = await source.describeTable("log", { signal });
      const indexes = await source.listIndexes("log", { signal });
      const state = { table: "log", filters: [], search: "", sort: null, page: 0, pageSize: 25 };
      const request = buildRowsRequest(state, columns, indexes);
      expect(request.orderBy[0]).toEqual({ column: "at", direction: "desc" });
      const found = await source.selectRows(request, { signal });
      expect(found.map(({ n }) => n)).toEqual([3, 2, 1]);
      await db.run("CREATE UNIQUE INDEX log_key ON log (at, n)", []);
      const unique = await source.listIndexes("log", { signal });
      // A unique index can hold NULL several times, so it is no key by itself.
      expect(buildRowsRequest(state, columns, unique).orderBy.map(({ column }) => column)).toEqual(
        ["at", "n", "actor"]
      );
    } finally {
      await db.run("DROP TABLE log", []);
    }
  });

  it("adds a row with every value and with only a few", async () => {
    const before = await rows();
    const typed = Object.assign(
      {},
      ...Object.entries(TYPED).map(([name, text]) => edited(name, text))
    ) as StudioRow;
    await source.insertRow("samples", { id: "9007199254740995", line: 1, ...typed });
    await source.insertRow("samples", { id: 5, line: 1, name: "", day: null });
    const after = await rows();
    expect(after).toHaveLength(before.length + 2);
    expect(after).toEqual(expect.arrayContaining(before));
    const full = after.find((row) => row.id === "9007199254740995")!;
    for (const [name, text] of Object.entries(TYPED)) {
      const item = db.columns.find((other) => other.name === name)!;
      const shown = valueText(item, full[name]);
      if (name === "meta") expect(JSON.parse(shown)).toEqual(JSON.parse(text));
      else if (name === "at" || name === "clock") expect(shown).toContain("08:09:10.5");
      else expect(shown).toBe(text);
    }
    const few = after.find((row) => String(row.id) === "5")!;
    expect(few).toMatchObject({ name: "", day: null, qty: null, status: null });
    // The same key again, and a missing name.
    await expect(
      source.insertRow("samples", { id: 5, line: 1, name: "again" })
    ).rejects.toThrow();
    await expect(source.insertRow("samples", { id: 6, line: 1 })).rejects.toThrow();
    expect(await rows()).toEqual(after);
  });

  it("sees which columns number themselves and have a default", async () => {
    const postgres = db.flavor === Q.flavors.postgres;
    await db.run("DROP TABLE IF EXISTS numbered", []);
    await db.run(
      `CREATE TABLE numbered (id ${
        postgres ? "serial" : "int AUTO_INCREMENT"
      } PRIMARY KEY, state varchar(10) NOT NULL DEFAULT 'new', note text)`,
      []
    );
    try {
      const columns = await source.describeTable("numbered", { signal });
      expect(columns.map((item) => item.autoIncrement)).toEqual([true, false, false]);
      expect(columns[1]!.default).toContain("new");
      await source.insertRow("numbered", { note: "a" });
      const { rows: stored } = await db.run("SELECT * FROM numbered", []);
      expect(stored).toEqual([{ id: 1, state: "new", note: "a" }]);
    } finally {
      await db.run("DROP TABLE numbered", []);
    }
  });

  it("deletes one row, unless it has changed", async () => {
    const before = await rows();
    for (const row of before) {
      const [first, ...rest] = await rows();
      const seen = buildRowDelete("samples", db.columns, first!);
      expect(first).toEqual(row);
      const renamed = buildRowUpdate("samples", db.columns, first!, { name: "Zoe" });
      expect(await write(renamed)).toBe(true);
      expect(await source.deleteRow(seen)).toBe(false);
      expect(await rows()).toHaveLength(rest.length + 1);
      const [fresh] = await rows();
      expect(
        await source.deleteRow(buildRowDelete("samples", db.columns, fresh!))
      ).toBe(true);
      expect(await rows()).toEqual(rest);
    }
  });

  it("picks true, false and NULL of a boolean", async () => {
    const active = async () => (await rows())[0]!;
    // As the database describes the column, not as the test does.
    const columns = await source.describeTable("samples", { signal });
    expect(columnKind(columns.find(({ name }) => name === "active")!)).toBe(
      "boolean"
    );
    for (const value of [false, null, true, false]) {
      const update = buildRowUpdate("samples", columns, await active(), {
        active: value,
      });
      expect(await write(update)).toBe(true);
      expect((await active()).active).toBe(value);
    }
  });

  it("picks and filters by the values of an enum", async () => {
    const columns = await source.describeTable("samples", { signal });
    const status = columns.find(({ name }) => name === "status")!;
    const values = columnValues(status)!;
    expect(values).toEqual(["new", "Paid", "it's", "a\\b", ""]);
    expect(isEditable(status)).toBe(true);
    for (const value of values) {
      const update = buildRowUpdate("samples", columns, (await rows())[0]!, {
        status: value,
      });
      expect(await write(update)).toBe(true);
      const found = await rows({
        filters: [
          {
            column: "status",
            operator: "equals",
            value: parseFilterValue(status, value)!,
          },
        ],
      });
      expect(found.map((row) => row.status)).toContain(value);
      expect(new Set(found.map((row) => row.status)).size).toBe(1);
    }
  });

  it("edits every column at once", async () => {
    const [row, ...others] = await rows();
    const set = Object.assign(
      {},
      ...db.columns
        .filter(isEditable)
        .map(({ name }) => edited(name, TYPED[name]!))
    ) as StudioRow;
    expect(await write(buildRowUpdate("samples", db.columns, row!, set))).toBe(true);
    const after = await rows();
    expect(after[0]).toMatchObject({ name: TYPED.name, body: TYPED.body });
    expect(after.slice(1)).toEqual(others);
  });

  it("reports a value the database refuses", async () => {
    const [row] = await rows();
    const update = buildRowUpdate("samples", db.columns, row!, {
      status: "unknown",
    });
    await expect(write(update)).rejects.toThrow();
  });

  it("lists tables and columns with their keys", async () => {
    expect(await source.listTables({ signal })).toContainEqual({
      name: "samples",
      readOnly: false,
    });
    const columns = await source.describeTable("samples", { signal });
    const facts = (all: StudioColumn[]) =>
      all.map(({ name, nullable, primaryKey = false }) => ({
        name,
        nullable,
        primaryKey,
      }));
    expect(facts(columns)).toEqual(facts(db.columns));
    expect(columns.map(columnKind)).toEqual(db.columns.map(columnKind));
  });

  it("creates, changes and drops structure", async () => {
    const mysql = dialect === "mysql";
    const run = async (build: () => StructureQuery) => {
      const { query, error } = checkStructure(build, dialect);
      if (!query) throw new Error(error);
      await source.changeStructure(query);
    };
    for (const name of ["notes", "people"])
      if ((await source.listTables({ signal })).some((t) => t.name === name))
        await run(() => dropTable(name));

    const text = { ...newType(), length: "40" };
    await run(() =>
      createTable({
        name: "people",
        columns: [
          { name: "id", type: newType("int64"), nullable: false, primaryKey: true },
          { name: "name", type: text, nullable: false, primaryKey: false },
          { name: "boss", type: newType("int64"), nullable: true, primaryKey: false },
        ],
        foreignKeys: [
          {
            table: "people",
            columns: [{ own: "boss", other: "id" }],
            onDelete: "SET NULL",
            onUpdate: "NO ACTION",
          },
        ],
      })
    );
    await run(() =>
      createTable({
        name: "notes",
        columns: [
          { name: "id", type: newType("int32"), nullable: false, primaryKey: true },
          { name: "person", type: newType("int64"), nullable: true, primaryKey: false },
        ],
        foreignKeys: [],
      })
    );
    await run(() =>
      addColumn("notes", {
        name: "state",
        type: text,
        nullable: false,
        default: "it's new",
        references: null,
      })
    );
    await run(() => renameColumn("notes", "state", "status"));
    const columns = await source.describeTable("notes", { signal });
    expect(columns.map(({ name }) => name)).toEqual(["id", "person", "status"]);
    expect(columns[2]!.nullable).toBe(false);
    expect(columns[2]!.default).toContain("new");

    await run(() =>
      createIndex(
        "notes",
        {
          name: "notes_status_idx",
          columns: [
            { name: "status", direction: "DESC" },
            { name: "id", direction: "ASC" },
          ],
          unique: true,
          where: mysql
            ? null
            : { column: "id", operator: "gt", value: "10" },
        },
        columns
      )
    );
    const indexes = await source.listIndexes("notes", { signal });
    expect(indexes.filter((index) => index.primaryKey)).toMatchObject([
      { unique: true, columns: "id" },
    ]);
    expect(indexes.find((index) => !index.primaryKey)).toEqual({
      name: "notes_status_idx",
      unique: true,
      primaryKey: false,
      columns: "status DESC, id",
      where: mysql ? undefined : "(id > 10)",
    });
    await run(() => dropIndex("notes", "notes_status_idx"));
    expect(await source.listIndexes("notes", { signal })).toHaveLength(1);

    await run(() =>
      addForeignKey("notes", {
        name: "notes_person_fk",
        table: "people",
        columns: [{ own: "person", other: "id" }],
        onDelete: "CASCADE",
        onUpdate: "NO ACTION",
      })
    );
    expect(await source.listForeignKeys("notes", { signal })).toEqual([
      {
        name: "notes_person_fk",
        columns: ["person"],
        schema: mysql ? "studio" : "public",
        table: "people",
        referencedColumns: ["id"],
        onDelete: "CASCADE",
        // MariaDB reports a missing action as RESTRICT, which means the same there.
        onUpdate: db.flavor === Q.flavors.mariadb ? "RESTRICT" : "NO ACTION",
      },
    ]);
    // The database has the last word, and its reason reaches the user.
    await expect(run(() => dropTable("people"))).rejects.toThrow(
      /people|notes|foreign key/
    );
    // Emptying a table follows its foreign keys.
    await source.insertRow("people", { id: 1, name: "Ann" });
    await source.insertRow("notes", { id: 1, person: 1 });
    await run(() => emptyTable("people"));
    for (const table of ["people", "notes"])
      expect((await db.run(`SELECT * FROM ${table}`, [])).rows).toEqual([]);
    // The faster way refuses a referenced table, even without rows.
    await expect(run(() => truncateTable("people"))).rejects.toThrow(
      /truncate/i
    );
    await run(() => dropForeignKey("notes", "notes_person_fk"));
    await source.insertRow("people", { id: 1, name: "Ann" });
    await run(() => truncateTable("people"));
    expect((await db.run("SELECT * FROM people", [])).rows).toEqual([]);
    expect(await source.listForeignKeys("notes", { signal })).toEqual([]);
    await run(() => dropColumn("notes", "status"));
    await run(() => dropTable("notes"));
    await run(() => dropTable("people"));
    expect(
      (await source.listTables({ signal })).map(({ name }) => name)
    ).not.toContain("people");
  });

  it("restarts automatic IDs when a table is emptied at once", async () => {
    const run = async (query: { toSQL(flavor: Database["flavor"]): string }) =>
      (await db.run(query.toSQL(db.flavor), [])).rows;
    await run(Q.dropTable("numbered", { ifExists: true }));
    await run(
      Q.createTable("numbered")
        .column("id", T.int64(), { primaryKey: true, autoIncrement: true })
        .column("n", T.int32())
    );
    const insert = Q.insert("numbered").values([{ n: 1 }, { n: 2 }]);
    const ids = async () => {
      await run(insert);
      const rows = (await run(Q.select().from("numbered").orderBy("id"))) ?? [];
      return rows.map(({ id }) => Number(id));
    };
    expect(await ids()).toEqual([1, 2]);
    await run(emptyTable("numbered"));
    expect(await ids()).toEqual([3, 4]);
    await run(truncateTable("numbered"));
    expect(await ids()).toEqual([1, 2]);
    await run(Q.dropTable("numbered"));
  });
});
