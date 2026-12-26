import mysql from "mysql2/promise";
import pg from "pg";
import { Q } from "@jakub.knejzlik/ts-query";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  buildRowsRequest,
  buildRowUpdate,
  columnKind,
  filterOperators,
  isEditable,
  needsValue,
  parseCellValue,
  parseFilterValue,
  readBooleans,
  toSelectQuery,
  toUpdateMutation,
  valueText,
  type FilterOperator,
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
  query(sql: string, bindings?: unknown[]): Promise<ViewerRow[]>;
  /** Runs an UPDATE and returns how many rows it matched. */
  update(sql: string, bindings: unknown[]): Promise<number>;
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
    query: async (sql, bindings) => (await client.query(sql, bindings)).rows,
    update: async (sql, bindings) =>
      (await client.query(sql, bindings)).rowCount!,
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
    query: async (sql, bindings) =>
      (await connection.query(sql, bindings))[0] as ViewerRow[],
    update: async (sql, bindings) =>
      ((await connection.query(sql, bindings))[0] as { affectedRows: number })
        .affectedRows,
    close: () => connection.end(),
  };
}

/** A request and its answer travel as JSON between the viewer and a server. */
const overHttp = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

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

  const select = async (request: RowsRequest) => {
    const { sql, bindings } = toSelectQuery(overHttp(request)).toSQLWithBindings(
      db.flavor
    );
    return readBooleans(db.columns, overHttp(await db.query(sql, bindings)));
  };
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
  const write = (update: RowUpdate) => {
    const { sql, bindings } = toUpdateMutation(
      overHttp(update)
    ).toSQLWithBindings(db.flavor);
    return db.update(sql, bindings);
  };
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
      expect(await write(buildRowUpdate("samples", db.columns, row, set))).toBe(
        1
      );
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
      expect(await write(undo)).toBe(1);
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
      expect(await write({ ...mine, expected: {}, set: { [name]: theirs } })).toBe(1);
      expect(await write(mine)).toBe(0);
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
    expect(await write(buildRowUpdate("samples", db.columns, row!, set))).toBe(1);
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
});
