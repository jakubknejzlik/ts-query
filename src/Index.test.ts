import {
  Q,
  Cond,
  Fn,
  T,
  L,
  CreateIndex,
  CreateTable,
  DefaultFlavor,
  DeserializeError,
  DropIndex,
  ShowIndexes,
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
    return;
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
  "a.*",
  "a..b",
  "a@b",
  "a.b.c",
  "a b",
  "",
];
const { duckdb, postgres, sqlite, mysql, awsTimestream } = Q.flavors;
const members = () =>
  Q.createTable("members")
    .column("tenant_id", T.int64(), { nullable: false })
    .column("user_id", T.int64())
    .column("code", T.int32());

describe("Index management", () => {
  it("renders CREATE INDEX for every flavor", () => {
    const index = Q.createIndex("items_uq")
      .on("app.items")
      .column("a")
      .column("b", "ASC")
      .unique();
    expect(index.toSQL(duckdb)).toBe(
      'CREATE UNIQUE INDEX "items_uq" ON "app"."items" ("a", "b")'
    );
    expect(index.toSQL(postgres)).toBe(
      'CREATE UNIQUE INDEX "items_uq" ON "app"."items" ("a", "b")'
    );
    expect(index.toSQL(sqlite)).toBe(
      "CREATE UNIQUE INDEX `app`.`items_uq` ON `items` (`a`, `b`)"
    );
    expect(index.toSQL(mysql)).toBe(
      "CREATE UNIQUE INDEX `items_uq` ON `app`.`items` (`a`, `b`)"
    );
    expect(Q.createIndex("i").on("t").column("a").toSQL(sqlite)).toBe(
      "CREATE INDEX `i` ON `t` (`a`)"
    );
    expect(Q.createIndex("i").on("t").column("a").toSQL()).toBe(
      "CREATE INDEX `i` ON `t` (`a`)"
    );
  });
  it("renders DESC, and refuses it where DuckDB would discard it", () => {
    const index = Q.createIndex("i").on("t").column("a").column("b", "DESC");
    expect(index.toSQL(postgres)).toBe(
      'CREATE INDEX "i" ON "t" ("a", "b" DESC)'
    );
    for (const flavor of [sqlite, mysql])
      expect(index.toSQL(flavor)).toBe(
        "CREATE INDEX `i` ON `t` (`a`, `b` DESC)"
      );
    unsupported(() => index.toSQL(duckdb), "CreateIndex.descending");
  });
  it("renders or refuses index existence flags", () => {
    const create = Q.createIndex("i").on("t").column("a").ifNotExists();
    const drop = Q.dropIndex("i", { on: "t", ifExists: true });
    for (const flavor of [duckdb, postgres]) {
      expect(create.toSQL(flavor)).toBe(
        'CREATE INDEX IF NOT EXISTS "i" ON "t" ("a")'
      );
      expect(drop.toSQL(flavor)).toBe('DROP INDEX IF EXISTS "i"');
    }
    expect(create.toSQL(sqlite)).toBe(
      "CREATE INDEX IF NOT EXISTS `i` ON `t` (`a`)"
    );
    expect(drop.toSQL(sqlite)).toBe("DROP INDEX IF EXISTS `i`");
    unsupported(() => create.toSQL(mysql), "CreateIndex.ifNotExists");
    unsupported(() => drop.toSQL(mysql), "DropIndex.ifExists");
  });
  it("qualifies DROP INDEX by schema, or by table on MySQL", () => {
    const drop = Q.dropIndex("i", { on: "app.t" });
    expect(drop.toSQL(duckdb)).toBe('DROP INDEX "app"."i"');
    expect(drop.toSQL(postgres)).toBe('DROP INDEX "app"."i"');
    expect(drop.toSQL(sqlite)).toBe("DROP INDEX `app`.`i`");
    expect(drop.toSQL(mysql)).toBe("DROP INDEX `i` ON `app`.`t`");
    expect(Q.dropIndex("i").on("app.t")).toEqual(drop);
    expect(Q.dropIndex("i").toSQL(postgres)).toBe('DROP INDEX "i"');
    unsupported(() => Q.dropIndex("i").toSQL(mysql), "DropIndex.tableRequired");
  });
  it("refuses to drop a MySQL primary key through DROP INDEX", () => {
    for (const name of ["PRIMARY", "primary"])
      unsupported(
        () => Q.dropIndex(name, { on: "t" }).toSQL(mysql),
        "DropIndex.primaryKey"
      );
    expect(Q.dropIndex("primary").toSQL(postgres)).toBe('DROP INDEX "primary"');
  });
  it("renders SHOW INDEXES for every flavor except Timestream", () => {
    const node = Q.showIndexes("app.items");
    expect(node.toSQL(duckdb)).toBe(
      "SELECT index_name, is_unique, is_primary, sql AS definition, CAST(NULL AS VARCHAR) AS predicate FROM duckdb_indexes() WHERE database_name = current_database() AND schema_name = 'app' AND table_name = 'items' ORDER BY index_name"
    );
    expect(node.toSQL(postgres)).toContain(
      "WHERE n.nspname = 'app' AND t.relname = 'items' ORDER BY i.relname"
    );
    for (const flavor of [duckdb, postgres]) {
      expect(Q.showIndexes("items").toSQL(flavor)).toContain(
        "= current_schema() AND"
      );
      expect(node.toSQLWithBindings(flavor)).toEqual({
        sql: node.toSQL(flavor).replace("'app'", "$1").replace("'items'", "$2"),
        bindings: ["app", "items"],
      });
    }
    expect(node.toSQL(sqlite)).toContain(
      "FROM pragma_index_list('items', 'app') l LEFT JOIN `app`.`sqlite_master` m"
    );
    expect(node.toSQLWithBindings(sqlite).bindings).toEqual(["items", "app"]);
    expect(node.toSQL(mysql)).toContain(
      'WHERE table_schema = "app" AND table_name = "items" GROUP BY'
    );
    expect(Q.showIndexes("items").toSQL(mysql)).toContain(
      "table_schema = DATABASE()"
    );
    expect(node.toSQLWithBindings(mysql).bindings).toEqual(["app", "items"]);
    unsupported(() => node.toSQL(awsTimestream), "show_indexes");
  });
  it("refuses every operation without capabilities", () => {
    for (const flavor of [awsTimestream, new DefaultFlavor()]) {
      unsupported(
        () => Q.createIndex("i").on("t").column("a").toSQL(flavor),
        "create_index"
      );
      unsupported(
        () => Q.dropIndex("i", { on: "t" }).toSQL(flavor),
        "drop_index"
      );
      unsupported(() => Q.showIndexes("t").toSQL(flavor), "show_indexes");
      unsupported(
        () => members().unique(["code"]).toSQL(flavor),
        "create_table"
      );
    }
  });
  it("gates each option through the capability matrix", () => {
    const limited = (overrides: object) =>
      Object.assign(Object.create(postgres), {
        capabilities: { ...flavorCapabilities.postgres, ...overrides },
      });
    const index = Q.createIndex("i").on("t").column("a");
    unsupported(
      () => index.unique().toSQL(limited({ uniqueIndex: false })),
      "CreateIndex.unique"
    );
    // Capability objects written before these members existed fail closed.
    for (const tableConstraints of [[], undefined]) {
      unsupported(
        () => members().unique(["code"]).toSQL(limited({ tableConstraints })),
        "create_table.unique"
      );
      unsupported(
        () =>
          members().primaryKey(["code"]).toSQL(limited({ tableConstraints })),
        "create_table.primaryKey"
      );
    }
    unsupported(
      () =>
        members()
          .unique(["code"])
          .toSQL(limited({ uniqueTypes: undefined })),
      "unique.int32"
    );
  });
  it("rejects hostile identifiers and malformed builder input", () => {
    for (const name of hostileNames) {
      invalid(() => Q.createIndex("i").on(name));
      invalid(() => Q.createIndex("i", { on: name }));
      invalid(() => Q.dropIndex("i", { on: name }));
      invalid(() => Q.showIndexes(name));
    }
    for (const name of [...hostileNames, "a.b"]) {
      invalid(() => Q.createIndex(name));
      invalid(() => Q.dropIndex(name));
      invalid(() => Q.createIndex("i").on("t").column(name));
    }
    const index = Q.createIndex("i").on("t").column("a");
    invalid(() => index.column("A"));
    invalid(() => index.on(undefined as any));
    invalid(() => Q.dropIndex("i").on(undefined as any));
    for (const direction of ["desc", "DESC; DROP TABLE t", null, 1])
      invalid(() => index.column("b", direction as any));
    invalid(() => index.unique("yes" as any));
    invalid(() => index.ifNotExists(1 as any));
    invalid(() => Q.dropIndex("i").ifExists(1 as any));
    invalid(() => Q.createIndex("i", { where: "x" } as any));
    invalid(() => Q.dropIndex("i", { cascade: true } as any));
    invalid(() => Q.createIndex("i").column("a").toSQL());
    invalid(() => Q.createIndex("i").column("a").serialize());
    invalid(() => Q.createIndex("i").on("t").toSQL());
  });
  it("exposes immutable accessors and visits tables and columns", () => {
    const base = Q.createIndex("i", { on: "t" });
    const index = base.column("a").column("b", "DESC").unique().ifNotExists();
    expect(base.getColumns()).toEqual([]);
    expect(index.getColumns()).toEqual([
      { name: "a", direction: "ASC" },
      { name: "b", direction: "DESC" },
    ]);
    expect(Object.isFrozen(index.getColumns()[0])).toBe(true);
    expect([
      index.getIndexName(),
      index.getTableName(),
      index.getUnique(),
      index.getIfNotExists(),
    ]).toEqual(["i", "t", true, true]);
    expect(summarize(index)).toMatchObject({
      kind: "create_index",
      tables: ["t"],
      columns: [{ name: "a" }, { name: "b" }],
      hasRaw: false,
    });
    expect(summarize(Q.dropIndex("i", { on: "t" }))).toMatchObject({
      kind: "drop_index",
      tables: ["t"],
      columns: [],
    });
    expect(Q.dropIndex("i").getTableNames()).toEqual([]);
    expect(summarize(Q.showIndexes("t"))).toMatchObject({
      kind: "show_indexes",
      tables: ["t"],
    });
  });
});

describe("Partial indexes", () => {
  const index = Q.createIndex("users_email_uq")
    .on("users")
    .column("email")
    .unique();
  const active = index.where(Cond.isNull("deleted_at"));

  it("renders the condition on PostgreSQL and SQLite and refuses it elsewhere", () => {
    expect(active.toSQL(postgres)).toBe(
      'CREATE UNIQUE INDEX "users_email_uq" ON "users" ("email") WHERE "deleted_at" IS NULL'
    );
    expect(active.toSQL(sqlite)).toBe(
      "CREATE UNIQUE INDEX `users_email_uq` ON `users` (`email`) WHERE `deleted_at` IS NULL"
    );
    for (const flavor of [mysql, duckdb])
      unsupported(() => active.toSQL(flavor), "CreateIndex.where");
  });
  it("renders every supported condition with inline literals", () => {
    const sql = (condition: any) =>
      index.where(condition).toSQL(postgres).split(" WHERE ")[1];
    expect(sql(Cond.isNotNull(Q.column("a")))).toBe('"a" IS NOT NULL');
    expect(sql(Cond.notEqual("a", "it's"))).toBe(`"a" != 'it''s'`);
    expect(sql(Cond.equal("a", "x\\y"))).toBe(`"a" = E'x\\\\y'`);
    expect(sql(Cond.equal("a", "!!DROP TABLE t!"))).toBe(
      `"a" = '!!DROP TABLE t!'`
    );
    expect(sql(Cond.greaterThanOrEqual("a", -1.5))).toBe('"a" >= -1.5');
    expect(sql(Cond.equal("a", true))).toBe('"a" = TRUE');
    expect(sql(Cond.between("a", [1, 5]))).toBe('"a" BETWEEN 1 AND 5');
    expect(sql(Cond.in("a", ["x", "y"]))).toBe(`"a" IN ('x', 'y')`);
    expect(sql(Cond.notIn("a", [1]))).toBe('"a" NOT IN (1)');
    expect(sql(Cond.columnLessThan("a", "b"))).toBe('"a" < "b"');
    expect(
      sql(
        Cond.or([
          Cond.not(Cond.isNull("a")),
          Cond.and([Cond.equal("b", 1), Cond.equal("c", 2)]),
        ])
      )
    ).toBe('(NOT ("a" IS NULL) OR ("b" = 1 AND "c" = 2))');
    expect(active.where(Cond.equal("kind", 1)).toSQL(postgres)).toContain(
      'WHERE ("deleted_at" IS NULL AND "kind" = 1)'
    );
    expect(active.toSQLWithBindings(postgres).bindings).toEqual([]);
  });
  it("rejects anything but plain columns and literals", () => {
    const select = Q.select().field("id").from("t");
    for (const condition of [
      null,
      undefined,
      "deleted_at IS NULL",
      { type: "NullCondition", key: "a", isNull: true },
      Cond.equal("a", Q.raw("now()")),
      Cond.equal(Q.raw("lower(a)") as any, "x"),
      Cond.equal(Fn.year("a"), 2025),
      Cond.equal("lower(a)", "x"),
      Cond.equal("t.a", 1),
      Cond.equal("a", null as any),
      Cond.equal("a", NaN),
      Cond.equal("a", BigInt(1)),
      Cond.equal("a", "\0"),
      Cond.equal("a", new Date()),
      Cond.in("a", []),
      Cond.in("a", select),
      Cond.exists(select),
      Cond.like("a", "x%"),
      ...hostileNames.map((name) => Cond.isNull(name)),
    ])
      invalid(() => index.where(condition as any));
    invalid(() => Q.createIndex("i", { where: "x" } as any));
  });
  it("round trips, keeps its own copy and reports its columns", () => {
    const condition = Cond.equal("kind", 1);
    const node = Q.createIndex("i", { on: "t", where: condition }).column("a");
    condition.operator = "raw" as any;
    expect(node.toSQL(postgres)).toContain('WHERE "kind" = 1');
    expect(node.unique().ifNotExists().clone().getWhere()).toEqual(
      Cond.equal("kind", 1)
    );
    for (const compress of [false, true]) {
      const copy = Q.deserialize(node.serialize({ version: 1, compress }), {
        allowedNodes: ["create_index"],
        allowRaw: false,
      });
      expect(copy).toEqual(node);
      expect(copy.toSQL(sqlite)).toBe(node.toSQL(sqlite));
    }
    expect(summarize(node)).toMatchObject({
      columns: [{ name: "a" }, { name: "kind" }],
      hasRaw: false,
    });
    expect("where" in index.toJSON()).toBe(false);
  });
  it("rejects malformed conditions on the wire", () => {
    const wire = JSON.parse(active.serialize());
    const binary = {
      type: "BinaryCondition",
      key: "a",
      value: "!!!1",
      operator: "=",
    };
    for (const where of [
      null,
      "deleted_at IS NULL",
      [],
      {},
      { ...wire.where, raw: "x" },
      { ...wire.where, isNull: "no" },
      { ...wire.where, key: '!!"now()"!!' },
      { ...wire.where, key: 'FN(["now"])' },
      { ...binary, operator: "= 1 OR 1" },
      { ...binary, value: "1" },
      { ...binary, value: '!!"now()"!!' },
      { ...binary, value: '!!!{"a":1}' },
      { ...binary, value: "!!!nope" },
      { type: "InCondition", key: "a", subquery: Q.select().from("t") },
      { type: "InCondition", key: "a", values: [] },
      { type: "LogicalCondition", operator: "XOR", conditions: [binary] },
      { type: "LogicalCondition", operator: "OR", conditions: [] },
      { type: "NotCondition" },
      { type: "SelectQuery" },
    ])
      invalid(() =>
        Q.deserialize(JSON.stringify({ ...wire, where }), {
          allowedNodes: ["create_index"],
        })
      );
  });
});

describe("Composite keys", () => {
  it("renders table constraints after the columns for every flavor", () => {
    const table = members()
      .primaryKey(["tenant_id", "user_id"])
      .unique(["tenant_id", "code"])
      .unique(["code"]);
    for (const [flavor, q, int64, int32] of [
      [duckdb, '"', "BIGINT", "INTEGER"],
      [postgres, '"', "BIGINT", "INTEGER"],
      [sqlite, "`", "INTEGER", "INTEGER"],
      [mysql, "`", "BIGINT", "INT"],
    ] as const)
      expect(table.toSQL(flavor)).toBe(
        `CREATE TABLE "members" ("tenant_id" ${int64} NOT NULL, "user_id" ${int64} NOT NULL, "code" ${int32}, PRIMARY KEY ("tenant_id", "user_id"), UNIQUE ("tenant_id", "code"), UNIQUE ("code"))`.replace(
          /"/g,
          q
        )
      );
  });
  it("refuses key types the database cannot index", () => {
    const table = Q.createTable("t")
      .column("s", T.string())
      .column("j", T.json());
    for (const [column, kind] of [
      ["s", "string"],
      ["j", "json"],
    ]) {
      unsupported(() => table.unique([column]).toSQL(mysql), `unique.${kind}`);
      unsupported(
        () => table.primaryKey([column]).toSQL(mysql),
        `primaryKey.${kind}`
      );
    }
    unsupported(() => table.unique(["j"]).toSQL(postgres), "unique.json");
    unsupported(
      () => table.primaryKey(["j"]).toSQL(postgres),
      "primaryKey.json"
    );
    expect(table.unique(["s"]).toSQL(postgres)).toContain('UNIQUE ("s")');
    expect(table.unique(["j"]).toSQL(duckdb)).toContain('UNIQUE ("j")');
  });
  it("renders bounded strings and accepts them as keys and defaults", () => {
    const table = Q.createTable("t")
      .column("a", T.string({ length: 191 }), { default: L.string("x") })
      .column("b", T.string())
      .unique(["a"]);
    for (const flavor of [duckdb, postgres, sqlite, mysql]) {
      expect(table.toSQL(flavor).replace(/`/g, '"')).toMatch(
        /^CREATE TABLE "t" \("a" VARCHAR\(191\) DEFAULT 'x', "b" (TEXT|VARCHAR), UNIQUE \("a"\)\)$/
      );
      const key = Q.createTable("t")
        .column("a", T.string({ length: 191 }))
        .primaryKey(["a"]);
      expect(key.toSQL(flavor)).toContain("VARCHAR(191) NOT NULL, PRIMARY KEY");
      expect(
        Q.createTable("t")
          .column("a", T.string({ length: 191 }), { primaryKey: true })
          .toSQL(flavor)
      ).toContain("VARCHAR(191) NOT NULL PRIMARY KEY");
    }
    const copy = Q.deserialize(table.serialize(), {
      allowedNodes: ["create_table"],
    });
    expect(copy).toEqual(table);
    expect(JSON.stringify(T.string())).toBe('{"kind":"string"}');
    expect(T.string({ length: undefined })).toEqual(T.string());
  });
  it("refuses string lengths a database cannot store or index", () => {
    const table = (length: number) =>
      Q.createTable("t").column("a", T.string({ length }));
    expect(table(16383).toSQL(mysql)).toContain("VARCHAR(16383)");
    unsupported(() => table(16384).toSQL(mysql), "string.length");
    unsupported(() => table(10485761).toSQL(postgres), "string.length");
    expect(table(768).unique(["a"]).toSQL(mysql)).toContain("UNIQUE");
    unsupported(
      () => table(769).unique(["a"]).toSQL(mysql),
      "unique.string.length"
    );
    unsupported(
      () => table(769).primaryKey(["a"]).toSQL(mysql),
      "primaryKey.string.length"
    );
  });
  it("rejects malformed string lengths and oversized defaults", () => {
    for (const length of [0, -1, 1.5, NaN, Infinity, "191", null]) {
      invalid(() => T.string({ length } as any));
      const wire = JSON.parse(
        Q.createTable("t").column("a", T.string()).serialize()
      );
      // JSON has no NaN or Infinity; both arrive as null.
      wire.columns[0].dataType.length = length;
      invalid(() =>
        Q.deserialize(JSON.stringify(wire), { allowedNodes: ["create_table"] })
      );
    }
    invalid(() => T.string({ max: 1 } as any));
    invalid(() =>
      Q.createTable("t").column("a", { kind: "int32", length: 1 } as any)
    );
    const oversized = (value: string) =>
      Q.createTable("t").column("a", T.string({ length: 2 }), {
        default: L.string(value),
      });
    invalid(() => oversized("abc"));
    // Lengths count characters, not UTF-16 units.
    expect(oversized("😀😀").getColumns()).toHaveLength(1);
  });
  it("rejects invalid keys in the builder", () => {
    for (const key of ["primaryKey", "unique"] as const) {
      for (const columns of [
        [],
        ["missing"],
        ["CODE"],
        ["code", "code"],
        ["code", "CODE"],
        "code",
        [1],
        undefined,
        new Array(1),
        ...hostileNames.map((name) => [name]),
      ])
        invalid(() => members()[key](columns as any));
    }
    invalid(() => members().primaryKey(["code"]).primaryKey(["code"]));
    const nullable = Q.createTable("t").column("a", T.int32(), {
      nullable: true,
    });
    invalid(() => nullable.primaryKey(["a"]));
    expect(nullable.unique(["a"]).toSQL(postgres)).toContain('UNIQUE ("a")');
    invalid(() =>
      Q.createTable("t")
        .column("a", T.int32(), { default: L.null() })
        .primaryKey(["a"])
    );
    const columnKey = Q.createTable("t")
      .column("a", T.int32(), { primaryKey: true })
      .column("b", T.int32());
    invalid(() => columnKey.primaryKey(["b"]));
    invalid(() =>
      Q.createTable("t")
        .column("a", T.int32())
        .primaryKey(["a"])
        .column("b", T.int32(), { primaryKey: true })
    );
    expect(columnKey.getPrimaryKey()).toEqual(["a"]);
  });
  it("keeps constraints through every builder step without sharing input", () => {
    const names = ["tenant_id", "user_id"];
    const table = members().primaryKey(names).unique(["code"]);
    names.push("code");
    expect(table.getPrimaryKey()).toEqual(["tenant_id", "user_id"]);
    const next = table.ifNotExists().column("extra", T.int32()).clone();
    expect(next.getPrimaryKey()).toEqual(["tenant_id", "user_id"]);
    expect(next.getUniqueConstraints()).toEqual([["code"]]);
    expect(Object.isFrozen(next.getUniqueConstraints()[0])).toBe(true);
    expect(members().getUniqueConstraints()).toEqual([]);
  });
  it("keeps existing CREATE TABLE payload bytes without constraints", () => {
    expect(
      Q.createTable("t").column("a", T.int32()).serialize({ version: 1 })
    ).toBe(
      '{"v":1,"type":"create_table","tableName":"t","columns":[{"name":"a","dataType":{"kind":"int32"},"options":{}}],"ifNotExists":false}'
    );
  });
});

describe("Index and key serialization", () => {
  const nodes = [
    Q.createIndex("i")
      .on("app.t")
      .column("a")
      .column("b", "DESC")
      .unique()
      .ifNotExists(),
    Q.dropIndex("i"),
    Q.dropIndex("i", { on: "app.t", ifExists: true }),
    Q.showIndexes("app.t"),
    members().primaryKey(["tenant_id", "user_id"]).unique(["code"]),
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
          for (const options of [
            undefined,
            {},
            { allowRaw: true },
            { allowedNodes: ["SelectQuery"] },
          ])
            expect(() => Q.deserialize(wire, options)).toThrow(
              expect.objectContaining({ code: "node_not_allowed" })
            );
        }
  });
  it("rejects unknown and malformed wire fields", () => {
    const [create, , drop, show, table] = nodes.map((n) =>
      JSON.parse(n.serialize())
    );
    const column = { name: "a", direction: "ASC" };
    for (const wire of [
      ...[create, drop, show, table].map((n) => ({ ...n, raw: "x" })),
      ...[create, drop].flatMap((n) =>
        [...hostileNames, "a.b", null, 1].map((indexName) => ({
          ...n,
          indexName,
        }))
      ),
      ...[create, drop, show].flatMap((n) =>
        [...hostileNames, null, 1].map((tableName) => ({ ...n, tableName }))
      ),
      { ...create, tableName: undefined },
      { ...show, tableName: undefined },
      { ...create, unique: 1 },
      { ...create, unique: undefined },
      { ...create, ifNotExists: null },
      { ...drop, ifExists: "true" },
      ...[
        undefined,
        null,
        "a",
        [],
        ["a"],
        [null],
        [{ name: "a" }],
        [{ ...column, direction: "DESC NULLS LAST" }],
        [{ ...column, prefixLength: 10 }],
        [{ ...column, name: "lower(a)" }],
        [column, { ...column, name: "A" }],
      ].map((columns) => ({ ...create, columns })),
      ...[null, [], "code", {}, [""], ["missing"], ["code", "code"]].flatMap(
        (key) => [
          { ...table, primaryKey: key },
          { ...table, unique: [key] },
        ]
      ),
      { ...table, unique: [] },
      { ...table, unique: null },
      { ...table, unique: ["code"] },
    ])
      invalid(() =>
        Q.deserialize(JSON.stringify(wire), { allowedNodes: [wire.type] })
      );
  });
  it("validates direct fromJSON entry points", () => {
    invalid(() => CreateIndex.fromJSON(nodes[1].toJSON()));
    invalid(() => DropIndex.fromJSON(nodes[0].toJSON()));
    invalid(() => ShowIndexes.fromJSON(nodes[0].toJSON()));
    invalid(() =>
      CreateTable.fromJSON({ ...nodes[4].toJSON(), primaryKey: ["missing"] })
    );
  });
});
