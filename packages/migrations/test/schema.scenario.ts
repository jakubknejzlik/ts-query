import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { Cond, Fn, L, Q, T } from "@jakub.knejzlik/ts-query";
import { migrations as example } from "./example/index.js";
import { baseline, migrate, migration, schemaJson, verify, type Migration, type Statement } from "../src/index.js";
import { sqlite } from "../src/targets/sqlite.js";

/** One migration for each list of statements. */
const history = (...migrations: Statement[][]): Migration[] =>
  migrations.map((statements, i) => migration(`2026010${i + 1}000000_step`, statements));
const schema = (...migrations: Statement[][]) => JSON.parse(schemaJson(history(...migrations)));
const table = (...migrations: Statement[][]) => schema(...migrations).tables[0];

const customers = Q.createTable("customers")
  .column("id", T.int32(), { primaryKey: true })
  .column("email", T.string({ length: 191 }), { nullable: false });
const orders = Q.createTable("orders")
  .column("id", T.int32(), { primaryKey: true })
  .column("customer_id", T.int32())
  .foreignKey(["customer_id"], { name: "orders_customer", table: "customers", columns: ["id"], onDelete: "CASCADE" });
const byEmail = Q.createIndex("by_email").on("customers").column("email");
const raw = "ALTER TABLE customers ADD COLUMN legacy TEXT";

// The example of https://github.com/jakubknejzlik/ts-query/issues/87
const shared = [
  migration("20260101090000_states", [Q.createTable("states").column("id", T.int32(), { primaryKey: true })]),
  migration("20260101090100_seed", [Q.insert("states").values([{ id: 1 }])]),
  migration("20260101090200_orders", [Q.createTable("orders").column("id", T.int64(), { primaryKey: true })]),
];
const local = [
  migration("20260101090300_status", [
    Q.alterTable("orders").addColumn("status_id", T.int32(), {
      nullable: true,
      references: { name: "fk_state", table: "states", column: "id" },
    }),
  ]),
  migration("20260101090400_lookup", [Q.createIndex("by_state").on("orders").column("status_id").column("id", "DESC")]),
  migration("20260101090500_rename", [Q.alterTable("orders").renameColumn("status_id", "state_id")]),
];

describe("schemaJson", () => {
  it("writes the same file for any order of the list", () => {
    const expected = `{
  "format": 1,
  "notApplied": [],
  "tables": [
    {
      "name": "orders",
      "columns": [
        {"name": "id", "type": "int64", "nullable": false},
        {"name": "state_id", "type": "int32", "nullable": true}
      ],
      "primaryKey": ["id"],
      "unique": [],
      "foreignKeys": [
        {"name": "fk_state", "columns": ["state_id"], "references": {"table": "states", "columns": ["id"]}}
      ],
      "checks": [],
      "indexes": [
        {"name": "by_state", "columns": [{"name": "state_id", "direction": "ASC"}, {"name": "id", "direction": "DESC"}], "unique": false}
      ]
    },
    {
      "name": "states",
      "columns": [
        {"name": "id", "type": "int32", "nullable": false}
      ],
      "primaryKey": ["id"],
      "unique": [],
      "foreignKeys": [],
      "checks": [],
      "indexes": []
    }
  ]
}
`;
    expect(schemaJson([...shared, ...local], { allowRaw: false })).toBe(expected);
    expect(schemaJson([...local, ...shared].reverse())).toBe(expected);
  });

  it("describes types, defaults, keys and conditions", () => {
    const definition = Q.createTable("t")
      .column("id", T.int32(), { primaryKey: true, autoIncrement: true })
      .column("price", T.decimal(10, 2), { nullable: false, default: L.number(0) })
      .column("note", T.string(), { default: L.null(), collation: "caseInsensitive" })
      .column("state", T.string({ length: 20 }))
      .unique(["price", "state"]);
    const partial = Q.createIndex("active").on("t").column("price").unique().where(Cond.equal("state", "state"));
    const result = table([definition], [partial], [Q.alterTable("t").renameColumn("state", "status")]);
    expect(result).toEqual({
      name: "t",
      columns: [
        { name: "id", type: "int32", nullable: false, autoIncrement: true },
        { name: "price", type: "decimal(10,2)", nullable: false, default: 0 },
        { name: "note", type: "string", nullable: true, default: null, collation: "caseInsensitive" },
        { name: "status", type: "string(20)", nullable: true },
      ],
      primaryKey: ["id"],
      unique: [["price", "status"]],
      foreignKeys: [],
      checks: [],
      // The value stays, although it is called the same as the renamed column.
      indexes: [
        { name: "active", columns: [{ name: "price", direction: "ASC" }], unique: true, where: `"status" = 'state'` },
      ],
    });
  });

  it("follows every change of a table", () => {
    const renamed = schema([customers], [orders], [Q.alterTable("customers").renameColumn("id", "customer")]);
    expect(renamed.tables[0].primaryKey).toEqual(["customer"]);
    expect(renamed.tables[1].foreignKeys[0].references).toEqual({
      table: "customers",
      columns: ["customer"],
      onDelete: "CASCADE",
    });

    const changed = table(
      [customers],
      [Q.alterTable("customers").alterColumn("email", T.string(), { nullable: true })]
    );
    expect(changed.columns[1]).toEqual({ name: "email", type: "string", nullable: true });
    expect(table([customers], [byEmail], [Q.dropIndex("by_email")]).indexes).toEqual([]);
    expect(table([customers], [Q.alterTable("customers").dropColumn("email")]).columns).toHaveLength(1);

    const drop = Q.alterTable("orders").dropForeignKey("orders_customer");
    const add = Q.alterTable("orders").addForeignKey(["customer_id"], { table: "customers", columns: ["id"] });
    expect(schema([customers], [orders], [drop]).tables[1].foreignKeys).toEqual([]);
    expect(schema([customers], [orders], [drop], [add]).tables[1].foreignKeys).toHaveLength(1);
    expect(schema([customers], [orders], [Q.dropTable("orders")]).tables).toHaveLength(1);
    expect(
      schema([customers], [Q.createTable("customers").ifNotExists().column("id", T.int32())]).tables[0].columns
    ).toHaveLength(2);
    expect(schema([customers], [Q.dropTable("other").ifExists()]).notApplied).toEqual([]);
  });

  it("follows checks, generated columns and WITHOUT ROWID", () => {
    const items = Q.createTable("items")
      .column("id", T.int32())
      .column("price", T.int32(), { check: { condition: Cond.greaterThan("price", 0) } })
      .column("label", T.string(), {
        generated: { as: Fn.concat("price", Q.S('it\'s "price"')), storage: "stored" },
      })
      .check(Cond.in("price", [1, 2]), { name: "known" })
      .primaryKey(["id"])
      .withoutRowid();
    const alter = Q.alterTable("items");
    const rename = alter.renameColumn("price", "cost");
    expect(schema([items], [rename]).notApplied).toEqual([]);
    expect(table([items], [rename])).toMatchObject({
      withoutRowid: true,
      columns: [
        { name: "id" },
        { name: "cost" },
        { name: "label", generated: { storage: "stored", expression: expect.stringMatching(/"cost".*'it''s "price"'/) } },
      ],
      checks: [{ condition: '"cost" > 0' }, { name: "known", condition: '"cost" IN (1, 2)' }],
    });

    const added = alter.addColumn("n", T.int32(), { check: { name: "n_ck", condition: Cond.lessThan("n", 9) } });
    const checks = (...changes: Statement[][]) => table([items], ...changes).checks.map((c: any) => c.name);
    expect(checks([added], [alter.addCheck(Cond.isNotNull("n"), { name: "set" })])).toEqual([undefined, "known", "n_ck", "set"]);
    expect(checks([alter.dropCheck("known")])).toEqual([undefined]);
    // The unnamed check may be the one that the database called like this.
    expect(schema([items], [alter.dropCheck("items_price_check")]).notApplied).toHaveLength(1);
    expect(() => schema([customers], [Q.alterTable("customers").dropCheck("nothing")])).toThrow("is not known");
    expect(() => schema([items], [alter.addCheck(Cond.lessThan("nothing", 1))])).toThrow("items.nothing is not known");
    expect(() => schema([items], [alter.dropColumn("price")])).toThrow(
      'still used by check "price" > 0, check known, the generated column label'
    );
    expect(() => schemaJson(history([items], [rename], [added]), { allowRaw: false })).not.toThrow();
  });

  it("agrees with a real database", async () => {
    const list = [...example, ...shared.slice(0, 2)];
    const database = new DatabaseSync(":memory:");
    await migrate(sqlite(database), list);
    for (const { name, columns, primaryKey } of JSON.parse(schemaJson(list)).tables) {
      const real = database.prepare(`SELECT name, "notnull", pk FROM pragma_table_info('${name}') ORDER BY cid`).all();
      expect(real.map((c) => [c.name, !c.notnull])).toEqual(columns.map((c: any) => [c.name, c.nullable]));
      expect(real.filter((c) => c.pk).map((c) => c.name)).toEqual(primaryKey);
    }
  });

  it("lists what it cannot compute, in the order in which it runs", () => {
    const { notApplied, tables } = schema(
      [customers],
      [raw, Q.update("customers").set({ email: "" }).where(Cond.equal("id", 1))],
      [Q.alterTable("customers").dropColumn("legacy")],
      [Q.createTableAs("copy", Q.select().from("customers"))]
    );
    expect(notApplied).toEqual([
      { migration: "20260102000000_step", statement: 1, sql: raw },
      {
        migration: "20260103000000_step",
        statement: 1,
        reason: "column customers.legacy is not known",
        operation: {
          type: "alter_table",
          tableName: "customers",
          ifExists: false,
          action: { kind: "dropColumn", name: "legacy" },
        },
      },
      expect.objectContaining({ migration: "20260104000000_step", reason: expect.stringContaining("SELECT") }),
    ]);
    expect(tables.map((t: any) => t.name)).toEqual(["customers"]);
  });

  it("does not lose a definition from a newer ts-query", () => {
    const newer = (definition: object, change: object) => ({
      toSQL: () => "",
      toJSON: () => ({ ...JSON.parse(JSON.stringify(definition)), ...change }),
    });
    const { notApplied, tables } = schema(
      [newer(customers, { comment: "c" })],
      [newer(Q.dropTable("customers"), { type: "rename_table" })]
    );
    expect(notApplied.map((n: any) => n.reason)).toEqual([
      "comment of table customers is not shown in tables",
      "this version of ts-query-migrations does not know the operation",
    ]);
    expect(tables).toHaveLength(1);
  });

  describe("an operation that does not fit", () => {
    const start = [[customers], [byEmail], [orders]];
    const alter = Q.alterTable("customers");
    const cases: [string, Statement, RegExp, (tables: any, notApplied: any) => void][] = [
      ["unknown table", Q.dropTable("nobody"), /table nobody is not known/, (_, n) => expect(n).toHaveLength(2)],
      [
        "unknown column",
        alter.dropColumn("nothing"),
        /column customers.nothing is not known/,
        (_, n) => expect(n).toHaveLength(2),
      ],
      ["unknown index", Q.dropIndex("nothing"), /index nothing is not known/, (_, n) => expect(n).toHaveLength(2)],
      [
        "existing table",
        Q.createTable("customers").column("uuid", T.string()),
        /table customers already exists/,
        ([t]) => expect([t.columns.map((c: any) => c.name), t.indexes]).toEqual([["uuid"], []]),
      ],
      [
        "existing column",
        alter.addColumn("email", T.int32()),
        /column customers.email already exists/,
        ([t]) => expect(t.columns[1]).toEqual({ name: "email", type: "int32", nullable: true }),
      ],
      [
        "existing index",
        byEmail.unique(),
        /index by_email on customers already exists/,
        ([t]) => expect(t.indexes).toEqual([expect.objectContaining({ unique: true })]),
      ],
      [
        "used column",
        alter.dropColumn("email"),
        /column customers.email is still used by index by_email/,
        ([t]) => expect([t.columns.length, t.indexes]).toEqual([1, []]),
      ],
      [
        "referenced table",
        Q.dropTable("customers"),
        /table customers was dropped, but a foreign key of orders refers to it/,
        ([t]) => expect([t.name, t.foreignKeys.length]).toEqual(["orders", 1]),
      ],
    ];

    it.each(cases)("%s", (_, statement, error, check) => {
      expect(() => schema(...start, [statement])).toThrow(error);
      expect(() => schema(...start, [statement])).toThrow(/^Migration 20260104000000_step /);
      // The database accepted it, so the raw SQL before it must have made it possible.
      const { tables, notApplied } = schema(...start, [raw], [statement]);
      check(tables, notApplied);
    });

    it("lets a migration create a referenced table again", () => {
      expect(schema([customers], [orders], [Q.dropTable("customers"), customers]).tables).toHaveLength(2);
    });

    it("does not refuse a name that the database may have generated", () => {
      const unique = customers.unique(["email"]);
      expect(schema([unique], [Q.dropIndex("email").on("customers")]).notApplied).toHaveLength(1);
      const unnamed = Q.createTable("orders")
        .column("id", T.int32())
        .foreignKey(["id"], { table: "customers", columns: ["id"] });
      const drop = Q.alterTable("orders").dropForeignKey("orders_ibfk_1");
      expect(schema([customers], [unnamed], [drop]).notApplied).toHaveLength(1);
    });
  });
});

describe("allowIncomplete: false", () => {
  const strict = (statement: Statement) => schemaJson(history([customers], [statement]), { allowIncomplete: false });
  const select = Q.select().from("customers");
  const changed = (definition: object, change: object) => ({
    toSQL: () => "",
    toJSON: () => ({ ...JSON.parse(JSON.stringify(definition)), ...change }),
  });

  it.each<[string, Statement, string]>([
    ["a table from a SELECT", Q.createTableAs("copy", select), "the columns of a SELECT are known only to the database"],
    ["a view", Q.createViewAs("active", select), "the columns of a SELECT are known only to the database"],
    ["raw SQL", raw, "the effect of raw SQL is known only to the database"],
    ["an unknown operation", changed(orders, { type: "rename_table" }), "does not know the operation"],
    ["an unknown part of a table", changed(orders, { comment: "x" }), "comment of table orders is not shown in tables"],
  ])("refuses %s", (_, statement, reason) => {
    expect(() => strict(statement)).toThrow(
      expect.objectContaining({
        code: "incomplete",
        key: "20260102000000_step",
        message: expect.stringMatching(new RegExp(`: statement 1: .*${reason}`)),
      })
    );
    expect(schema([customers], [statement]).notApplied).toHaveLength(1);
  });

  it("writes the same file as without it when nothing is missing", () => {
    const list = [...shared, ...local];
    expect(schemaJson(list, { allowIncomplete: false })).toBe(schemaJson(list));
  });

  it("is separate from allowRaw, which also covers changes of rows", () => {
    const update = Q.update("customers").set({ email: Q.raw("lower(email)") }).where(Cond.equal("id", 1));
    expect(() => strict(update)).not.toThrow();
    const both = { allowRaw: false, allowIncomplete: false };
    expect(() => schemaJson(history([customers], [update]), both)).toThrow(expect.objectContaining({ code: "raw" }));
  });

  it("accepts a copy of a table written without CREATE TABLE AS", async () => {
    const copy = Q.createTable("copy").column("id", T.int32(), { primaryKey: true });
    const list = history([customers], [copy, Q.insert("copy").select(Q.select().addField("id").from("customers"), ["id"])]);
    expect(JSON.parse(schemaJson(list, { allowIncomplete: false })).tables).toHaveLength(2);
    expect(await migrate(sqlite(new DatabaseSync(":memory:")), list)).toHaveLength(2);
  });
});

describe("allowRaw: false", () => {
  const nested = Q.update("customers")
    .set({ email: Q.raw("lower(email)") })
    .where(Cond.equal("id", 1));
  const refused = { code: "raw", key: "20260102000000_step" };

  it.each([
    ["a string", raw],
    ["Q.raw", nested],
  ])("refuses %s everywhere", async (_, statement) => {
    const list = history([customers], [statement]);
    expect(() => schemaJson(list, { allowRaw: false })).toThrow(expect.objectContaining(refused));

    const database = new DatabaseSync(":memory:");
    const objects = () => database.prepare("SELECT name FROM sqlite_master").all();
    await expect(migrate(sqlite(database), list, { allowRaw: false })).rejects.toMatchObject(refused);
    await expect(baseline(sqlite(database), list, { allowRaw: false })).rejects.toMatchObject(refused);
    expect(objects()).toEqual([]);
    const create = () => sqlite(new DatabaseSync(":memory:"));
    await expect(verify({ create, base: [], migrations: list, allowRaw: false })).rejects.toMatchObject(refused);
    // An applied migration does not get an exception.
    await migrate(sqlite(database), list);
    await expect(migrate(sqlite(database), list, { allowRaw: false })).rejects.toMatchObject(refused);
  });

  it("accepts everything else", async () => {
    const list = history(
      [customers, byEmail, orders],
      [Q.insert("customers").values([{ id: 1, email: "A'; --" }])],
      [
        Q.update("customers")
          .set({ email: Fn.concat("email", "email") })
          .where(Cond.equal("id", 1)),
      ],
      [Q.delete("orders").where(Cond.in("customer_id", Q.select().addField("id").from("customers")))],
      [Q.alterTable("customers").addColumn("note", T.string()), Q.dropIndex("by_email"), Q.dropTable("orders")]
    );
    expect(await migrate(sqlite(new DatabaseSync(":memory:")), list, { allowRaw: false })).toHaveLength(5);
    expect(() => schemaJson(list, { allowRaw: false })).not.toThrow();
  });
});
