import { beforeAll, describe, expect, it, vi } from "vitest";
import { Q } from "@jakub.knejzlik/ts-query";
import {
  buildRowsRequest,
  buildRowDelete,
  buildRowUpdate,
  collectRows,
  createSource,
  columnKind,
  columnValues,
  filterOperators,
  isSearchable,
  isSortable,
  isEditable,
  needsValue,
  parseCellValue,
  parseFilterValue,
  pickedDate,
  pickedTime,
  pickerValue,
  readBooleans,
  readRows,
  rowProblem,
  toCsv,
  toUpdateMutation,
  valueText,
  type FilterOperator,
  type DataAdapter,
  type QueryResult,
  type Source,
  type StudioColumn,
  type StudioFilter,
  type StudioIndex,
  type ViewState,
} from "../src/core/index.js";
import { openDemoDatabase } from "../stories/demo/database.js";
import { sqliteAdapter } from "../stories/demo/sqlite-adapter.js";

const signal = new AbortController().signal;
const column = (type: string): StudioColumn => ({ name: "c", type });

describe("columnKind", () => {
  it.each([
    ["integer", "number"],
    ["int8", "number"],
    ["BIGINT", "number"],
    ["numeric(10,2)", "number"],
    ["double precision", "number"],
    ["bigserial", "number"],
    ["interval", "other"],
    ["point", "other"],
    ["integer[]", "other"],
    ["varchar(20)", "text"],
    ["uuid", "text"],
    ["boolean", "boolean"],
    ["date", "date"],
    ["timestamp with time zone", "datetime"],
    ["datetime", "datetime"],
    ["time", "time"],
    ["time without time zone", "time"],
    ["time[]", "other"],
    ["jsonb", "json"],
    ["bytea", "other"],
    ["tinyint(1)", "boolean"],
    ["tinyint(4)", "number"],
  ])("%s is %s", (type, kind) => {
    expect(columnKind(column(type))).toBe(kind);
  });

  it("prefers the kind given by the adapter", () => {
    expect(columnKind({ ...column("integer"), kind: "boolean" })).toBe(
      "boolean"
    );
  });
});

describe("parseFilterValue", () => {
  it.each([
    ["integer", " 42 ", 42],
    ["numeric", "-1.50", -1.5],
    ["bigint", "9007199254740993", "9007199254740993"],
    ["integer", "12a", null],
    ["integer", "", null],
    ["date", "2026-02-28", "2026-02-28"],
    ["date", "2026-02-30", null],
    ["timestamp", "2026-02-28T14:30", "2026-02-28 14:30"],
    ["timestamp", "2026-02-28", "2026-02-28"],
    ["timestamp", "2026-02-28 25:00", null],
    ["timestamp", "2026-02-28 10:00:00.123456", "2026-02-28 10:00:00.123456"],
    ["timestamp", "2026-02-28 10:00+01", null],
    ["timestamptz", "2026-02-28 10:00+01", "2026-02-28 10:00+01"],
    ["text", "a b", "a b"],
    ["text", "   ", null],
  ])("%s %j → %j", (type, input, expected) => {
    expect(parseFilterValue(column(type), input)).toBe(expected);
  });
});

describe("columnValues", () => {
  it.each([
    ["enum('new','paid')", ["new", "paid"]],
    ["ENUM('it''s', 'a, b', 'x)', '')", ["it's", "a, b", "x)", ""]],
    // MySQL escapes a backslash, DuckDB does not.
    ["enum('a\\\\b','c\\nd')", ["a\\b", "c\nd"]],
    ["enum('a\\b', 'c')", ["a\\b", "c"]],
    // DuckDB, a list of enum values.
    ["enum('new', 'paid')[]", undefined],
    ["varchar(20)", undefined],
  ])("reads them from %s", (type, values) => {
    expect(columnValues(column(type))).toEqual(values);
  });

  it("takes them from the adapter first", () => {
    const status = { ...column("USER-DEFINED"), values: ["new"] };
    expect(columnValues(status)).toEqual(["new"]);
    expect(columnKind(status)).toBe("text");
    expect(filterOperators(status)).not.toContain("contains");
    expect(columnValues({ ...column("enum('a')"), values: [] })).toBe(undefined);
  });

  it("keeps their letter case and an empty value", async () => {
    const source = createSource({
      execute: async (query) => ({
        rows: query.serialize().includes("primary_key")
          ? []
          : [{ column_name: "status", data_type: "ENUM('New','')" }],
      }),
    });
    const [status] = await source.describeTable("orders", { signal });
    expect(status!.type).toBe("enum('New','')");
    expect(parseFilterValue(status!, "")).toBe("");
  });
});

describe("a picked date", () => {
  it.each([
    ["", "2027-01-31", "2027-01-31"],
    ["", "2027-01-31T08:09", "2027-01-31 08:09"],
    // Another day keeps the exact time, another time starts at the minute.
    ["2026-12-20 14:30:17.123456+01", "2027-01-31T14:30", "2027-01-31 14:30:17.123456+01"],
    ["2026-12-20T14:30:17.123456Z", "2026-12-20T15:00", "2026-12-20T15:00:00Z"],
    ["2026-12-20 14:30", "2026-12-20T15:00", "2026-12-20 15:00"],
  ])("turns %j with %s into %s", (text, picked, result) => {
    expect(pickedDate(text, picked)).toBe(result);
  });

  it("starts from the text of the field", () => {
    const at = column("datetime");
    expect(pickerValue(at, "2026-12-20 14:30:17.5+01")).toBe("2026-12-20T14:30");
    expect(pickerValue(at, "2026-12-20")).toBe("2026-12-20T00:00");
    expect(pickerValue(at, "2026-02-30 10:00")).toBe("");
    expect(pickerValue(column("date"), "2026-12-20")).toBe("2026-12-20");
  });
});

describe("against SQLite", () => {
  let source: Source;
  let columns: StudioColumn[];
  beforeAll(async () => {
    source = createSource(sqliteAdapter(await openDemoDatabase()));
    columns = await source.describeTable("orders", { signal });
  });

  const select = async (patch: Partial<ViewState>) =>
    readBooleans(
      columns,
      await source.selectRows(
        buildRowsRequest(
          {
            table: "orders",
            filters: [],
            search: "",
            sort: null,
            page: 0,
            pageSize: 100,
            ...patch,
          },
          columns
        ),
        { signal }
      )
    );

  it("lists tables with columns and keys", async () => {
    const tables = await source.listTables({ signal });
    expect(tables.map((table) => table.name)).toEqual([
      "audit_log",
      "customers",
      "order_items",
      "orders",
      "products",
      "returns",
    ]);
    expect(tables.find((table) => table.name === "orders")?.rowCount).toBe(1240);
    expect(
      tables
        .find((table) => table.name === "order_items")
        ?.columns?.filter((item) => item.primaryKey)
        .map((item) => item.name)
    ).toEqual(["order_id", "product_id"]);
  });

  it("asks for one row more than the page holds and pages without gaps", async () => {
    const sort = { column: "status", direction: "asc" } as const;
    const first = await select({ sort });
    const second = await select({ sort, page: 1 });
    expect(first).toHaveLength(101);
    expect(second[0]).toEqual(first[100]);
  });

  it("orders numbers by value", async () => {
    const totals = (
      await select({ sort: { column: "total", direction: "desc" } })
    ).map((row) => row.total as number);
    expect(totals).toEqual([...totals].sort((a, b) => b - a));
  });

  type Row = { status: string; note: string | null; total: number; is_paid: boolean; created_at: string };
  it.each<[StudioFilter, (row: Row) => boolean]>([
    [{ column: "status", operator: "contains", value: "IPP" }, (r) => r.status === "shipped"],
    [{ column: "status", operator: "startsWith", value: "de" }, (r) => r.status === "delivered"],
    [{ column: "status", operator: "equals", value: "paid" }, (r) => r.status === "paid"],
    [{ column: "status", operator: "notEquals", value: "paid" }, (r) => r.status !== "paid"],
    [{ column: "total", operator: "gt", value: 20000 }, (r) => r.total > 20000],
    [{ column: "total", operator: "lte", value: 900 }, (r) => r.total <= 900],
    [{ column: "is_paid", operator: "isTrue" }, (r) => r.is_paid === true],
    [{ column: "is_paid", operator: "isFalse" }, (r) => r.is_paid === false],
    [{ column: "note", operator: "isNull" }, (r) => r.note === null],
    [{ column: "note", operator: "isNotNull" }, (r) => r.note !== null],
    [{ column: "created_at", operator: "gte", value: "2026-12-20" }, (r) => r.created_at >= "2026-12-20"],
  ])("filters by %j", async (filter, matches) => {
    const rows = await select({ filters: [filter] });
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => matches(row as unknown as Row))).toBe(true);
  });

  it("combines filters and searches text columns only", async () => {
    const rows = await select({
      search: "front desk",
      filters: [{ column: "status", operator: "equals", value: "new" }],
    });
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows)
      expect(row).toMatchObject({
        note: "Leave at the front desk",
        status: "new",
      });
  });

  it("binds typed text instead of putting it into the SQL", async () => {
    expect(
      await select({
        filters: [
          { column: "status", operator: "equals", value: "x' OR '1'='1" },
        ],
      })
    ).toEqual([]);
  });

  it("finds % and _ as they are typed", async () => {
    const note = async (text: string) =>
      source.updateRow({
        table: "orders",
        key: { id: 1 },
        set: { note: text },
        expected: {},
      });
    const [before] = (await select({
      filters: [{ column: "id", operator: "equals", value: 1 }],
    })) as { note: string | null }[];
    await note("100% wool_x!");
    const ids = async (patch: Partial<ViewState>) =>
      (await select(patch)).map((row) => row.id);
    const filter = (operator: FilterOperator, value: string) => ({
      filters: [{ column: "note", operator, value }],
    });
    for (const search of ["100%", "L_X", "x!", "%"])
      expect(await ids({ search }), search).toEqual([1]);
    expect(await ids({ search: "1%w" })).toEqual([]);
    expect(await ids(filter("contains", "0%"))).toEqual([1]);
    expect(await ids(filter("startsWith", "100%"))).toEqual([1]);
    expect(await ids(filter("startsWith", "1_0"))).toEqual([]);
    await source.updateRow({
      table: "orders",
      key: { id: 1 },
      set: { note: before!.note },
      expected: {},
    });
  });

  it("runs every operator offered for every column", async () => {
    const sample = (item: StudioColumn, operator: FilterOperator) =>
      !needsValue(operator)
        ? {}
        : { value: columnKind(item) === "number" ? 1 : "2026-01-01" };
    for (const item of columns)
      for (const operator of filterOperators(item))
        await select({
          filters: [{ column: item.name, operator, ...sample(item, operator) }],
        });
  });

  it("collects every row for an export, or stops at the limit", async () => {
    const request = buildRowsRequest(
      { table: "orders", filters: [], search: "", sort: null, page: 3, pageSize: 25 },
      columns
    );
    const spy = vi.spyOn(source, "selectRows");
    const all = await collectRows(source, request, 10_000, signal);
    expect(all.limited).toBe(false);
    expect(new Set(all.rows.map((row) => row.id)).size).toBe(1240);
    expect(spy.mock.calls.every(([call]) => call.limit <= 500)).toBe(true);

    const some = await collectRows(source, request, 600, signal);
    expect(some).toMatchObject({ limited: true });
    expect(some.rows).toHaveLength(600);
    // Exactly as many rows as the limit allows is a complete export.
    const exact = await collectRows(source, request, 1240, signal);
    expect(exact.limited).toBe(false);
  });
});

describe("toCsv", () => {
  it("quotes, keeps numbers and disarms formulas", () => {
    expect(
      toCsv(
        ["a", "=b"],
        [
          { a: 'say "hi", ok', "=b": null },
          { a: -5, "=b": "-5.20" },
          { a: "=1+1", "=b": { x: 1 } },
        ]
      )
    ).toBe(
      '\uFEFFa,\'=b\r\n"say ""hi"", ok",\r\n-5,-5.20\r\n\'=1+1,"{""x"":1}"\r\n'
    );
  });
});

describe("parseCellValue", () => {
  it.each([
    ["integer", " 42 ", 42],
    ["numeric", "-1.50", -1.5],
    ["bigint", "9007199254740993", "9007199254740993"],
    ["boolean", "TRUE", true],
    ["text", " kept as typed ", " kept as typed "],
    ["date", "2026-02-28", "2026-02-28"],
    ["timestamptz", "2026-02-28 10:00:00.123456+01", "2026-02-28 10:00:00.123456+01"],
    ["json", '{"a": 1}', '{"a": 1}'],
  ])("reads %s %j", (type, input, value) => {
    expect(parseCellValue(column(type), input)).toEqual({ value });
  });

  it.each([
    ["integer", "1.5", "Enter a whole number"],
    ["numeric", "", "Enter a number"],
    ["boolean", "yes", "Enter true or false"],
    ["date", "2026-02-30", "Use YYYY-MM-DD"],
    ["datetime", "2026-02-28", "Use YYYY-MM-DD HH:MM"],
    ["json", "{a}", "This is not valid JSON"],
  ])("refuses %s %j", (type, input, error) => {
    expect(parseCellValue(column(type), input)).toEqual({ error });
  });
});

describe("valueText", () => {
  it("indents JSON unless that would round a number", () => {
    expect(valueText(column("json"), '{"a":1}')).toBe('{\n  "a": 1\n}');
    const long = '{"a":9007199254740993}';
    expect(valueText(column("json"), long)).toBe(long);
  });
});

describe("row updates", () => {
  const columns: StudioColumn[] = [
    { name: "id", type: "integer", primaryKey: true },
    { name: "name", type: "text" },
    { name: "note", type: "text", nullable: true },
    { name: "ratio", type: "double precision" },
    { name: "seen", type: "timestamptz" },
    { name: "meta", type: "jsonb" },
  ];
  const row = {
    id: 1,
    name: "a",
    note: null,
    ratio: 0.1,
    seen: "2026-01-01T10:00:00.123Z",
    meta: { a: 1 },
  };

  it("expects old values only where the database can compare them", () => {
    expect(
      buildRowUpdate("t", columns, row, {
        name: "b",
        note: "x",
        ratio: 0.2,
        seen: "2026-01-02 10:00",
        meta: { a: 2 },
      })
    ).toEqual({
      table: "t",
      key: { id: 1 },
      set: {
        name: "b",
        note: "x",
        ratio: 0.2,
        seen: "2026-01-02 10:00",
        meta: '{"a":2}',
      },
      expected: { name: "a", note: null },
      text: ["name"],
    });
  });

  it("never builds an update without a key or a value", () => {
    const update = { table: "t", key: {}, set: { a: 1 }, expected: {} };
    expect(() => toUpdateMutation(update)).toThrow("primary key");
    expect(() =>
      toUpdateMutation({ ...update, key: { id: 1 }, set: {} })
    ).toThrow("at least one value");
  });

  it("changes one row, and none that somebody else has changed", async () => {
    const db = await openDemoDatabase();
    const source = createSource(sqliteAdapter(db));
    const items = await source.describeTable("order_items", { signal });
    const read = () =>
      db.selectObjects("SELECT * FROM order_items ORDER BY order_id, product_id");
    const [first, ...others] = read();
    const update = buildRowUpdate("order_items", items, first!, {
      quantity: 77,
    });
    expect(update.key).toEqual({
      order_id: first!.order_id,
      product_id: first!.product_id,
    });
    expect(await source.updateRow(update)).toBe(true);
    expect(read()).toEqual([{ ...first, quantity: 77 }, ...others]);
    expect(await source.updateRow({ ...update, set: { quantity: 5 } })).toBe(
      false
    );
    expect(read()[0]).toEqual({ ...first, quantity: 77 });
  });

  it("picks true, false and NULL of a boolean", async () => {
    const db = await openDemoDatabase();
    db.exec("CREATE TABLE flags (id INTEGER PRIMARY KEY, flag BOOLEAN)");
    db.exec("INSERT INTO flags VALUES (1, 1)");
    const source = createSource(sqliteAdapter(db));
    const flags = await source.describeTable("flags", { signal });
    let row = readBooleans(flags, [{ id: 1, flag: 1 }])[0]!;
    for (const [flag, stored] of [[false, 0], [null, null], [true, 1]] as const) {
      expect(await source.updateRow(buildRowUpdate("flags", flags, row, { flag }))).toBe(true);
      expect(db.selectValue("SELECT flag FROM flags")).toBe(stored);
      row = { ...row, flag };
    }
  });

  it("sees a change of letter case only", async () => {
    const db = await openDemoDatabase();
    db.exec("CREATE TABLE names (id INTEGER PRIMARY KEY, name TEXT COLLATE NOCASE)");
    db.exec("INSERT INTO names VALUES (1, 'Ann')");
    const source = createSource(sqliteAdapter(db));
    const names = await source.describeTable("names", { signal });
    const row = { id: 1, name: "Ann" };
    db.exec("UPDATE names SET name = 'ANN'");
    expect(
      await source.updateRow(buildRowUpdate("names", names, row, { name: "Eva" }))
    ).toBe(false);
    expect(await source.deleteRow(buildRowDelete("names", names, row))).toBe(false);
    expect(db.selectValue("SELECT name FROM names")).toBe("ANN");
    const fresh = await source.selectRow({ table: "names", key: { id: 1 } }, names);
    expect(fresh).toEqual({ id: 1, name: "ANN" });
    expect(
      await source.updateRow(buildRowUpdate("names", names, fresh!, { name: "Eva" }))
    ).toBe(true);
    expect(await source.selectRow({ table: "names", key: { id: 2 } }, names)).toBeNull();
  });

  it("finds rows by a binary key", async () => {
    const db = await openDemoDatabase();
    db.exec("CREATE TABLE files (id BLOB PRIMARY KEY, name TEXT)");
    db.exec("INSERT INTO files VALUES (x'00ff', 'a'), (x'00fe', 'b')");
    const source = createSource(sqliteAdapter(db));
    const files = await source.describeTable("files", { signal });
    const read = async () =>
      readRows(
        files,
        await source.selectRows(
          { table: "files", columns: ["id", "name"], filters: [], orderBy: [{ column: "id", direction: "desc" }], limit: 9, offset: 0 },
          { signal }
        ),
        "sqlite"
      );
    const [row] = await read();
    expect(String(row!.id)).toBe("0x00ff");
    expect(
      await source.updateRow(buildRowUpdate("files", files, row!, { name: "c" }))
    ).toBe(true);
    expect((await read()).map(({ name }) => name)).toEqual(["c", "b"]);
    const [changed] = await read();
    expect(await source.deleteRow(buildRowDelete("files", files, changed!))).toBe(true);
    expect((await read()).map(({ name }) => name)).toEqual(["b"]);
  });

  it("writes NULL and finds a value that was NULL", async () => {
    const db = await openDemoDatabase();
    const source = createSource(sqliteAdapter(db));
    const orders = await source.describeTable("orders", { signal });
    const before = db.selectObject("SELECT * FROM orders WHERE note IS NULL")!;
    const note = () =>
      db.selectValue("SELECT note FROM orders WHERE id = ?", [before.id!]);
    const text = `it's "quoted"\r\nand long`;
    const set = buildRowUpdate("orders", orders, before, { note: text });
    expect(await source.updateRow(set)).toBe(true);
    expect(note()).toBe(text);
    const back = buildRowUpdate(
      "orders",
      orders,
      { ...before, note: text },
      { note: null }
    );
    expect(await source.updateRow(back)).toBe(true);
    expect(note()).toBeNull();
  });
});

describe("rows that cannot be told apart", () => {
  const key = (type: string): StudioColumn[] => [
    { name: "id", type, primaryKey: true },
    { name: "name", type: "text" },
  ];
  it.each([
    ["bigint", 1, null],
    ["bigint", "9007199254740993", null],
    ["bigint", 9007199254740993n, null],
    ["bigint", Number.MAX_SAFE_INTEGER, null],
    ["bigint", 9007199254740992, "rounded"],
    ["bigint", -9007199254740992, "rounded"],
    ["decimal(30,20)", 0.5, null],
    ["decimal(30,20)", 0.12345678901234568, "rounded"],
    ["timestamptz", "2026-01-01 10:00:00.123456+00", null],
    ["timestamptz", "2026-01-01T10:00:00.123Z", "rounded"],
    ["timestamptz", new Date(0), "rounded"],
    ["binary(16)", { type: "Buffer", data: [1] }, "cannot look up"],
    ["text", "", null],
    ["text", null, "NULL"],
    ["text", undefined, "NULL"],
  ])("%s %s: %s", (type, id, problem) => {
    const row = { id, name: "a" };
    const found = rowProblem(key(type), row);
    if (problem === null) expect(found).toBeNull();
    else {
      expect(found).toContain(problem);
      expect(() => buildRowUpdate("t", key(type), row, { name: "b" })).toThrow(
        problem
      );
    }
  });
});

describe("readRows", () => {
  const files: StudioColumn[] = [{ name: "id", type: "binary(2)", primaryKey: true }];
  const read = (id: unknown, dialect?: "mysql") => {
    const [row] = readRows(files, [{ id }], dialect);
    return { text: String(row!.id), problem: rowProblem(files, row!) };
  };
  it.each([
    ["Buffer as JSON", { type: "Buffer", data: [1, 255] }],
    ["Uint8Array", new Uint8Array([1, 255])],
    ["Uint8Array as JSON", JSON.parse(JSON.stringify(new Uint8Array([1, 255])))],
    ["ArrayBuffer", new Uint8Array([1, 255]).buffer],
    ["array", [1, 255]],
  ])("reads the bytes of a key: %s", (_, id) => {
    expect(read(id, "mysql")).toEqual({ text: "0x01ff", problem: null });
    // Without a dialect Studio cannot send them back.
    expect(read(id).problem).toContain("cannot look up");
  });
  it.each([[{}], [{ a: 1 }], [[256]], [["1"]]])("refuses %j", (id) => {
    expect(read(id, "mysql").problem).toContain("cannot look up");
  });
});

describe("a time", () => {
  const time = column("time");
  it.each(["10:20", "10:20:30", "10:20:30.123456", "24:00:00", "-12:30:00", "838:59:59"])(
    "takes %s",
    (text) => {
      expect(parseCellValue(time, text)).toEqual({ value: text });
      expect(parseFilterValue(time, text)).toBe(text);
    }
  );
  it.each(["", "10", "10:60", "10:20:61", "10:20+02", "now"])(
    "refuses '%s'",
    (text) => {
      expect(parseCellValue(time, text).error).toBe("Use HH:MM or HH:MM:SS");
      expect(parseFilterValue(time, text)).toBeNull();
    }
  );
  it("takes a time zone where the column has one", () => {
    const zoned = column("time with time zone");
    expect(parseCellValue(zoned, "10:20:30+05:30")).toEqual({
      value: "10:20:30+05:30",
    });
    expect(isEditable(zoned)).toBe(true);
    expect(parseCellValue(column("time without time zone"), "10:20+02").error).toBeTruthy();
  });
  it("is picked and keeps the exact rest", () => {
    expect(pickerValue(time, "10:20:30.5")).toBe("10:20");
    expect(pickerValue(time, "100:20:30")).toBe("");
    expect(pickedTime("10:20:30.5+02", "10:20")).toBe("10:20:30.5+02");
    expect(pickedTime("10:20:30.5+02", "11:20")).toBe("11:20:00+02");
    expect(pickedTime("", "11:20")).toBe("11:20");
    expect(pickedTime("-12:30:00", "11:20")).toBe("11:20");
  });
});

describe("order without a primary key", () => {
  const log: StudioColumn[] = [
    { name: "actor", type: "text", nullable: false },
    { name: "at", type: "timestamp", nullable: false },
    { name: "code", type: "integer", nullable: true },
    { name: "payload", type: "json" },
  ];
  const index = (columns: string, patch: Partial<StudioIndex> = {}) => ({
    name: columns,
    unique: false,
    primaryKey: false,
    columns,
    ...patch,
  });
  const orderBy = (indexes: StudioIndex[], sort: ViewState["sort"] = null) =>
    buildRowsRequest(
      { table: "log", filters: [], search: "", sort, page: 0, pageSize: 1 },
      log,
      indexes
    )
      .orderBy.map(({ column, direction }) => `${column} ${direction}`)
      .join(", ");
  it.each([
    ["no index", [], "actor asc, at asc, code asc"],
    ["one index", [index("at DESC")], "at desc, actor asc, code asc"],
    ["a time over a text", [index("actor"), index("at")], "at asc, actor asc, code asc"],
    ["a unique index", [index("at"), index("actor, at", { unique: true })], "actor asc, at asc"],
    ["a unique index with NULL", [index("code", { unique: true })], "code asc, actor asc, at asc"],
    [
      "indexes that cannot serve every row",
      [index("at", { where: "code > 1" }), index("lower(actor)"), index("at DESC NULLS LAST")],
      "actor asc, at asc, code asc",
    ],
  ])("uses %s", (_, indexes, expected) => {
    expect(orderBy(indexes)).toBe(expected);
  });
  it("puts the column of the user first", () => {
    const unique = index("actor, at", { unique: true });
    expect(orderBy([unique], { column: "code", direction: "desc" })).toBe(
      "code desc, actor asc, at asc"
    );
  });

  const order = (types: string[]) =>
    buildRowsRequest(
      { table: "t", filters: [], search: "", sort: null, page: 0, pageSize: 1 },
      types.map((type) => ({ name: type, type }))
    ).orderBy.map((item) => item.column);
  it("leaves out types that a database cannot order", () => {
    expect(
      order([
        "point",
        "json[]",
        "ARRAY",
        "USER-DEFINED",
        "xml",
        "polygon",
        "integer",
        "bytea",
        "time without time zone",
        "text",
      ])
    ).toEqual(["integer", "bytea", "time without time zone", "text"]);
    expect(isSortable(column("point"))).toBe(false);
    expect(isSortable(column("json[]"))).toBe(false);
    // The user may still try these.
    expect(isSortable(column("USER-DEFINED"))).toBe(true);
    expect(isSortable(column("ARRAY"))).toBe(true);
  });
});

describe("isSearchable", () => {
  it.each([
    ["text", true],
    ["character varying(20)", true],
    ["VARCHAR(20)", true],
    ["longtext", true],
    ["uuid", false],
    ["enum('text')", false],
    ["integer", false],
  ])("%s: %s", (type, expected) => {
    expect(isSearchable(column(type))).toBe(expected);
  });
});

it("reads 1 and 0 of a boolean column", () => {
  expect(
    readBooleans(
      [column("tinyint(1)"), { name: "n", type: "int" }],
      [{ c: 1, n: 1 }, { c: "0", n: 0 }, { c: null }, { c: true }]
    )
  ).toEqual([{ c: true, n: 1 }, { c: false, n: 0 }, { c: null }, { c: true }]);
});

describe("createSource", () => {
  const answer = (result: QueryResult) => {
    const execute = vi.fn<DataAdapter["execute"]>(async () => result);
    return { execute, source: createSource({ execute }) };
  };

  it("lists tables and columns with ts-query when the adapter does not", async () => {
    const tables = answer({
      rows: [
        { table_schema: "public", table_name: "orders", table_type: "BASE TABLE" },
        { table_schema: "public", table_name: "totals", table_type: "VIEW" },
      ],
    });
    expect(await tables.source.listTables({ signal })).toEqual([
      { name: "orders", readOnly: false },
      { name: "totals", readOnly: true },
    ]);
    expect(tables.execute.mock.lastCall![0].toJSON()).toMatchObject({
      type: "show_tables",
    });

    const columns = answer({
      rows: [
        {
          column_name: "id",
          data_type: "BIGINT",
          is_nullable: "NO",
          is_auto_increment: "YES",
        },
      ],
    });
    expect(await columns.source.describeTable("orders", { signal })).toEqual([
      {
        name: "id",
        type: "bigint",
        nullable: false,
        primaryKey: true,
        autoIncrement: true,
      },
    ]);
    expect(
      columns.execute.mock.calls.map(([query]) => query.toJSON())
    ).toMatchObject([
      { type: "describe_table", tableName: "orders" },
      { type: "show_primary_key", tableName: "orders" },
    ]);
  });

  it("reports when more than one row was changed", async () => {
    const { source } = answer({ affectedRows: 2 });
    const update = { table: "t", key: { id: 1 }, set: { a: 1 }, expected: {} };
    await expect(source.updateRow(update)).rejects.toThrow(
      "2 rows were changed instead of one"
    );
    await expect(source.deleteRow(update)).rejects.toThrow(
      "2 rows were deleted instead of one"
    );
  });

  it("deletes only a row that its key finds", async () => {
    const { source, execute } = answer({ affectedRows: 1 });
    const row = { table: "t", key: { id: 1 }, expected: { a: null } };
    expect(await source.deleteRow(row)).toBe(true);
    expect(execute.mock.lastCall![0].toSQL(Q.flavors.postgres)).toBe(
      'DELETE FROM "t" WHERE "id" = 1 AND "a" IS NULL'
    );
    execute.mockClear();
    await expect(source.deleteRow({ ...row, key: {} })).rejects.toThrow(
      "needs a primary key"
    );
    await expect(source.insertRow("t", {})).rejects.toThrow("at least one value");
    expect(execute).not.toHaveBeenCalled();
  });

  it("does not take an unclear answer for success", async () => {
    const { source } = answer({});
    const update = { table: "t", key: { id: 1 }, set: { a: 1 }, expected: {} };
    await expect(source.updateRow(update)).rejects.toThrow("did not say");
    await expect(
      source.selectRows(
        { table: "t", columns: ["a"], filters: [], orderBy: [], limit: 1, offset: 0 },
        { signal }
      )
    ).rejects.toThrow("no rows");
  });
});
