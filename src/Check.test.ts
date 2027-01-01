import {
  AlterTable,
  Cond,
  CreateTable,
  Fn,
  L,
  Q,
  T,
  UnsupportedOperationError,
  summarize,
} from "./index";

const { mysql, postgres, sqlite, duckdb, awsTimestream } = Q.flavors;
const invalid = (run: () => unknown) =>
  expect(run).toThrow(expect.objectContaining({ code: "invalid_node" }));
const unsupported = (run: () => unknown, operation: string) => {
  expect(run).toThrow(UnsupportedOperationError);
  expect(run).toThrow(expect.objectContaining({ operation }));
};
const positive = Cond.greaterThan("price", 0);
const orders = Q.createTable("orders")
  .column("price", T.int32(), { check: { condition: positive } })
  .column("status", T.string({ length: 20 }))
  .check(Cond.in("status", ["new", "it's"]), { name: "status_ck" });
const alter = Q.alterTable("orders");

describe("checks in createTable", () => {
  it("renders them after the other constraints", () => {
    const table = orders.unique(["status"]);
    expect(table.toSQL(postgres)).toBe(
      `CREATE TABLE "orders" ("price" INTEGER, "status" VARCHAR(20), UNIQUE ("status"), CHECK ("price" > 0), CONSTRAINT "status_ck" CHECK ("status" IN ('new', 'it''s')))`
    );
    for (const flavor of [mysql, sqlite])
      expect(table.toSQL(flavor)).toContain(
        "CHECK (`price` > 0), CONSTRAINT `status_ck` CHECK (`status` IN ('new', 'it''s'))"
      );
    expect(table.toSQLWithBindings(postgres)).toEqual({
      sql: table.toSQL(postgres),
      bindings: [],
    });
  });
  it("supports the conditions of partial indexes", () => {
    const table = Q.createTable("t")
      .column("a", T.int32())
      .column("b", T.int32())
      .check(
        Cond.or([
          Cond.and([Cond.isNull("a"), Cond.isNotNull("b")]),
          Cond.not(Cond.between("a", [1, 5])),
          Cond.columnLessThanOrEqual("a", "b"),
          Cond.notIn("b", [1, 2]),
        ])!
      );
    expect(table.toSQL(postgres)).toContain(
      `CHECK ((("a" IS NULL AND "b" IS NOT NULL) OR NOT ("a" BETWEEN 1 AND 5) OR "a" <= "b" OR "b" NOT IN (1, 2)))`
    );
  });
  it("rejects anything but plain columns and literals", () => {
    const table = Q.createTable("t").column("a", T.int32());
    for (const condition of [
      Cond.equal(Fn.year("a"), 2020),
      Cond.equal("a", Q.raw("1")),
      Cond.equal("a", null!),
      Cond.like("a", "x%"),
      Cond.greaterThan("a", new Date(0)),
      Cond.in("a", Q.select().addField("id").from("u")),
      { type: "NullCondition", key: "a", isNull: true },
      "a > 0",
      null,
    ] as any[]) {
      invalid(() => table.check(condition));
      invalid(() => table.column("b", T.int32(), { check: { condition } }));
      invalid(() => alter.addCheck(condition));
    }
    invalid(() => table.check(Cond.isNull("a"), { name: "a b" }));
    invalid(() => table.check(Cond.isNull("a"), { other: 1 } as any));
    invalid(() => table.column("b", T.int32(), { check: null } as any));
    invalid(() => table.column("b", T.int32(), { check: positive } as any));
  });
  it("needs defined columns and unique names", () => {
    invalid(() => orders.check(Cond.isNull("missing")));
    invalid(() => orders.check(Cond.isNull("PRICE")));
    invalid(() => orders.check(positive, { name: "STATUS_ck" }));
    invalid(() =>
      orders.foreignKey(["price"], {
        name: "status_ck",
        table: "p",
        columns: ["id"],
      })
    );
  });
  it("keeps its own copy of a condition", () => {
    const condition = Cond.in("price", [1, 2]) as any;
    const table = Q.createTable("t")
      .column("price", T.int32())
      .check(condition);
    const sql = table.toSQL(postgres);
    condition.values.push(3);
    (table.getChecks()[0].condition as any).values.push(3);
    expect(table.toSQL(postgres)).toBe(sql);
    expect(table.clone().toSQL(postgres)).toBe(sql);
  });
  it("does not change nodes without checks", () => {
    const table = Q.createTable("t").column("a", T.int32());
    expect(table.getChecks()).toEqual([]);
    expect(table.serialize()).toBe(
      '{"type":"create_table","tableName":"t","columns":[{"name":"a","dataType":{"kind":"int32"},"options":{}}],"ifNotExists":false}'
    );
  });
  it("refuses what a database would discard or read differently", () => {
    unsupported(() => orders.toSQL(duckdb), "check.name");
    unsupported(() => orders.toSQL(awsTimestream), "create_table");
    const backslash = Q.createTable("t")
      .column("a", T.string())
      .check(Cond.notEqual("a", "\\"));
    unsupported(() => backslash.toSQL(mysql), "check.string.backslash");
    expect(backslash.toSQL(postgres)).toContain(`"a" != E'\\\\'`);
  });
});

describe("checks in alterTable", () => {
  const added = alter.addCheck(positive, { name: "price_ck" });
  const dropped = alter.dropCheck("price_ck");
  const column = alter.addColumn("discount", T.int32(), {
    default: L.number(0),
    references: { table: "discounts", column: "id" },
    check: { name: "discount_ck", condition: Cond.lessThan("discount", 9) },
  });
  it("adds and drops a check", () => {
    expect(added.toSQL(postgres)).toBe(
      `ALTER TABLE "orders" ADD CONSTRAINT "price_ck" CHECK ("price" > 0)`
    );
    expect(added.toSQL(mysql)).toBe(
      "ALTER TABLE `orders` ADD CONSTRAINT `price_ck` CHECK (`price` > 0)"
    );
    expect(alter.addCheck(positive).toSQL(mysql)).toBe(
      "ALTER TABLE `orders` ADD CHECK (`price` > 0)"
    );
    expect(dropped.toSQL(postgres)).toBe(
      `ALTER TABLE "orders" DROP CONSTRAINT "price_ck"`
    );
    expect(dropped.toSQL(mysql)).toBe(
      "ALTER TABLE `orders` DROP CHECK `price_ck`"
    );
    for (const flavor of [sqlite, duckdb, awsTimestream]) {
      unsupported(() => added.toSQL(flavor), "addCheck");
      unsupported(() => dropped.toSQL(flavor), "dropCheck");
    }
    expect(() => added.toSQL(sqlite)).toThrow(/Rebuild the table/);
  });
  it("adds a column with a check", () => {
    expect(column.toSQL(postgres)).toBe(
      `ALTER TABLE "orders" ADD COLUMN "discount" INTEGER DEFAULT 0 REFERENCES "discounts" ("id") CONSTRAINT "discount_ck" CHECK ("discount" < 9)`
    );
    expect(column.toSQL(mysql)).toBe(
      "ALTER TABLE `orders` ADD COLUMN `discount` INT DEFAULT 0, ADD FOREIGN KEY (`discount`) REFERENCES `discounts` (`id`), ADD CONSTRAINT `discount_ck` CHECK (`discount` < 9)"
    );
    const plain = alter.addColumn("n", T.int32(), {
      check: { condition: Cond.isNotNull("n") },
    });
    expect(plain.toSQL(sqlite)).toBe(
      "ALTER TABLE `orders` ADD COLUMN `n` INTEGER CHECK (`n` IS NOT NULL)"
    );
    unsupported(() => plain.toSQL(duckdb), "addColumn.check");
    invalid(() =>
      alter.alterColumn("n", T.int32(), {
        nullable: true,
        check: { condition: Cond.isNotNull("n") },
      } as any)
    );
  });
  it("returns conditions and keeps its own copy", () => {
    const action: any = added.getAction();
    expect(action.check.condition.toSQL(postgres)).toBe(`"price" > 0`);
    action.check.condition.key = "other";
    expect(added.ifExists().toSQL(postgres)).toContain(`("price" > 0)`);
    expect(added.clone().toJSON()).toEqual(added.toJSON());
  });

  const nodes = [orders, added, dropped, column, Q.showChecks("app.orders")];
  it.each(nodes.map((node) => [node.toJSON().type, node] as const))(
    "round-trips %s in every serialization",
    async (type, node) => {
      const options = { allowedNodes: [type], allowRaw: false, functions: [] };
      for (const payload of [
        node.serialize(),
        node.serialize({ version: 1 }),
        node.serialize({ compress: true }),
      ])
        expect(Q.deserialize(payload, options).toJSON()).toEqual(node.toJSON());
    }
  );
  it("rejects malformed payloads", () => {
    const table: any = JSON.parse(orders.serialize());
    const condition = table.checks[0].condition;
    for (const checks of [
      null,
      {},
      [],
      [null],
      [{}],
      [{ condition, name: "a; b" }],
      [{ condition, name: null }],
      [{ condition, sql: "1" }],
      [{ condition: "price > 0" }],
      [{ condition: { ...condition, extra: 1 } }],
      [{ condition: { ...condition, operator: "> 0 OR" } }],
      [{ condition: { ...condition, key: "price) OR (1" } }],
      [{ condition: { ...condition, value: "1 OR 1" } }],
      [{ condition: { type: "ExistsCondition", subquery: {} } }],
    ])
      invalid(() => CreateTable.fromJSON({ ...table, checks }));
    const action = { kind: "addCheck", check: { condition } };
    const node = { type: "alter_table", tableName: "t", ifExists: false };
    expect(AlterTable.fromJSON({ ...node, action }).toSQL(postgres)).toContain(
      "ADD CHECK"
    );
    for (const bad of [
      { kind: "addCheck" },
      { ...action, name: "x" },
      { kind: "dropCheck" },
      { kind: "dropCheck", name: "a.b" },
      { kind: "dropColumn", name: "a", check: { condition } },
      { ...action, check: { condition: { type: "RawCondition" } } },
    ])
      invalid(() => AlterTable.fromJSON({ ...node, action: bad }));
  });
  it("reports the columns of a check", () => {
    const names = (node: any) => summarize(node).columns.map((c) => c.name);
    expect(names(orders)).toEqual(["price", "status"]);
    expect(names(alter.addCheck(Cond.columnLessThan("a", "b")))).toEqual([
      "a",
      "b",
    ]);
    expect(
      names(
        alter.addColumn("a", T.int32(), {
          check: { condition: Cond.columnLessThan("a", "b") },
        })
      )
    ).toEqual(["a", "b"]);
    expect(names(dropped)).toEqual([]);
  });
});
