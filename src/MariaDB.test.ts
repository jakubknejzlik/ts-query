import { Cond, Fn, Q, T, UnsupportedOperationError } from "./index";

// The SQL runs on MariaDB in packages/studio/test/databases.
const { mysql, mariadb } = Q.flavors;
const text = T.string({ length: 20 });
const alter = Q.alterTable("orders");

describe("MariaDB flavor", () => {
  it("renders queries as MySQL does", () => {
    const query = Q.select()
      .addField(Fn.concat("a", "b"), "c")
      .from("orders")
      .where(Cond.like("a", 'x\\"%'))
      .limit(5);
    expect(query.toSQL(mariadb)).toBe(query.toSQL(mysql));
    expect(query.toSQLWithBindings(mariadb)).toEqual(
      query.toSQLWithBindings(mysql)
    );
  });

  it("drops a check as a constraint, and a foreign key as MySQL does", () => {
    expect(alter.dropCheck("c").toSQL(mariadb)).toBe(
      "ALTER TABLE `orders` DROP CONSTRAINT `c`"
    );
    expect(alter.dropCheck("c").toSQL(mysql)).toBe(
      "ALTER TABLE `orders` DROP CHECK `c`"
    );
    expect(alter.dropForeignKey("f").toSQL(mariadb)).toBe(
      "ALTER TABLE `orders` DROP FOREIGN KEY `f`"
    );
  });

  it("uses collations that MariaDB has since 10.10", () => {
    expect(
      Q.createTable("t")
        .column("a", text, { collation: "caseInsensitive" })
        .column("b", text, { collation: "caseSensitive" })
        .toSQL(mariadb)
    ).toBe(
      "CREATE TABLE `t` (`a` VARCHAR(20) COLLATE utf8mb4_uca1400_nopad_as_ci, `b` VARCHAR(20) COLLATE utf8mb4_nopad_bin)"
    );
  });

  it("refuses NOT NULL and a primary key on a generated column", () => {
    const generated = { as: Fn.concat("a", "a"), storage: "stored" } as const;
    const add = (nullable?: boolean) =>
      alter.addColumn("g", text, {
        generated,
        ...(nullable === undefined ? {} : { nullable }),
      });
    // MariaDB refuses the keyword NULL as well, but nothing changes without it.
    expect(add(true).toSQL(mariadb)).toBe(add().toSQL(mariadb));
    expect(() => add(false).toSQL(mariadb)).toThrow(UnsupportedOperationError);
    expect(() => add(false).toSQL(mariadb)).toThrow("Cond.isNotNull");
    expect(() =>
      Q.createTable("t")
        .column("a", text)
        .column("g", text, { generated })
        .primaryKey(["g"])
        .toSQL(mariadb)
    ).toThrow("primaryKey.generated.stored");
  });

  it("lists indexes without the columns that only MySQL has", () => {
    const sql = Q.showIndexes("t").toSQL(mariadb);
    expect(sql).not.toMatch(/expression|is_visible|SET_VAR/);
    expect(sql).toContain("ignored");
  });

  it("binds every name of an introspection query", () => {
    for (const node of [
      Q.describeTable("s.t"),
      Q.showCollations("s.t"),
      Q.showChecks("s.t"),
      Q.showIndexes("s.t"),
    ]) {
      const { sql, bindings } = node.toSQLWithBindings(mariadb);
      expect(bindings).toHaveLength(sql.split("?").length - 1);
      expect(new Set(bindings)).toEqual(new Set(["s", "t"]));
    }
  });
});
