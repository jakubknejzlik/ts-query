import {
  ColumnOptions,
  DeserializeError,
  L,
  Q,
  T,
  UnsupportedOperationError,
} from "./index";

const { duckdb, postgres, sqlite, mysql, awsTimestream } = Q.flavors;
const allow = {
  allowedNodes: ["create_table", "alter_table"],
  allowRaw: false,
};
const users = (options: ColumnOptions = {}) =>
  Q.createTable("users").column("email", T.string({ length: 191 }), {
    collation: "caseInsensitive",
    ...options,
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

describe("Column collation", () => {
  it.each([
    [duckdb, '"', "NOCASE", "C"],
    [postgres, '"', '"case_insensitive"', '"default"'],
    [sqlite, "`", "NOCASE", "BINARY"],
    [mysql, "`", "utf8mb4_0900_as_ci", "utf8mb4_0900_bin"],
  ] as const)(
    "renders both collations",
    (flavor, q, insensitive, sensitive) => {
      for (const [collation, sql] of [
        ["caseInsensitive", insensitive],
        ["caseSensitive", sensitive],
      ] as const) {
        const definition = `${q}email${q} VARCHAR(191) COLLATE ${sql}`;
        expect(
          users({ collation, nullable: false, default: L.string("x") }).toSQL(
            flavor
          )
        ).toBe(
          `CREATE TABLE ${q}users${q} (${definition} NOT NULL DEFAULT 'x')`
        );
        expect(
          Q.alterTable("users")
            .addColumn("email", T.string({ length: 191 }), { collation })
            .toSQL(flavor)
        ).toBe(`ALTER TABLE ${q}users${q} ADD COLUMN ${definition}`);
      }
    }
  );
  it("leaves SQL and payloads unchanged when it is not used", () => {
    const table = Q.createTable("t").column("a", T.string());
    expect(table.toSQL(mysql)).toBe("CREATE TABLE `t` (`a` TEXT)");
    expect(table.serialize()).not.toContain("collation");
  });
  it("round-trips and rejects unknown values", () => {
    for (const node of [
      users(),
      Q.alterTable("users").addColumn("a", T.string(), {
        collation: "caseSensitive",
      }),
    ])
      for (const compress of [false, true])
        for (const version of [undefined, 1] as const)
          expect(
            Q.deserialize(node.serialize({ compress, version }), allow)
          ).toEqual(node);
    for (const collation of ["NOCASE", "x; DROP TABLE t", "", null, 1, {}]) {
      expect(() => users({ collation } as any)).toThrow(DeserializeError);
      const wire = JSON.parse(users().serialize());
      wire.columns[0].options.collation = collation;
      expect(() => Q.deserialize(JSON.stringify(wire), allow)).toThrow(
        DeserializeError
      );
    }
    expect(() =>
      Q.createTable("t").column("a", T.int32(), {
        collation: "caseInsensitive",
      })
    ).toThrow(DeserializeError);
  });
  it("refuses case-insensitive keys on DuckDB, which would not enforce them", () => {
    unsupported(
      () => users({ primaryKey: true }).toSQL(duckdb),
      "primaryKey.caseInsensitive"
    );
    unsupported(
      () => users().primaryKey(["email"]).toSQL(duckdb),
      "primaryKey.caseInsensitive"
    );
    unsupported(
      () => users().unique(["email"]).toSQL(duckdb),
      "unique.caseInsensitive"
    );
    unsupported(
      () =>
        users()
          .foreignKey(["email"], { table: "a", columns: ["email"] })
          .toSQL(duckdb),
      "foreignKey.caseInsensitive"
    );
    users({ collation: "caseSensitive" }).unique(["email"]).toSQL(duckdb);
    users().column("a", T.int32()).unique(["a"]).toSQL(duckdb);
  });
  it("lists collations only where the database reports them", () => {
    const node = Q.showCollations("app.users");
    expect(node.getTableNames()).toEqual(["app.users"]);
    for (const flavor of [duckdb, awsTimestream])
      unsupported(() => node.toSQL(flavor), "show_collations");
    expect(node.toSQL(mysql)).toBe(
      'SELECT column_name AS column_name, collation_name AS collation_name, RIGHT(collation_name, 3) = \'_ci\' AS is_case_insensitive FROM information_schema.columns WHERE collation_name IS NOT NULL AND table_schema = "app" AND table_name = "users" ORDER BY ordinal_position'
    );
    expect(Q.showCollations("users").toSQL(mysql)).toContain(
      "table_schema = DATABASE()"
    );
    expect(() => Q.showCollations("a'b")).toThrow(DeserializeError);
  });
});
