import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  buildRowsRequest,
  collectRows,
  columnKind,
  filterOperators,
  needsValue,
  parseFilterValue,
  toCsv,
  type DataAdapter,
  type FilterOperator,
  type ViewerColumn,
  type ViewerFilter,
  type ViewState,
} from "../src/core/index.js";
import { openDemoDatabase } from "../stories/demo/database.js";
import { sqliteAdapter } from "../stories/demo/sqlite-adapter.js";

const signal = new AbortController().signal;
const column = (type: string): ViewerColumn => ({ name: "c", type });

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
    ["jsonb", "json"],
    ["bytea", "other"],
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
    ["text", "a b", "a b"],
    ["text", "   ", null],
  ])("%s %j → %j", (type, input, expected) => {
    expect(parseFilterValue(column(type), input)).toBe(expected);
  });
});

describe("against SQLite", () => {
  let adapter: DataAdapter;
  let columns: ViewerColumn[];
  beforeAll(async () => {
    adapter = sqliteAdapter(await openDemoDatabase());
    columns = await adapter.describeTable("orders", { signal });
  });

  const select = (patch: Partial<ViewState>) =>
    adapter.selectRows(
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
    );

  it("lists tables with columns and keys", async () => {
    const tables = await adapter.listTables({ signal });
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
  it.each<[ViewerFilter, (row: Row) => boolean]>([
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

  it("runs every operator offered for every column", async () => {
    const sample = (item: ViewerColumn, operator: FilterOperator) =>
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
    const spy = vi.spyOn(adapter, "selectRows");
    const all = await collectRows(adapter, request, 10_000, signal);
    expect(all.limited).toBe(false);
    expect(new Set(all.rows.map((row) => row.id)).size).toBe(1240);
    expect(spy.mock.calls.every(([call]) => call.limit <= 500)).toBe(true);

    const some = await collectRows(adapter, request, 600, signal);
    expect(some).toMatchObject({ limited: true });
    expect(some.rows).toHaveLength(600);
    // Exactly as many rows as the limit allows is a complete export.
    const exact = await collectRows(adapter, request, 1240, signal);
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
