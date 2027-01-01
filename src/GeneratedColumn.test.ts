import {
  ColumnOptions,
  Cond,
  DeserializeError,
  ExpressionValue,
  Fn,
  L,
  Q,
  T,
  UnsupportedOperationError,
  summarize,
} from "./index";

const { duckdb, postgres, sqlite, mysql, awsTimestream } = Q.flavors;
const allow = {
  allowedNodes: ["create_table", "alter_table"],
  allowRaw: false,
};
const people = (
  as: ExpressionValue,
  storage: "virtual" | "stored" = "virtual",
  options: ColumnOptions = {}
) =>
  Q.createTable("t")
    .column("id", T.int32())
    .column("a", T.string({ length: 50 }))
    .column("b", T.string({ length: 50 }))
    .column("g", T.string({ length: 50 }), {
      ...options,
      generated: { as, storage },
    });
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
/** The last column of the rendered table. */
const column = (node: ReturnType<typeof people>, flavor: any) =>
  node
    .toSQL(flavor)
    .replace(/^.*VARCHAR\(50\), (?=[`"]g)/, "")
    .slice(0, -1);

describe("Generated columns", () => {
  it("renders the expression for each database", () => {
    const node = people(Fn.concat("a", Q.S("it's"), Q.column("b")));
    expect(column(node, postgres)).toBe(
      `"g" VARCHAR(50) GENERATED ALWAYS AS ((COALESCE(CAST("a" AS TEXT), '') || CAST('it''s' AS TEXT) || COALESCE(CAST("b" AS TEXT), ''))) VIRTUAL`
    );
    expect(column(node, sqlite)).toBe(
      "`g` VARCHAR(50) GENERATED ALWAYS AS ((COALESCE(`a`,'') || 'it''s' || COALESCE(`b`,''))) VIRTUAL"
    );
    expect(column(node, mysql)).toBe(
      "`g` VARCHAR(50) GENERATED ALWAYS AS (CONCAT(COALESCE(`a`,''),'it''s',COALESCE(`b`,''))) VIRTUAL"
    );
    expect(column(node, duckdb)).toContain(
      `"g" VARCHAR(50) GENERATED ALWAYS AS (CONCAT(`
    );
    for (const flavor of [duckdb, postgres, sqlite, mysql])
      expect(node.toSQLWithBindings(flavor)).toEqual({
        sql: node.toSQL(flavor),
        bindings: [],
      });
    unsupported(() => node.toSQL(awsTimestream), "create_table");
  });
  it("puts the other options where every database accepts them", () => {
    const node = people("a", "stored", {
      nullable: false,
      collation: "caseSensitive",
    });
    expect(column(node, mysql)).toBe(
      "`g` VARCHAR(50) COLLATE utf8mb4_0900_bin GENERATED ALWAYS AS (`a`) STORED NOT NULL"
    );
    expect(column(node, sqlite)).toBe(
      "`g` VARCHAR(50) COLLATE BINARY GENERATED ALWAYS AS (`a`) STORED NOT NULL"
    );
  });
  it("renders the column that Workbase adds to an existing table", () => {
    const node = Q.alterTable("memberships").addColumn("scope_id", T.string(), {
      nullable: false,
      generated: { as: "organization_id", storage: "virtual" },
    });
    expect(node.toSQL(sqlite)).toBe(
      "ALTER TABLE `memberships` ADD COLUMN `scope_id` TEXT GENERATED ALWAYS AS (`organization_id`) VIRTUAL NOT NULL"
    );
    unsupported(() => node.toSQL(duckdb), "addColumn.generated");
  });
  it("round-trips, clones and reports what the expression uses", () => {
    const expressions: ExpressionValue[] = [
      "a",
      Q.column("a"),
      Q.value("x"),
      Q.value(null as any),
      Q.null(),
      Fn.null(),
      Q.S("a & b"),
      Fn.if(
        Cond.and([Cond.equal("a", "x"), Cond.isNotNull("b")]),
        Fn.substring("a", 1, 2),
        Fn.ifnull("b", Q.value(true))
      ),
      Fn.divide(Fn.abs("id"), Fn.add("id", Q.value(1.5))),
      Fn.subtract(Fn.multiply("id", Q.value(2)), Fn.year("a"), Fn.month("a")),
    ];
    for (const as of expressions)
      for (const node of [
        people(as),
        Q.alterTable("t").addColumn("g", T.string(), {
          generated: { as, storage: "stored" },
        }),
      ])
        for (const compress of [false, true])
          for (const version of [undefined, 1] as const) {
            const copy = Q.deserialize(
              node.serialize({ compress, version }),
              allow
            );
            expect(copy).toEqual(node);
            expect(copy.toSQL(mysql)).toBe(node.toSQL(mysql));
            expect(node.clone()).toEqual(node);
          }
    const summary = summarize(
      Q.alterTable("t").addColumn("g", T.string(), {
        generated: { as: expressions[7], storage: "stored" },
      })
    );
    expect(summary.columns.map((c) => c.name)).toEqual(["g", "a", "b"]);
    expect(summary.functions).toEqual(["IF", "SUBSTRING", "IFNULL"]);
    expect(summary.hasRaw).toBe(false);
  });
  it("applies the functions allowlist of Q.deserialize", () => {
    const wire = people(Fn.concat("a", "b")).serialize();
    Q.deserialize(wire, { ...allow, functions: ["concat"] });
    expect(() => Q.deserialize(wire, { ...allow, functions: [] })).toThrow(
      "Function not allowed: CONCAT"
    );
  });
  it.each([
    ["raw SQL", Q.raw("random()")],
    ["an expression in text", "a || b"],
    ["an expression in Q.expr", Q.expr("a + 1")],
    ["a qualified column", "t.a"],
    ["an unknown function", Fn.sum("id")],
    ["a date function", Fn.dateAdd("a", 1, "day")],
    ["a bare number", 5],
    ["a bare number in a function", Fn.add("id", 1)],
    ["a date", Q.value(new Date(0))],
    ["a condition without Fn.if", Cond.equal("a", "x")],
    ["LIKE", Fn.if(Cond.like("a", "x%"), "a", "b")],
    ["a column as the condition", Fn.if("a" as any, "a", "b")],
    ["a substring from 0", Fn.substring("a", 0, 1)],
    ["a substring from a column", Fn.substring("a", "id", 1)],
    ["a query", Q.select().from("t") as any],
    ["nothing", undefined as any],
    ["an unterminated literal", "&a"],
    ["malformed wire text", "FN([)"],
    ["a wrong number of arguments", 'FN(["ABS"])'],
    ["an unknown operation", 'OP(["||","a","b"])'],
    ["raw SQL inside a function", Fn.concat("a", Q.raw("random()"))],
  ])("rejects %s, also from the wire", (_, as) => {
    expect(() => people(as)).toThrow(DeserializeError);
    const wire = JSON.parse(people("a").serialize());
    wire.columns[3].options.generated.as =
      typeof as === "object" ? (as as any).serialize() : as;
    expect(() => Q.deserialize(JSON.stringify(wire), allow)).toThrow(
      DeserializeError
    );
  });
  it("rejects contradicting definitions", () => {
    const generated = { as: "id", storage: "stored" } as const;
    const fails = (fn: () => unknown, message: RegExp) => {
      expect(fn).toThrow(DeserializeError);
      expect(fn).toThrow(message);
    };
    fails(() => people("a", "x" as any), /storage/);
    fails(() => people("a", undefined, { default: L.string("x") }), /default/);
    fails(() => people("missing"), /missing to be defined before/);
    fails(() => people("g"), /g to be defined before/);
    fails(
      () =>
        Q.createTable("t")
          .column("id", T.int32())
          .column("x", T.int32(), { generated })
          .column("y", T.int32(), { generated: { ...generated, as: "x" } }),
      /cannot use generated column x/
    );
    fails(
      () => Q.alterTable("t").addColumn("id", T.int32(), { generated }),
      /itself/
    );
    fails(
      () =>
        Q.createTable("t").column("id", T.int32(), {
          generated: { as: Q.value(1), storage: "stored" },
          primaryKey: true,
          autoIncrement: true,
        }),
      /autoIncrement/
    );
    fails(
      () =>
        Q.alterTable("t").alterColumn("x", T.int32(), {
          nullable: true,
          generated,
        } as any),
      /unknown property/
    );
    for (const action of [
      { onDelete: "SET NULL" },
      { onDelete: "SET DEFAULT" },
      { onUpdate: "CASCADE" },
    ] as const) {
      fails(
        () =>
          people("a").foreignKey(["g"], {
            table: "p",
            columns: ["x"],
            ...action,
          }),
        /action/
      );
      fails(
        () =>
          Q.alterTable("t").addColumn("x", T.int32(), {
            generated,
            references: { table: "p", column: "x", ...action },
          }),
        /action/
      );
    }
  });
  it("refuses what a database does not support", () => {
    const stored = people("a", "stored");
    const virtual = people("a");
    const add = Q.alterTable("t").addColumn("g", T.string({ length: 50 }), {
      generated: { as: "a", storage: "stored" },
    });
    const reference = { table: "p", columns: ["x"] };
    unsupported(() => stored.toSQL(duckdb), "create_table.generated.stored");
    unsupported(
      () => people("a", "virtual", { nullable: false }).toSQL(duckdb),
      "generated.nullable"
    );
    unsupported(
      () =>
        people("a", "virtual", { collation: "caseSensitive" }).toSQL(duckdb),
      "generated.collation"
    );
    unsupported(() => add.toSQL(sqlite), "addColumn.generated.stored");
    unsupported(
      () => virtual.unique(["g"]).toSQL(duckdb),
      "unique.generated.virtual"
    );
    unsupported(
      () => virtual.unique(["g"]).toSQL(postgres),
      "unique.generated.virtual"
    );
    unsupported(
      () => stored.primaryKey(["g"]).toSQL(sqlite),
      "primaryKey.generated.stored"
    );
    unsupported(
      () => people("a", "virtual", { primaryKey: true }).toSQL(mysql),
      "primaryKey.generated.virtual"
    );
    for (const flavor of [mysql, postgres])
      unsupported(
        () => virtual.foreignKey(["g"], reference).toSQL(flavor),
        "foreignKey.generated.virtual"
      );
    const automatic = Q.createTable("t")
      .column("id", T.int32(), { primaryKey: true, autoIncrement: true })
      .column("g", T.int32(), { generated: { as: "id", storage: "stored" } });
    unsupported(() => automatic.toSQL(mysql), "generated.autoIncrement");
    automatic.toSQL(postgres);
    unsupported(
      () => people(Q.value("\\")).toSQL(mysql),
      "default.string.backslash"
    );
  });
  it("leaves SQL and payloads unchanged when it is not used", () => {
    const table = Q.createTable("t").column("a", T.string());
    expect(table.toSQL(mysql)).toBe("CREATE TABLE `t` (`a` TEXT)");
    expect(table.serialize()).toBe(
      '{"type":"create_table","tableName":"t","columns":[{"name":"a","dataType":{"kind":"string"},"options":{}}],"ifNotExists":false}'
    );
  });
});

describe("WITHOUT ROWID", () => {
  const table = () =>
    Q.createTable("t", { withoutRowid: true })
      .column("a", T.string())
      .column("b", T.string())
      .primaryKey(["a", "b"]);
  it("renders on SQLite only and round-trips", () => {
    expect(table().toSQL(sqlite)).toBe(
      "CREATE TABLE `t` (`a` TEXT NOT NULL, `b` TEXT NOT NULL, PRIMARY KEY (`a`, `b`)) WITHOUT ROWID"
    );
    for (const flavor of [duckdb, postgres, mysql])
      unsupported(() => table().toSQL(flavor), "create_table.withoutRowid");
    for (const compress of [false, true])
      for (const version of [undefined, 1] as const)
        expect(
          Q.deserialize(table().serialize({ compress, version }), allow)
        ).toEqual(table());
    expect(table().clone().ifNotExists().getWithoutRowid()).toBe(true);
    expect(table().withoutRowid(false).serialize()).not.toContain("Rowid");
  });
  it("requires a primary key that is not automatic", () => {
    const missing = Q.createTable("t").column("a", T.string()).withoutRowid();
    const automatic = Q.createTable("t")
      .column("a", T.int32(), { primaryKey: true, autoIncrement: true })
      .withoutRowid();
    for (const node of [missing, automatic]) {
      expect(() => node.toSQL(sqlite)).toThrow(DeserializeError);
      expect(() => node.serialize()).toThrow(DeserializeError);
      expect(() => Q.deserialize(JSON.stringify(node.toJSON()), allow)).toThrow(
        DeserializeError
      );
    }
    for (const value of [false, 1, "x"])
      expect(() =>
        Q.deserialize(
          JSON.stringify({ ...table().toJSON(), withoutRowid: value }),
          allow
        )
      ).toThrow(DeserializeError);
  });
});
