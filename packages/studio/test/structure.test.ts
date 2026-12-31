import { Cond, L, Q, T } from "@jakub.knejzlik/ts-query";
import type { Database } from "@sqlite.org/sqlite-wasm";
import { beforeEach, describe, expect, it } from "vitest";
import {
  addColumn,
  addForeignKey,
  checkStructure,
  createIndex,
  createSource,
  createTable,
  dropColumn,
  dropForeignKey,
  dropIndex,
  dropTable,
  emptyTable,
  newType,
  renameColumn,
  structureOptions,
  truncateTable,
  toCode,
  type ColumnDraft,
  type ReferenceDraft,
  type Source,
  type StructureQuery,
} from "../src/core/index.js";
import { indexColumns } from "../src/core/source.js";
import { openDemoDatabase } from "../stories/demo/database.js";
import { sqliteAdapter } from "../stories/demo/sqlite-adapter.js";

const { signal } = new AbortController();

const column = (patch: Partial<ColumnDraft> = {}): ColumnDraft => ({
  name: "extra",
  type: newType(),
  nullable: true,
  default: "",
  references: null,
  ...patch,
});
const reference = (patch: Partial<ReferenceDraft> = {}): ReferenceDraft => ({
  table: "customers",
  columns: [{ own: "customer_id", other: "id" }],
  onDelete: "NO ACTION",
  onUpdate: "NO ACTION",
  ...patch,
});
const typed = (
  name: string,
  kind: Parameters<typeof newType>[0],
  patch: { nullable?: boolean; primaryKey?: boolean } = {}
) => ({
  name,
  type: newType(kind),
  nullable: true,
  primaryKey: false,
  ...patch,
});

const STATEMENTS: Record<string, () => StructureQuery> = {
  "a table": () =>
    createTable({
      name: "refunds",
      columns: [
        typed("id", "int64", { primaryKey: true }),
        typed("amount", "decimal", { nullable: false }),
        typed("customer_id", "int64"),
      ],
      foreignKeys: [reference({ onDelete: "SET NULL" })],
    }),
  "a table with a key of two columns": () =>
    createTable({
      name: "app.pairs",
      columns: [
        typed("a", "int32", { primaryKey: true }),
        typed("b", "uuid", { primaryKey: true }),
      ],
      foreignKeys: [],
    }),
  "a column": () =>
    addColumn(
      "orders",
      column({
        type: { ...newType(), length: "20" },
        nullable: false,
        default: `it's "new"`,
      })
    ),
  "a column with a number": () =>
    addColumn("orders", column({ type: newType("float64"), default: "1.5" })),
  "a column with a boolean": () =>
    addColumn("orders", column({ type: newType("boolean"), default: "true" })),
  "a column with a foreign key": () =>
    addColumn(
      "orders",
      column({
        type: newType("int64"),
        references: reference({ onDelete: "CASCADE" }),
      })
    ),
  "a changed column": () =>
    Q.alterTable("orders").alterColumn("note", T.string({ length: 200 }), {
      nullable: false,
      collation: "caseInsensitive",
      default: L.string("none"),
    }),
  "automatic IDs with a longer type": () =>
    Q.alterTable("orders").alterColumn("id", T.int64(), {
      nullable: false,
      autoIncrement: true,
    }),
  "a renamed column": () => renameColumn("orders", "note", "remark"),
  "a dropped column": () => dropColumn("orders", "note"),
  "an index": () =>
    createIndex(
      "orders",
      {
        name: "orders_idx",
        columns: [
          { name: "status", direction: "ASC" },
          { name: "created_at", direction: "DESC" },
        ],
        unique: true,
        where: { column: "status", operator: "notEquals", value: `a"b` },
      },
      [{ name: "status", type: "text" }]
    ),
  "an index of rows with a value": () =>
    createIndex(
      "orders",
      {
        name: "orders_idx",
        columns: [{ name: "status", direction: "ASC" }],
        unique: false,
        where: { column: "note", operator: "isNotNull" },
      },
      []
    ),
  "a dropped index": () => dropIndex("orders", "orders_idx"),
  "a foreign key": () =>
    addForeignKey("orders", {
      name: "orders_customer_fk",
      ...reference({ onUpdate: "RESTRICT" }),
    }),
  "a dropped foreign key": () => dropForeignKey("orders", "orders_customer_fk"),
  "a dropped table": () => dropTable("orders"),
  "an emptied table": () => emptyTable("orders"),
  "a table emptied at once": () => truncateTable("orders"),
};

describe("toCode", () => {
  it.each(Object.keys(STATEMENTS))("writes what builds %s", (name) => {
    const query = STATEMENTS[name]!();
    const code = toCode(query);
    const built = new Function("Q", "T", "L", "Cond", `return ${code}`)(
      Q,
      T,
      L,
      Cond
    ) as StructureQuery;
    expect(built.toJSON()).toEqual(query.toJSON());
  });

  it("is short to read", () => {
    expect(toCode(STATEMENTS["a table"]!())).toBe(`Q.createTable("refunds")
  .column("id", T.int64(), { primaryKey: true })
  .column("amount", T.decimal(10, 2), { nullable: false })
  .column("customer_id", T.int64())
  .foreignKey(["customer_id"], { table: "customers", columns: ["id"], onDelete: "SET NULL" })`);
  });
});

describe("checkStructure", () => {
  const add = (patch: Partial<ColumnDraft>) => () =>
    addColumn("orders", column(patch));

  it("explains what the database cannot do", () => {
    expect(checkStructure(add({ nullable: false }), "sqlite").error).toBe(
      "A column that cannot be NULL needs a default here"
    );
    expect(checkStructure(add({ nullable: false }), "postgres").query).toBeTruthy();
    expect(checkStructure(add({ default: "x" }), "mysql").error).toMatch(
      /^Set the longest text first/
    );
    expect(
      checkStructure(
        () => addForeignKey("orders", { name: "", ...reference() }),
        "sqlite"
      ).error
    ).toContain("SQLite can add a foreign key only with a new column");
  });

  it("leaves the decision to the API when the dialect is unknown", () => {
    expect(checkStructure(add({ nullable: false }), undefined).query).toBeTruthy();
  });

  it("refuses values that do not fit", () => {
    const error = (patch: Partial<ColumnDraft>) =>
      checkStructure(add(patch), undefined).error;
    expect(error({ type: newType("int32"), default: "x" })).toBe(
      "Default: Enter a number"
    );
    expect(error({ type: newType("date"), default: "2026-02-30" })).toBe(
      "Default: Use YYYY-MM-DD"
    );
    expect(
      error({ type: { ...newType("decimal"), precision: "many" } })
    ).toBe("Digits: enter a number");
    expect(error({ references: reference({ table: "" }) })).toContain("Pick");
    // A long number stays as it was typed.
    const { query } = checkStructure(
      add({ type: newType("int64"), default: "9007199254740993" }),
      "postgres"
    );
    expect(query!.toSQL(Q.flavors.postgres)).toContain("9007199254740993");
  });
});

it("offers what the database can do", () => {
  expect(structureOptions("sqlite")).toMatchObject({
    addForeignKey: false,
    dropForeignKey: false,
    columnReferences: true,
    partialIndex: true,
  });
  expect(structureOptions("sqlite").types).not.toContain("json");
  expect(structureOptions("mysql").partialIndex).toBe(false);
  for (const dialect of ["mysql", "postgres", "duckdb"] as const)
    expect(structureOptions(dialect).truncate).toBe(true);
  // Nobody knows what the database can do without a dialect.
  for (const dialect of ["sqlite", undefined] as const)
    expect(structureOptions(dialect).truncate).toBe(false);
  expect(structureOptions(undefined).types).toHaveLength(Object.keys(T).length);
});

it.each([
  ['CREATE INDEX i ON t USING btree (status, created_at DESC) WHERE (a > 1)', "status, created_at DESC"],
  ['CREATE INDEX "odd (name)" ON "t" ("a b", lower("c"))', "a b, lower(c)"],
  ["CREATE UNIQUE INDEX `i` ON `t` (`body`(10), (lower(`email`))) INVISIBLE", "body(10), (lower(email))"],
  ["", undefined],
])("reads the columns of %s", (definition, columns) => {
  expect(indexColumns(definition)).toBe(columns);
});

describe("against SQLite", () => {
  let db: Database;
  let source: Source;
  beforeEach(async () => {
    db = await openDemoDatabase();
    // Without the listing of the demo, ts-query does all the work.
    source = createSource({ ...sqliteAdapter(db), listTables: undefined });
  });
  const run = async (build: () => StructureQuery) => {
    const { query, error } = checkStructure(build, "sqlite");
    if (!query) throw new Error(error);
    await source.changeStructure(query);
  };
  const names = async (table: string) =>
    (await source.describeTable(table, { signal })).map(({ name }) => name);

  it("lists tables, columns, indexes and foreign keys", async () => {
    expect((await source.listTables({ signal })).map((t) => t.name)).toEqual([
      "audit_log",
      "customers",
      "order_items",
      "orders",
      "products",
      "returns",
    ]);
    const orders = await source.describeTable("orders", { signal });
    expect(orders[0]).toMatchObject({ name: "id", primaryKey: true });
    expect(orders[2]).toEqual({
      name: "status",
      type: "text",
      nullable: false,
      primaryKey: false,
      default: "'new'",
      autoIncrement: false,
    });
    expect(orders[0]!.autoIncrement).toBe(true);
    expect(await source.listIndexes("orders", { signal })).toEqual([
      {
        name: "orders_created_at_idx",
        unique: false,
        primaryKey: false,
        columns: "created_at DESC, id",
      },
      {
        name: "orders_customer_id_idx",
        unique: false,
        primaryKey: false,
        columns: "customer_id",
      },
      {
        name: "orders_unpaid_idx",
        unique: false,
        primaryKey: false,
        columns: "customer_id",
        where: "is_paid = 0",
      },
    ]);
    const keys = await source.listForeignKeys("order_items", { signal });
    expect(keys).toHaveLength(2);
    expect(keys).toContainEqual({
      columns: ["order_id"],
      schema: "main",
      table: "orders",
      referencedColumns: ["id"],
      onDelete: "CASCADE",
      onUpdate: "NO ACTION",
    });
  });

  it("puts the columns of one foreign key together", async () => {
    db.exec(`CREATE TABLE lines (o INTEGER, p INTEGER, up INTEGER REFERENCES lines (rowid),
      FOREIGN KEY (o, p) REFERENCES order_items (order_id, product_id))`);
    const keys = await source.listForeignKeys("lines", { signal });
    expect(keys.map(({ columns }) => columns)).toContainEqual(["o", "p"]);
    expect(keys).toHaveLength(2);
  });

  it("changes columns, indexes and tables", async () => {
    await run(() =>
      addColumn("orders", column({ nullable: false, default: "it's" }))
    );
    expect(db.selectValue("SELECT extra FROM orders LIMIT 1")).toBe("it's");
    await run(() => renameColumn("orders", "extra", "more"));
    await run(() =>
      createIndex(
        "orders",
        {
          name: "orders_more_idx",
          columns: [{ name: "more", direction: "DESC" }],
          unique: false,
          where: { column: "total", operator: "gte", value: "10.5" },
        },
        [{ name: "total", type: "decimal(10,2)" }]
      )
    );
    expect(await source.listIndexes("orders", { signal })).toContainEqual({
      name: "orders_more_idx",
      unique: false,
      primaryKey: false,
      columns: "more DESC",
      where: "`total` >= 10.5",
    });
    await run(() => dropIndex("orders", "orders_more_idx"));
    await run(() => dropColumn("orders", "more"));
    expect(await names("orders")).not.toContain("more");

    await run(() =>
      createTable({
        name: "refunds",
        columns: [
          typed("id", "int64", { primaryKey: true }),
          typed("customer_id", "int64"),
        ],
        foreignKeys: [reference()],
      })
    );
    await run(() =>
      addColumn(
        "refunds",
        column({
          name: "order_id",
          type: newType("int64"),
          references: reference({
            table: "orders",
            columns: [{ own: "-", other: "id" }],
          }),
        })
      )
    );
    expect(await source.listForeignKeys("refunds", { signal })).toMatchObject(
      expect.arrayContaining([
        expect.objectContaining({ columns: ["order_id"], table: "orders" }),
        expect.objectContaining({ columns: ["customer_id"] }),
      ])
    );
    db.exec("INSERT INTO refunds (id, customer_id) VALUES (1, 1), (2, 1)");
    await run(() => emptyTable("refunds"));
    expect(db.selectValue("SELECT COUNT(*) FROM refunds")).toBe(0);
    expect(await names("refunds")).toEqual(["id", "customer_id", "order_id"]);
    await run(() => dropTable("refunds"));
    expect(await names("refunds")).toEqual([]);
  });
});
