import {
  Q,
  T,
  L,
  AlterTable,
  CreateTable,
  DefaultFlavor,
  DeserializeError,
  ForeignKeyReference,
  ShowForeignKeys,
  UnsupportedOperationError,
  flavorCapabilities,
  summarize,
} from "./index";

const unsupported = (fn: () => unknown, operation: string) => {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(UnsupportedOperationError);
    expect((error as UnsupportedOperationError).operation).toBe(operation);
    return (error as Error).message;
  }
  throw new Error(`Expected unsupported operation: ${operation}`);
};
const invalid = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(DeserializeError);
    expect((error as DeserializeError).code).toBe("invalid_node");
    return;
  }
  throw new Error("Expected invalid node");
};
const hostileNames = [
  'a"; DROP TABLE x;--',
  "a`; DROP TABLE x;--",
  "a'b",
  "*",
  "a..b",
  "a@b",
  "a.b.c",
  "a b",
  "",
];
const { duckdb, postgres, sqlite, mysql, awsTimestream } = Q.flavors;
const orders = (name = "orders") =>
  Q.createTable(name)
    .column("tenant_id", T.int64())
    .column("user_id", T.int64())
    .column("code", T.int32(), { nullable: false });
const users: ForeignKeyReference = {
  table: "users",
  columns: ["tenant_id", "id"],
};
const user = { table: "users", columns: ["id"] };

describe("Foreign keys in CREATE TABLE", () => {
  it("renders composite keys with a name and actions", () => {
    const table = orders()
      .unique(["code"])
      .foreignKey(["tenant_id", "user_id"], {
        ...users,
        name: "orders_user_fk",
        onDelete: "CASCADE",
        onUpdate: "RESTRICT",
      });
    for (const [flavor, q, int64, int32] of [
      [postgres, '"', "BIGINT", "INTEGER"],
      [sqlite, "`", "INTEGER", "INTEGER"],
      [mysql, "`", "BIGINT", "INT"],
    ] as const)
      expect(table.toSQL(flavor)).toBe(
        `CREATE TABLE "orders" ("tenant_id" ${int64}, "user_id" ${int64}, "code" ${int32} NOT NULL, UNIQUE ("code"), CONSTRAINT "orders_user_fk" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users" ("tenant_id", "id") ON DELETE CASCADE ON UPDATE RESTRICT)`.replace(
          /"/g,
          q
        )
      );
    expect(
      orders().foreignKey(["tenant_id", "user_id"], users).toSQL(duckdb)
    ).toContain(
      ', FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users" ("tenant_id", "id"))'
    );
  });
  it("refuses what a database would ignore or cannot do", () => {
    const table = orders();
    for (const action of ["CASCADE", "SET NULL", "SET DEFAULT"] as const) {
      unsupported(
        () =>
          table
            .foreignKey(["user_id"], { ...user, onDelete: action })
            .toSQL(duckdb),
        `foreignKey.onDelete.${action}`
      );
      unsupported(
        () =>
          table
            .foreignKey(["user_id"], { ...user, onUpdate: action })
            .toSQL(duckdb),
        `foreignKey.onUpdate.${action}`
      );
    }
    unsupported(
      () =>
        table.foreignKey(["user_id"], { ...user, name: "fk" }).toSQL(duckdb),
      "foreignKey.name"
    );
    const setDefault = table.foreignKey(["user_id"], {
      ...user,
      onDelete: "SET DEFAULT",
    });
    unsupported(
      () => setDefault.toSQL(mysql),
      "foreignKey.onDelete.SET DEFAULT"
    );
    for (const flavor of [postgres, sqlite])
      expect(setDefault.toSQL(flavor)).toContain("ON DELETE SET DEFAULT");
  });
  it("refuses key types the database cannot reference", () => {
    const table = Q.createTable("t")
      .column("s", T.string())
      .column("j", T.json())
      .column("b", T.string({ length: 769 }));
    unsupported(
      () => table.foreignKey(["s"], user).toSQL(mysql),
      "foreignKey.string"
    );
    unsupported(
      () => table.foreignKey(["b"], user).toSQL(mysql),
      "foreignKey.string.length"
    );
    unsupported(
      () => table.foreignKey(["j"], user).toSQL(postgres),
      "foreignKey.json"
    );
    expect(table.foreignKey(["s"], user).toSQL(postgres)).toContain(
      'FOREIGN KEY ("s")'
    );
  });
  it("qualifies the referenced table, which SQLite cannot do", () => {
    const reference = { ...user, table: "app.users" };
    const inApp = orders("app.orders").foreignKey(["user_id"], reference);
    expect(inApp.toSQL(postgres)).toContain('REFERENCES "app"."users" ("id")');
    expect(inApp.toSQL(sqlite)).toContain("REFERENCES `users` (`id`)");
    expect(
      orders()
        .foreignKey(["user_id"], { ...user, table: "main.users" })
        .toSQL(sqlite)
    ).toContain("REFERENCES `users` (`id`)");
    unsupported(
      () => orders().foreignKey(["user_id"], reference).toSQL(sqlite),
      "foreignKey.schema"
    );
  });
  it("rejects invalid definitions", () => {
    const table = orders();
    for (const columns of [
      [],
      ["missing"],
      ["user_id", "USER_ID"],
      "user_id",
      undefined,
      new Array(1),
      ...hostileNames.map((name) => [name]),
    ])
      invalid(() => table.foreignKey(columns as any, user));
    for (const reference of [
      undefined,
      null,
      {},
      { table: "users" },
      { ...user, columns: [] },
      { ...user, columns: ["a", "b"] },
      { ...user, columns: ["a.b"] },
      { ...user, table: undefined },
      { ...user, onDelete: "cascade" },
      { ...user, onDelete: "CASCADE; DROP TABLE x" },
      { ...user, onUpdate: null },
      { ...user, deferrable: true },
      { ...user, name: "a.b" },
      ...hostileNames.flatMap((name) => [
        { ...user, table: name },
        { ...user, columns: [name] },
        { ...user, name },
      ]),
    ])
      invalid(() => table.foreignKey(["user_id"], reference as any));
    invalid(() =>
      table
        .foreignKey(["user_id"], { ...user, name: "fk" })
        .foreignKey(["tenant_id"], { ...user, name: "FK" })
    );
  });
  it("rejects SET NULL on columns that cannot be null", () => {
    for (const action of ["onDelete", "onUpdate"]) {
      const reference = { ...user, [action]: "SET NULL" };
      invalid(() => orders().foreignKey(["code"], reference));
      invalid(() =>
        orders().primaryKey(["user_id"]).foreignKey(["user_id"], reference)
      );
      invalid(() =>
        orders().foreignKey(["user_id"], reference).primaryKey(["user_id"])
      );
      expect(
        orders().foreignKey(["user_id"], reference).toSQL(postgres)
      ).toContain("SET NULL");
    }
  });
  it("keeps foreign keys through every step without sharing input", () => {
    const columns = ["user_id"];
    const reference = { table: "users", columns: ["id"] };
    const table = orders().foreignKey(columns, reference);
    columns.push("code");
    reference.columns.push("code");
    const expected = [{ columns: ["user_id"], references: user }];
    const next = table.unique(["code"]).ifNotExists().clone();
    expect(next.getForeignKeys()).toEqual(expected);
    expect(Object.isFrozen(next.getForeignKeys()[0].references)).toBe(true);
    expect(orders().getForeignKeys()).toEqual([]);
    expect(orders().toJSON()).not.toHaveProperty("foreignKeys");
  });
});

describe("Foreign keys in ALTER TABLE", () => {
  const add = Q.alterTable("app.orders").addForeignKey(
    ["tenant_id", "user_id"],
    { ...users, name: "fk", onDelete: "SET NULL" }
  );
  const drop = Q.alterTable("app.orders").dropForeignKey("fk");
  const column = Q.alterTable("orders").addColumn("user_id", T.int64(), {
    references: { table: "users", column: "id", onDelete: "CASCADE" },
  });
  it("adds and drops a foreign key on PostgreSQL and MySQL", () => {
    expect(add.toSQL(postgres)).toBe(
      'ALTER TABLE "app"."orders" ADD CONSTRAINT "fk" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users" ("tenant_id", "id") ON DELETE SET NULL'
    );
    expect(add.toSQL(mysql)).toBe(add.toSQL(postgres).replace(/"/g, "`"));
    expect(drop.toSQL(postgres)).toBe(
      'ALTER TABLE "app"."orders" DROP CONSTRAINT "fk"'
    );
    expect(drop.toSQL(mysql)).toBe(
      "ALTER TABLE `app`.`orders` DROP FOREIGN KEY `fk`"
    );
  });
  it("refuses both on SQLite with the alternatives, and on DuckDB", () => {
    expect(unsupported(() => add.toSQL(sqlite), "addForeignKey")).toMatch(
      /addColumn with references.*createTable.*rebuild the table/
    );
    expect(unsupported(() => drop.toSQL(sqlite), "dropForeignKey")).toMatch(
      /rebuild the table/
    );
    unsupported(() => add.toSQL(duckdb), "addForeignKey");
    unsupported(() => drop.toSQL(duckdb), "dropForeignKey");
  });
  it("adds a column with a foreign key", () => {
    expect(column.toSQL(postgres)).toBe(
      'ALTER TABLE "orders" ADD COLUMN "user_id" BIGINT REFERENCES "users" ("id") ON DELETE CASCADE'
    );
    expect(column.toSQL(sqlite)).toBe(
      "ALTER TABLE `orders` ADD COLUMN `user_id` INTEGER REFERENCES `users` (`id`) ON DELETE CASCADE"
    );
    // MySQL ignores REFERENCES inside a column definition.
    expect(column.toSQL(mysql)).toBe(
      "ALTER TABLE `orders` ADD COLUMN `user_id` BIGINT, ADD FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE"
    );
    unsupported(() => column.toSQL(duckdb), "addColumn.references");
    const named = Q.alterTable("orders").addColumn("user_id", T.int64(), {
      nullable: true,
      references: { name: "fk", table: "users", column: "id" },
    });
    expect(named.toSQL(sqlite)).toContain(
      "INTEGER NULL CONSTRAINT `fk` REFERENCES `users` (`id`)"
    );
    expect(named.toSQL(mysql)).toContain(
      "BIGINT NULL, ADD CONSTRAINT `fk` FOREIGN KEY (`user_id`)"
    );
  });
  it("refuses a SQLite default that fails once the table has rows", () => {
    const node = (value: any) =>
      Q.alterTable("orders").addColumn("user_id", T.int64(), {
        default: value,
        references: { table: "users", column: "id" },
      });
    unsupported(
      () => node(L.number(1)).toSQL(sqlite),
      "addColumn.references.default"
    );
    expect(node(L.null()).toSQL(sqlite)).toContain("DEFAULT NULL REFERENCES");
    expect(node(L.number(1)).toSQL(postgres)).toContain("DEFAULT 1 REFERENCES");
  });
  it("rejects invalid actions", () => {
    const alter = Q.alterTable("t");
    for (const name of [...hostileNames, "a.b"]) {
      invalid(() => alter.dropForeignKey(name));
      invalid(() => alter.addForeignKey([name], user));
      invalid(() =>
        alter.addColumn("a", T.int64(), {
          references: { table: "users", column: name },
        })
      );
    }
    invalid(() => alter.addForeignKey(["a", "b"], user));
    invalid(() => alter.addColumn("a", T.int64(), { references: user } as any));
    invalid(() => alter.addColumn("a", T.int64(), { references: null as any }));
    invalid(() => alter.addColumn("a", T.int64(), { check: "x" } as any));
    invalid(() =>
      alter.addColumn("a", T.int64(), {
        nullable: false,
        references: { table: "users", column: "id", onDelete: "SET NULL" },
      })
    );
    // CREATE TABLE declares foreign keys on the table, not on a column.
    invalid(() =>
      Q.createTable("t").column("a", T.int64(), {
        references: { table: "users", column: "id" },
      } as any)
    );
    invalid(() => add.dropForeignKey("fk"));
  });
});

describe("Foreign key introspection and metadata", () => {
  it("renders the catalog query of each flavor with bindings", () => {
    const node = Q.showForeignKeys("app.orders");
    for (const [flavor, schema] of [
      [duckdb, "current_schema()"],
      [postgres, "current_schema()"],
      [mysql, "DATABASE()"],
    ] as const) {
      expect(node.toSQLWithBindings(flavor).bindings).toEqual([
        "app",
        "orders",
      ]);
      expect(Q.showForeignKeys("orders").toSQL(flavor)).toContain(
        `= ${schema} AND`
      );
    }
    expect(node.toSQLWithBindings(sqlite).bindings).toEqual([
      "app",
      "app",
      "orders",
      "app",
    ]);
    expect(Q.showForeignKeys("orders").toSQL(sqlite)).toContain(
      "FROM pragma_foreign_key_list('orders', 'main') f"
    );
  });
  it("reports referenced tables and columns to authorization", () => {
    const table = orders()
      .foreignKey(["user_id"], user)
      .foreignKey(["tenant_id"], { table: "tenants", columns: ["key"] })
      .foreignKey(["code"], { table: "orders", columns: ["code"] });
    expect(table.getTableNames()).toEqual(["orders", "users", "tenants"]);
    expect(summarize(table).columns.map((c) => c.name)).toEqual([
      "tenant_id",
      "user_id",
      "code",
      "id",
      "key",
    ]);
    const alter = Q.alterTable("orders");
    expect(summarize(alter.addForeignKey(["user_id"], user))).toMatchObject({
      tables: ["orders", "users"],
      columns: [{ name: "user_id" }, { name: "id" }],
    });
    expect(
      summarize(
        alter.addColumn("user_id", T.int64(), {
          references: { table: "users", column: "id" },
        })
      )
    ).toMatchObject({
      tables: ["orders", "users"],
      columns: [{ name: "user_id" }, { name: "id" }],
    });
    expect(summarize(alter.dropForeignKey("fk"))).toMatchObject({
      tables: ["orders"],
      columns: [],
    });
  });
  it("refuses every operation without capabilities", () => {
    for (const flavor of [awsTimestream, new DefaultFlavor()]) {
      const alter = Q.alterTable("t");
      unsupported(
        () => alter.addForeignKey(["a"], user).toSQL(flavor),
        "addForeignKey"
      );
      unsupported(
        () => alter.dropForeignKey("fk").toSQL(flavor),
        "dropForeignKey"
      );
      unsupported(
        () => Q.showForeignKeys("t").toSQL(flavor),
        "show_foreign_keys"
      );
    }
  });
  it("fails closed for capabilities written before foreign keys existed", () => {
    const limited = (overrides: object) =>
      Object.assign(Object.create(postgres), {
        capabilities: { ...flavorCapabilities.postgres, ...overrides },
      });
    const table = orders().foreignKey(["user_id"], {
      ...user,
      onDelete: "CASCADE",
    });
    unsupported(
      () => table.toSQL(limited({ tableConstraints: ["unique"] })),
      "create_table.foreignKey"
    );
    unsupported(
      () => table.toSQL(limited({ referentialActions: undefined })),
      "foreignKey.onDelete.CASCADE"
    );
  });
});

describe("Foreign key serialization", () => {
  const nodes = [
    orders().foreignKey(["tenant_id", "user_id"], {
      ...users,
      name: "fk",
      onDelete: "CASCADE",
    }),
    Q.alterTable("orders").addForeignKey(["user_id"], user),
    Q.alterTable("orders").dropForeignKey("fk"),
    Q.alterTable("orders").addColumn("user_id", T.int64(), {
      references: { table: "users", column: "id", onUpdate: "CASCADE" },
    }),
    Q.showForeignKeys("app.orders"),
  ];
  it("round trips and requires an explicit allowlist", () => {
    for (const node of nodes)
      for (const compress of [false, true])
        for (const version of [undefined, 1] as const) {
          const wire = node.serialize({ compress, version });
          const copy = Q.deserialize(wire, {
            allowedNodes: [node.toJSON().type],
            allowRaw: false,
            functions: [],
            maxDepth: 0,
          });
          expect(copy).toEqual(node);
          expect(copy.toSQL(postgres)).toBe(node.toSQL(postgres));
          expect(node.clone()).toEqual(node);
          expect(() => Q.deserialize(wire, { allowRaw: true })).toThrow(
            expect.objectContaining({ code: "node_not_allowed" })
          );
        }
  });
  it("rejects unknown and malformed wire fields", () => {
    const [table, add, drop, column, show] = nodes.map((n) =>
      JSON.parse(n.serialize())
    );
    const key = table.foreignKeys[0];
    const badKeys = [
      null,
      "x",
      {},
      { ...key, raw: "x" },
      { ...key, columns: ["user_id"] },
      { ...key, references: undefined },
      { ...key, references: { ...key.references, onDelete: "DROP" } },
      { ...key, references: { ...key.references, table: "a b" } },
      { ...key, references: { ...key.references, match: "FULL" } },
    ];
    const action = (node: any, changes: object) => ({
      ...node,
      action: { ...node.action, ...changes },
    });
    for (const wire of [
      ...[null, [], {}, "x"].map((foreignKeys) => ({ ...table, foreignKeys })),
      ...badKeys.map((bad) => ({ ...table, foreignKeys: [bad] })),
      { ...table, foreignKeys: [{ ...key, columns: ["user_id", "missing"] }] },
      ...badKeys.map((foreignKey) => action(add, { foreignKey })),
      action(add, { raw: "x" }),
      action(drop, { name: "a.b" }),
      action(drop, { cascade: true }),
      action(column, { references: null }),
      action(column, { references: { table: "users", columns: ["id"] } }),
      { ...show, tableName: "a b" },
      { ...show, raw: true },
    ])
      invalid(() =>
        Q.deserialize(JSON.stringify(wire), { allowedNodes: [wire.type] })
      );
  });
  it("validates direct fromJSON entry points", () => {
    invalid(() => ShowForeignKeys.fromJSON(nodes[0].toJSON()));
    invalid(() => AlterTable.fromJSON(nodes[0].toJSON()));
    invalid(() =>
      CreateTable.fromJSON({ ...nodes[0].toJSON(), foreignKeys: [{}] })
    );
  });
});
