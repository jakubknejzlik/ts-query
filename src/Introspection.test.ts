import {
  Q,
  DeserializeError,
  UnsupportedOperationError,
  ShowSchemas,
  ShowTables,
  DescribeTable,
  ShowColumns,
  summarize,
} from "./index";

describe("Declarative introspection", () => {
  for (const name of ["duckdb", "postgres"] as const) {
    const flavor = Q.flavors[name];
    const dataType =
      name === "duckdb"
        ? "data_type"
        : "COALESCE((SELECT 'enum(' || string_agg('''' || replace(e.enumlabel, '''', '''''') || '''', ', ' ORDER BY e.enumsortorder) || ')' FROM pg_catalog.pg_enum e JOIN pg_catalog.pg_type t ON t.oid = e.enumtypid JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace WHERE columns.data_type = 'USER-DEFINED' AND n.nspname = columns.udt_schema AND t.typname = columns.udt_name), data_type) AS data_type";
    it(`renders every introspection request for ${name}`, () => {
      expect(Q.showSchemas().toSQL(flavor)).toBe(
        "SELECT schema_name FROM information_schema.schemata WHERE catalog_name = current_database() ORDER BY schema_name"
      );
      expect(Q.showTables().toSQL(flavor)).toBe(
        "SELECT table_schema, table_name, table_type FROM information_schema.tables WHERE table_catalog = current_database() AND table_schema = current_schema() ORDER BY table_name"
      );
      expect(Q.showTables({ schema: "app" }).toSQL(flavor)).toContain(
        "table_schema = 'app'"
      );
      const columns =
        `SELECT column_name, ${dataType}, is_nullable, column_default, ordinal_position, CASE WHEN is_identity = 'YES' OR column_default LIKE 'nextval(%' THEN 'YES' ELSE 'NO' END AS is_auto_increment FROM information_schema.columns WHERE table_catalog = current_database() AND table_schema = 'app' AND table_name = 'items' ORDER BY ordinal_position`;
      expect(Q.describeTable("app.items").toSQL(flavor)).toBe(columns);
      expect(Q.showColumns("app.items").toSQL(flavor)).toBe(columns);
      expect(Q.showColumns("items").toSQL(flavor)).toContain(
        "table_schema = current_schema() AND table_name = 'items'"
      );
      expect(Q.showColumns("app.items").toSQLWithBindings(flavor)).toEqual({
        sql: columns.replace("'app'", "$1").replace("'items'", "$2"),
        bindings: ["app", "items"],
      });
    });
    it(`round trips every introspection kind for ${name}`, () => {
      for (const node of [
        Q.showSchemas(),
        Q.showTables(),
        Q.showTables({ schema: "app" }),
        Q.describeTable("app.items"),
        Q.showColumns("items"),
      ])
        for (const compress of [true, false])
          for (const version of [undefined, 1] as const) {
            const copy = Q.deserialize(node.serialize({ compress, version }), {
              allowedNodes: [node.toJSON().type],
            });
            expect(copy).toEqual(node);
            expect(copy.toSQL(flavor)).toBe(node.toSQL(flavor));
            expect(node.clone()).toEqual(node);
          }
    });
  }
  it("renders table and column listings for mysql", () => {
    const flavor = Q.flavors.mysql;
    const tables =
      "SELECT table_schema AS table_schema, table_name AS table_name, table_type AS table_type FROM information_schema.tables WHERE table_schema = DATABASE() ORDER BY table_name";
    expect(Q.showTables().toSQL(flavor)).toBe(tables);
    expect(Q.showTables({ schema: "app" }).toSQLWithBindings(flavor)).toEqual({
      sql: tables.replace("DATABASE()", "?"),
      bindings: ["app"],
    });
    const columns =
      "SELECT column_name AS column_name, column_type AS data_type, is_nullable AS is_nullable, column_default AS column_default, ordinal_position AS ordinal_position, CASE WHEN extra LIKE '%auto_increment%' THEN 'YES' ELSE 'NO' END AS is_auto_increment FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? ORDER BY ordinal_position";
    for (const name of ["describeTable", "showColumns"] as const) {
      expect(Q[name]("items").toSQLWithBindings(flavor)).toEqual({
        sql: columns,
        bindings: ["items"],
      });
      expect(Q[name]("app.items").toSQLWithBindings(flavor)).toEqual({
        sql: columns.replace("DATABASE()", "?"),
        bindings: ["app", "items"],
      });
    }
  });
  it("renders table and column listings for sqlite", () => {
    const flavor = Q.flavors.sqlite;
    expect(Q.showTables().toSQL(flavor)).toBe(
      "SELECT 'main' AS table_schema, name AS table_name, CASE type WHEN 'view' THEN 'VIEW' ELSE 'BASE TABLE' END AS table_type FROM `main`.`sqlite_master` WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite!_%' ESCAPE '!' ORDER BY name"
    );
    expect(
      Q.showTables({ schema: "app" }).toSQLWithBindings(flavor)
    ).toMatchObject({
      sql: expect.stringContaining("FROM `app`.`sqlite_master`"),
      bindings: ["app"],
    });
    for (const name of ["describeTable", "showColumns"] as const) {
      expect(Q[name]("items").toSQL(flavor)).toContain(
        "FROM pragma_table_xinfo('items', 'main') WHERE hidden <> 1 ORDER BY cid"
      );
      expect(Q[name]("app.items").toSQLWithBindings(flavor)).toMatchObject({
        sql: expect.stringContaining("FROM pragma_table_xinfo(?, ?)"),
        bindings: ["items", "app", "items", "app"],
      });
    }
  });
  it("throws typed errors for every unsupported introspection flavor and operation", () => {
    const unsupported = [
      [Q.flavors.mysql, [Q.showSchemas()]],
      [Q.flavors.sqlite, [Q.showSchemas()]],
      [
        Q.flavors.awsTimestream,
        [
          Q.showSchemas(),
          Q.showTables(),
          Q.describeTable("items"),
          Q.showColumns("items"),
        ],
      ],
    ] as const;
    for (const [flavor, nodes] of unsupported)
      for (const node of nodes) {
        expect(() => node.toSQL(flavor)).toThrow(UnsupportedOperationError);
        try {
          node.toSQL(flavor);
        } catch (e) {
          expect((e as UnsupportedOperationError).code).toBe(
            "unsupported_operation"
          );
        }
      }
  });
  it("exposes plain request data for consumers without execution or registry access", () => {
    expect(Q.showSchemas().toJSON()).toEqual({ type: "show_schemas" });
    expect(Q.showTables({ schema: "app" }).getSchema()).toBe("app");
    expect(Q.describeTable("app.items").getTableName()).toBe("app.items");
    expect(Q.showColumns("items").toJSON()).toEqual({
      type: "show_columns",
      tableName: "items",
    });
    expect(summarize(Q.describeTable("items"))).toMatchObject({
      tables: ["items"],
      kind: "describe_table",
      hasRaw: false,
    });
    expect(ShowSchemas.fromJSON({ type: "show_schemas" })).toBeInstanceOf(
      ShowSchemas
    );
    expect(
      ShowTables.fromJSON({ type: "show_tables", schema: "app" }).getSchema()
    ).toBe("app");
    expect(
      DescribeTable.fromJSON({
        type: "describe_table",
        tableName: "t",
      }).getTableName()
    ).toBe("t");
    expect(
      ShowColumns.fromJSON({
        type: "show_columns",
        tableName: "t",
      }).getTableName()
    ).toBe("t");
  });
  it("rejects introspection identifier injection and unknown builder fields", () => {
    for (const name of [
      'a"; DROP TABLE x;--',
      "*",
      "a.*",
      "a.b.c",
      "a@b",
      "",
    ]) {
      expect(() => Q.showTables({ schema: name })).toThrow(DeserializeError);
      expect(() => Q.describeTable(name)).toThrow(DeserializeError);
      expect(() => Q.showColumns(name)).toThrow(DeserializeError);
    }
    expect(() => Q.showTables({ schema: "a.b" })).toThrow();
    expect(() => Q.showTables({ schema: "app", raw: "sql" } as any)).toThrow();
  });
});
