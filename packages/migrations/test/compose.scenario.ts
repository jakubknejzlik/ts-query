import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { Cond, Q, T } from "@jakub.knejzlik/ts-query";
import {
  composeMigrations,
  migrate,
  migration,
  schemaJson,
  type MigrationPackage,
  type Statement,
} from "../src/index.js";
import { sqlite } from "../src/targets/sqlite.js";

const table = (name: string) => Q.createTable(name).column("id", T.int32(), { primaryKey: true });
/** Hours in the keys give the order, so that a case can put migrations of one package between those of another. */
const step = (hour: number, ...statements: Statement[]) =>
  migration(`20260101${String(hour).padStart(2, "0")}0000_step`, statements);
const shared = { name: "shared", migrations: [step(1, table("states")), step(3, table("orders"))] };
const local = (requires: string[], ...migrations: MigrationPackage["migrations"]) => ({
  name: "local",
  requires,
  migrations,
});

describe("composeMigrations", () => {
  const addState = step(
    4,
    Q.alterTable("orders").addColumn("state_id", T.int32(), { references: { table: "states", column: "id" } })
  );

  it("gives one list in the order of keys, whatever the order of packages", async () => {
    const packages = [shared, local(["shared"], step(2, table("notes")), addState)];
    const list = composeMigrations(packages);
    const keys = [1, 2, 3, 4].map((hour) => step(hour, "-").key);
    expect(list.map((m) => m.key)).toEqual(keys);
    expect(composeMigrations([...packages].reverse())).toEqual(list);
    expect(JSON.parse(schemaJson(list, { allowRaw: false })).tables.map((t: any) => t.name)).toEqual([
      "notes",
      "orders",
      "states",
    ]);
    expect(await migrate(sqlite(new DatabaseSync(":memory:")), list)).toEqual(keys);
  });

  it("refuses a list of packages that does not hold together", () => {
    const empty = (name: string, ...requires: string[]) => ({ name, requires, migrations: [] });
    expect(() => composeMigrations([shared, { ...shared }])).toThrow('Package "shared" is in the list twice');
    expect(() => composeMigrations([shared, shared])).toThrow('Package "shared" is in the list twice');
    expect(() => composeMigrations([empty("local", "shared")])).toThrow(
      '"local" requires "shared", which is not in the list'
    );
    expect(() => composeMigrations([empty("start", "a"), empty("a", "b"), empty("b", "a")])).toThrow("a → b → a");
  });

  it("names both packages when they use the same key", () => {
    expect(() => composeMigrations([shared, local([], step(3, table("notes")))])).toThrow(
      expect.objectContaining({ code: "duplicate", message: expect.stringMatching(/"shared".*"local"/) })
    );
    expect(() => composeMigrations([local([], step(1, table("a")), step(1, table("b")))])).toThrow(/twice$/);
  });

  const byState = Q.select()
    .from("orders")
    .where(Cond.in("id", Q.select().addField("id").from("states")));
  it.each<[string, Statement, string]>([
    ["alterTable", Q.alterTable("orders").addColumn("note", T.string()), "uses table orders"],
    ["createIndex", Q.createIndex("by_id").on("orders").column("id"), "uses table orders"],
    ["dropTable", Q.dropTable("orders"), "uses table orders"],
    ["insert", Q.insert("states").values([{ id: 1 }]), "uses table states"],
    ["a foreign key", table("a").foreignKey(["id"], { table: "states", columns: ["id"] }), "uses table states"],
    ["a subquery", Q.delete("notes").where(Cond.in("id", byState)), "uses table orders"],
    ["createTable", table("orders"), "creates table orders"],
  ])("requires a declared dependency for %s", (_, statement, reason) => {
    const change = step(5, table("notes"), statement);
    expect(() => composeMigrations([shared, local([], change)])).toThrow(
      expect.objectContaining({
        code: "dependency",
        key: change.key,
        message: expect.stringContaining(
          `statement 2: "local" ${reason} of "shared", but does not require that package`
        ),
      })
    );
    expect(composeMigrations([shared, local(["shared"], change)])).toHaveLength(3);
  });

  it("finds the table of an index that is dropped by its name", () => {
    const indexed = {
      ...shared,
      migrations: [step(1, table("states"), Q.createIndex("by_id").on("states").column("id"))],
    };
    const drop = step(2, Q.dropIndex("by_id"));
    expect(() => composeMigrations([indexed, local([], drop)])).toThrow('"local" uses table states of "shared"');
    expect(composeMigrations([indexed, local(["shared"], drop)])).toHaveLength(2);
  });

  it("refuses a migration that runs before the table it needs", () => {
    const early = step(2, Q.alterTable("orders").addColumn("note", T.string()));
    expect(() => composeMigrations([shared, local(["shared"], early)])).toThrow(
      `"local" uses table orders, which "shared" creates later, in ${step(3, "-").key}`
    );
    // Raw SQL may have created it.
    const raw = step(1, "CREATE TABLE orders (id INTEGER)", "DROP TABLE orders");
    const later = { ...shared, migrations: [step(3, table("orders"))] };
    expect(composeMigrations([later, local(["shared"], raw, early)])).toHaveLength(3);
  });

  it("lets a package take over a name that is free again", () => {
    const moved = { ...shared, migrations: [...shared.migrations, step(4, Q.dropTable("orders"))] };
    expect(
      composeMigrations([moved, local([], step(5, table("orders")), step(6, Q.dropTable("orders")))])
    ).toHaveLength(5);
  });
});
