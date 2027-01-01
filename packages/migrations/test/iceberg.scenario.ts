import { afterAll, afterEach, describe, expect, it } from "vitest";
import { Cond, L, Q, T } from "@jakub.knejzlik/ts-query";
import { DuckDBInstance } from "@duckdb/node-api";
import { icebergServer, type Failure } from "./databases.js";
import { baseline, migrate, migration, verify, type Migration } from "../src/index.js";
import { iceberg } from "../src/targets/iceberg.js";

const orders = migration("20260101090000_create_orders", [
  Q.createTable("orders").column("id", T.int32(), { nullable: false }).column("total", T.int32()).column("note", T.string({ length: 50 })),
]);
const customers = migration("20260102090000_create_customers", [
  "CREATE TABLE customers (id INTEGER, created DATE) PARTITIONED BY (month(created))",
]);
const firstOrders = migration("20260103090000_first_orders", [
  Q.insert("orders").values([
    { id: 1, total: 10, note: "a" },
    { id: 2, total: 20, note: "b" },
  ]),
]);
const currency = migration("20260104090000_order_currency", [
  Q.alterTable("orders").addColumn("currency", T.string()),
  Q.update("orders").set({ currency: Q.value("CZK") }),
  Q.alterTable("orders").alterColumn("total", T.int64(), { nullable: true }),
  Q.insert("orders").values([{ id: 3, total: 30, note: "c", currency: "EUR" }]),
]);
const drop = migration("20260105090000_drop_customers", [Q.dropTable("customers")]);
const all = [orders, customers, firstOrders, currency, drop];
const keys = (list: readonly Migration[]) => list.map((m) => m.key);

describe.skipIf(!process.env.DATABASES)("Iceberg", async () => {
  const server = process.env.DATABASES ? await icebergServer() : undefined!;
  type Connection = Awaited<ReturnType<typeof server.connect>>;
  afterEach(() => server.fail());
  afterAll(() => server?.stop());

  const connect = () => server.connect(server.namespace());
  const rows = (db: Connection) => db.query("SELECT id, total::INTEGER AS total, note, currency FROM orders ORDER BY id");
  const finalRows = [
    { id: 1, total: 10, note: "a", currency: "CZK" },
    { id: 2, total: 20, note: "b", currency: "CZK" },
    { id: 3, total: 30, note: "c", currency: "EUR" },
  ];
  const finalSchema = ['"currency" string', '"id" int NOT NULL', '"note" string', '"total" long', "format 2"];
  const schema = async (db: Connection) => (await db.readSchema()).map(({ table, item }) => `${table}: ${item}`);

  it("builds the tables and runs each migration once", async () => {
    const db = await connect();
    expect(await migrate(db, [orders, customers])).toEqual(keys([orders, customers]));
    expect(await schema(db)).toEqual([
      ...['"created" date', '"id" int', "PARTITIONED BY (month created)", "format 2"].map((item) => `customers: ${item}`),
      ...['"id" int NOT NULL', '"note" string', '"total" int', "format 2"].map((item) => `orders: ${item}`),
    ]);
    expect(await migrate(db, all)).toEqual(keys([firstOrders, currency, drop]));
    expect(await migrate(db, all)).toEqual([]);
    expect(await rows(db)).toEqual(finalRows);
    expect(await schema(db)).toEqual(finalSchema.map((item) => `orders: ${item}`));
  });

  // A crash after a request leaves the same as a crash before the next one, so `lost` matters only when the run goes on.
  const failures: Omit<Failure, "at">[] = [
    { request: "refused", forever: true },
    { request: "lost", forever: false },
  ];
  it.each(failures)("finishes after any request is $request (forever: $forever)", { timeout: 120_000 }, async (failure) => {
    // One migration of each kind.
    const list = [orders, migration(firstOrders.key, [...firstOrders.statements, ...currency.statements]), drop];
    let at = 0;
    for (let failed = true; failed; ) {
      at++;
      const namespace = server.namespace();
      const first = await server.connect(namespace);
      await first.query("CREATE TABLE customers (id INTEGER)");
      server.fail({ ...failure, at });
      await migrate(first, list).catch(() => {});
      failed = server.changes() >= at;
      server.fail();
      // A new process, as after a crash, and nobody has repaired anything.
      const db = await server.connect(namespace);
      await migrate(db, list);
      expect(await rows(db), `request ${at}`).toEqual(finalRows);
      expect(await schema(db), `request ${at}`).toEqual(finalSchema.map((item) => `orders: ${item}`));
      expect((await db.readLedger()).map((row) => row.name)).toEqual(keys(list));
    }
    // The ledger, and three commits for each migration.
    expect(at).toBeGreaterThan(10);
  });

  it("lets several runs start at once", { timeout: 60_000 }, async () => {
    const namespace = server.namespace();
    const runs = await Promise.all([1, 2, 3].map(() => server.connect(namespace)));
    const changes = all.filter((m) => m !== drop);
    const applied = await Promise.all(runs.map((db) => migrate(db, changes)));
    expect([...new Set(applied.flat())].sort()).toEqual(keys(changes));
    expect(await rows(runs[0]!)).toEqual(finalRows);
  });

  it("does not repeat a migration in a run that started long ago", async () => {
    const namespace = server.namespace();
    const [slow, fast] = [await server.connect(namespace), await server.connect(namespace)];
    await migrate(slow, [orders]);
    const readLedger = slow.readLedger;
    let first = true;
    const stale = {
      ...slow,
      async readLedger() {
        const ledger = await readLedger();
        if (first) await migrate(fast, all);
        first = false;
        return ledger;
      },
    };
    expect(await migrate(stale, all)).toEqual([]);
    expect(await rows(fast)).toEqual(finalRows);
  });

  it("changes a table while an application writes to it", async () => {
    const namespace = server.namespace();
    const [db, application] = [await server.connect(namespace), await server.connect(namespace)];
    await migrate(db, [orders]);
    let writing = true;
    const writes = (async () => {
      let count = 0;
      while (writing) {
        // An insert that meets the new column fails and the application has to repeat it.
        await application.query(`INSERT INTO orders (id, note) VALUES (${count + 10}, 'app')`).then(
          () => count++,
          () => {}
        );
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      return count;
    })();
    await migrate(db, [orders, firstOrders, currency]).finally(() => (writing = false));
    const count = await writes;
    expect(count).toBeGreaterThan(0);
    const fresh = await server.connect(namespace);
    expect(await fresh.query("SELECT count(*)::INTEGER AS n FROM orders WHERE note = 'app'")).toEqual([{ n: count }]);
    expect((await rows(fresh)).filter((row) => row.note !== "app")).toEqual(finalRows);
  });

  it("runs a migration again after it was fixed", async () => {
    const db = await connect();
    await migrate(db, [orders]);
    const broken = migration("20260103090000_first_orders", ["INSERT INTO orders (nothing) VALUES (1)"]);
    await expect(migrate(db, [orders, broken])).rejects.toMatchObject({ code: "failed" });
    expect(await migrate(db, [orders, firstOrders])).toEqual(keys([firstOrders]));
  });

  it("notices a migration edited after its change was committed", async () => {
    const db = await connect();
    await migrate(db, [orders]);
    // start, change, and then the row after the change
    server.fail({ at: 3, request: "refused", forever: true });
    await expect(migrate(db, [orders, firstOrders])).rejects.toMatchObject({ code: "failed" });
    server.fail();
    const edited = migration(firstOrders.key, [Q.insert("orders").values([{ id: 9 }])]);
    await expect(migrate(db, [orders, edited])).rejects.toMatchObject({ code: "changed" });
  });

  it("skips what IF EXISTS and IF NOT EXISTS skip", async () => {
    const db = await connect();
    await db.query("CREATE TABLE old (id INTEGER)");
    const list = [
      migration("20260101090000_old", [Q.createTable("old").ifNotExists().column("other", T.int32())]),
      migration("20260102090000_gone", [Q.dropTable("gone").ifExists()]),
      migration("20260103090000_gone", [Q.alterTable("gone").ifExists().addColumn("a", T.int32())]),
    ];
    expect(await migrate(db, list)).toEqual(keys(list));
    expect(await migrate(db, list)).toEqual([]);
    expect(await schema(db)).toEqual(['old: "id" int', "old: format 2"]);
  });

  it("creates tables in format 3 with default values", async () => {
    const db = await server.connect(server.namespace(), { formatVersion: 3 });
    await migrate(db, [
      migration("20260101090000_create", [Q.createTable("t").column("id", T.int32(), { default: L.number(1) })]),
      migration("20260102090000_partitioned", ["CREATE TABLE p (id INTEGER) PARTITIONED BY (bucket(4, id)) WITH ('write.parquet.compression-codec' = 'snappy');"]),
      migration("20260103090000_add", [Q.alterTable("t").addColumn("b", T.string(), { default: L.string("x") })]),
      migration("20260104090000_alter", [Q.alterTable("t").alterColumn("b", T.string(), { nullable: true, default: L.string("y") })]),
    ]);
    expect(await schema(db)).toEqual([
      'p: "id" int', "p: PARTITIONED BY (bucket[4] id)", "p: format 3",
      't: "b" string DEFAULT "y"', 't: "id" int DEFAULT 1', "t: format 3",
    ]);
    expect(await db.query("SELECT value FROM iceberg_table_properties(p) WHERE key = 'write.parquet.compression-codec'")).toEqual([{ value: "snappy" }]);
  });

  it("records a baseline and compares both ways in verify", async () => {
    const db = await connect();
    await expect(baseline(db, [orders])).rejects.toMatchObject({ code: "empty" });
    await db.query("CREATE TABLE orders (id INTEGER NOT NULL, total INTEGER, note VARCHAR)");
    await baseline(db, [orders]);
    expect(await migrate(db, all)).toEqual(keys(all.slice(1)));
    await verify({ create: connect, base: [orders, firstOrders], migrations: all });
    const late = (time: string, type: ReturnType<typeof T.int32>) =>
      migration(`2026010${time}090000_x`, [Q.alterTable("orders").ifExists().alterColumn("total", type, { nullable: true })]);
    // From zero the type is changed before the table exists.
    await expect(
      verify({ create: connect, base: [{ ...orders, key: "20260102080000_orders" }], migrations: [{ ...orders, key: "20260102080000_orders" }, late("1", T.int64())] })
    ).rejects.toThrow('orders: definition "total" long');
  });
});

describe("Iceberg without a catalog", () => {
  const refuses = (statements: any[], options?: Parameters<typeof iceberg>[1]) =>
    expect(() => iceberg(undefined!, options).prepare!(migration("20260101090000_x", statements))());
  const table = () => Q.createTable("t");

  it.each([
    [[table().column("id", T.int32(), { primaryKey: true })], "primary key"],
    [[table().column("id", T.int32()).primaryKey(["id"])], "primary keys"],
    [[table().column("id", T.int32()).unique(["id"])], "unique"],
    [[table().column("id", T.int32()).foreignKey(["id"], { table: "x", columns: ["id"] })], "foreign keys"],
    [[table().column("id", T.int32()).check(Cond.greaterThan("id", 1))], "CHECK"],
    [[table().column("id", T.int32()).column("b", T.int32(), { generated: { as: "id", storage: "virtual" } })], "generated"],
    [[table().column("name", T.string(), { collation: "caseInsensitive" })], "collation"],
    [[table().column("data", T.json())], "Use `T.string()`"],
    [[table().column("id", T.int32(), { default: L.number(1) })], "formatVersion: 3"],
    [[Q.createIndex("i").on("t").column("id")], "indexes"],
    [["CREATE UNIQUE INDEX i ON t (id)"], "It cannot run: CREATE UNIQUE INDEX"],
    [["CREATE VIEW v AS SELECT 1"], "It cannot run: CREATE VIEW"],
    [["CREATE OR REPLACE TABLE t (id INTEGER)"], "It cannot run"],
    [["CREATE TABLE t AS SELECT 1 AS id"], "CREATE TABLE ... AS"],
    [["CREATE TABLE t (id) AS SELECT 1"], "CREATE TABLE ... AS"],
    [["DELETE FROM lake.a.t"], "without the catalog"],
    [[Q.alterTable("t").addColumn("b", T.int32(), { nullable: false })], "NOT NULL"],
    [[Q.alterTable("a").dropColumn("x"), Q.alterTable("b").dropColumn("x")], 'changes of "a" and "b" into separate'],
    [[table().column("id", T.int32()), Q.insert("t").values([{ id: 1 }])], "only statement"],
  ])("refuses %j", (statements, message) => refuses(statements).toThrow(message));

  it("finds the one table of a migration however it is written", () => {
    refuses(['insert into "T" values (1)', "/* x */ UPDATE t SET a = 1", "delete from t", "TRUNCATE t", Q.truncateTable("t")]).not.toThrow();
  });

  it("refuses a database that is not Iceberg", async () => {
    const instance = await DuckDBInstance.create(":memory:");
    const connection = await instance.connect();
    await expect(migrate(iceberg(connection), [orders])).rejects.toThrow("Run USE catalog.namespace");
    connection.closeSync();
    instance.closeSync();
  });
});
