import mysql from "mysql2/promise";
import pg from "pg";
import { Q } from "@jakub.knejzlik/ts-query";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  buildRowsRequest,
  buildRowUpdate,
  columnKind,
  createSource,
  filterOperators,
  isEditable,
  needsValue,
  parseCellValue,
  parseFilterValue,
  readBooleans,
  valueText,
  type FilterOperator,
  type QueryResult,
  type RowsRequest,
  type RowUpdate,
  type ViewerColumn,
  type ViewerRow,
  type ViewState,
} from "../../src/core/index.js";

interface Database {
  columns: ViewerColumn[];
  /** Creates the table again, with the rows below. */
  reset(): Promise<void>;
  run(sql: string, bindings: unknown[]): Promise<QueryResult>;
  flavor: (typeof Q.flavors)[keyof typeof Q.flavors];
  close(): Promise<void>;
}

const column = (
  name: string,
  type: string,
  rest: Partial<ViewerColumn> = {}
): ViewerColumn => ({ name, type, nullable: true, ...rest });

const key = { nullable: false, primaryKey: true };

// The first id does not fit a JavaScript number.
const ROWS = `
  (9007199254740993, 1, 'Ann', 'line one\nline two', 10, 1234.5600, 0.1, 0.1,
    true, '2026-02-28', '2026-02-28 10:20:30.123456', '{"a": 1, "b": [1, 2]}', 'new',
    '0b8f7f3e-52a5-4c0e-9d55-0a4c6f1f2a10'),
  (9007199254740993, 2, 'Bob', NULL, NULL, NULL, NULL, NULL,
    NULL, NULL, NULL, NULL, NULL, NULL),
  (9007199254740994, 1, 'O''Hara', '', -5, -0.0001, 1e10, 3.14,
    false, '1999-12-31', '1999-12-31 23:59:59', '[]', 'paid', NULL)`;

async function openPostgres(): Promise<Database> {
  const client = new pg.Client({
    connectionString:
      process.env.POSTGRES_URL ??
      "postgres://postgres:viewer@127.0.0.1:55432/postgres",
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
      column("status", "sample_status", { kind: "text" }),
      column("ref", "uuid"),
    ],
    async reset() {
      await client.query(`
        DROP TABLE IF EXISTS samples;
        DROP TYPE IF EXISTS sample_status;
        CREATE TYPE sample_status AS ENUM ('new', 'paid');
        CREATE TABLE samples (
          id bigint, line integer, name varchar(50) NOT NULL, body text,
          qty integer, price numeric(14,4), ratio double precision, ratio4 real,
          active boolean, day date, at timestamptz, meta jsonb,
          status sample_status, ref uuid, PRIMARY KEY (id, line)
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

async function openMySQL(): Promise<Database> {
  const connection = await mysql.createConnection({
    uri:
      process.env.MYSQL_URL ?? "mysql://root:viewer@127.0.0.1:53306/viewer",
    multipleStatements: true,
    supportBigNumbers: true,
    dateStrings: true,
  });
  return {
    flavor: Q.flavors.mysql,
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
      column("status", "enum('new','paid')"),
      column("ref", "char(36)"),
    ],
    async reset() {
      await connection.query(`
        DROP TABLE IF EXISTS samples;
        CREATE TABLE samples (
          id bigint, line int, name varchar(50) NOT NULL, body text,
          qty int, price decimal(14,4), ratio double, ratio4 float,
          active tinyint(1), day date, at datetime(6), meta json,
          status enum('new','paid'), ref char(36), PRIMARY KEY (id, line)
        );
        INSERT INTO samples VALUES ${ROWS.replace(/\n(?=line)/, "\\n")};`);
    },
    async run(sql, bindings) {
      const [result] = await connection.query(sql, bindings);
      return Array.isArray(result)
        ? { rows: result as ViewerRow[] }
        : { affectedRows: (result as { affectedRows: number }).affectedRows };
    },
    close: () => connection.end(),
  };
}

/** The statement and its answer travel as text between the viewer and an API. */
const overHttp = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** What an API does with a statement, after it has checked the user. */
async function api(db: Database, body: string): Promise<QueryResult> {
  const query = Q.deserialize(body, {
    allowedNodes: [
      "SelectQuery",
      "UpdateMutation",
      "show_tables",
      "describe_table",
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
  status: "paid",
  ref: "c2d6a1de-8a63-4a53-8d3e-6f1b8f0b7c21",
};

describe.each([
  ["PostgreSQL", openPostgres],
  ["MySQL", openMySQL],
])("%s", (_, open) => {
  let db: Database;
  beforeAll(async () => {
    db = await open();
  });
  beforeEach(() => db.reset());
  afterAll(() => db?.close());

  const { signal } = new AbortController();
  const source = createSource({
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

  it("runs every filter offered for every column", async () => {
    const typed = (item: ViewerColumn, operator: FilterOperator) => {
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

  it.each(["name", "body", "qty", "price", "active", "day", "at", "status", "ref"])(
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
      }[name]!;
      expect(await write({ ...mine, expected: {}, set: { [name]: theirs } })).toBe(true);
      expect(await write(mine)).toBe(false);
      expect((await rows())[0]![name]).not.toEqual(mine.set[name]);
    }
  );

  it("edits every column at once", async () => {
    const [row, ...others] = await rows();
    const set = Object.assign(
      {},
      ...db.columns
        .filter(isEditable)
        .map(({ name }) => edited(name, TYPED[name]!))
    ) as ViewerRow;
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

  it("lists tables and columns, or says that ts-query cannot", async () => {
    if (db.flavor === Q.flavors.mysql) {
      await expect(source.listTables({ signal })).rejects.toThrow("show_tables");
      return;
    }
    expect(await source.listTables({ signal })).toContainEqual({
      name: "samples",
      readOnly: false,
    });
    const columns = await source.describeTable("samples", { signal });
    expect(columns.map(({ name }) => name)).toEqual(
      db.columns.map(({ name }) => name)
    );
    expect(columns.map(columnKind).slice(0, 9)).toEqual(
      db.columns.map(columnKind).slice(0, 9)
    );
  });
});
