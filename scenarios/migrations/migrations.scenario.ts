import { readdirSync } from "node:fs";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { Cond, L, Q, T } from "../../src/index";
import { d1, mysqlServer, postgres, sqlite, type Connection, type Database, type Server } from "./databases";
import { migrations as example } from "./example";
import { checksum, migrate, migration, render, type Migration } from "./migrate";

// `npm test` needs nothing installed, `npm run test:databases` adds the servers from compose.yaml.
const servers = [sqlite, d1(), ...(process.env.DATABASES ? [postgres(), mysqlServer()] : [])];

describe.each(servers)("$name", (server: Server) => {
  const { flavor } = server;
  const databases: Database[] = [];
  let db: Connection;
  let database: Database;

  const newDatabase = async () => {
    const created = await server.create();
    databases.push(created);
    return created;
  };
  const schema = (connection: Connection) => connection.query(server.schemaSQL);
  const tables = async (connection: Connection) => [...new Set((await schema(connection)).map((row) => row.table))];
  const ledger = async (connection: Connection) => (await connection.readLedger()).map((row) => row.name);

  const customers = migration("20260101090000_create_customers", [
    Q.createTable("customers")
      .column("id", T.int32(), { primaryKey: true })
      .column("email", T.string({ length: 191 }), { nullable: false }),
  ]);
  const orders = migration("20260102090000_create_orders", [
    Q.createTable("orders").column("id", T.int32(), { primaryKey: true }),
  ]);
  const addColumn = (key: string, table: string, name: string) =>
    migration(key, [Q.alterTable(table).addColumn(name, T.int32(), { nullable: false, default: L.number(0) })]);
  const main = [customers, orders];
  // Two branches start from the same main. A is older, but B is merged and deployed first.
  const branchA = addColumn("20260103090000_add_customer_points", "customers", "points");
  const branchB = addColumn("20260104090000_add_order_total", "orders", "total");

  beforeEach(async () => {
    database = await newDatabase();
    db = await database.connect();
  });
  afterEach(async () => {
    for (const created of databases.splice(0)) await created.drop();
  });
  afterAll(() => server.stop());

  it("builds the database from zero in key order", async () => {
    expect(await migrate(db, [branchB, orders, branchA, customers])).toEqual(
      [customers, orders, branchA, branchB].map((m) => m.key)
    );
    expect(await tables(db)).toEqual(["customers", "orders"]);
    expect(await db.readLedger()).toEqual(
      [customers, orders, branchA, branchB].map((m) => ({
        name: m.key,
        checksum: checksum(m),
        applied_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
      }))
    );
  });

  it("runs the example project", async () => {
    await migrate(db, example);
    expect(await db.query("SELECT id, email FROM customers")).toEqual([{ id: 1, email: "first@example.com" }]);
  });

  it("does nothing on the second run", async () => {
    await migrate(db, main);
    const before = await db.readLedger();
    expect(await migrate(db, main)).toEqual([]);
    expect(await db.readLedger()).toEqual(before);
  });

  it("applies a migration that was merged late, although a newer one already ran", async () => {
    await migrate(db, main);
    await migrate(db, [...main, branchB]);
    expect(await migrate(db, [...main, branchA, branchB])).toEqual([branchA.key]);

    const fromZero = await (await newDatabase()).connect();
    await migrate(fromZero, [...main, branchA, branchB]);
    expect(await schema(db)).toEqual(await schema(fromZero));
  });

  it("reveals branches whose result depends on the order", async () => {
    // Both branches add the same table. IF NOT EXISTS hides the conflict instead of failing.
    const tags = (key: string, extra: string) =>
      migration(key, [
        Q.createTable("tags").ifNotExists().column("id", T.int32(), { primaryKey: true }).column(extra, T.string()),
      ]);
    const a = tags("20260103090000_create_tags", "label");
    const b = tags("20260104090000_create_tags", "color");
    await migrate(db, [...main, b]);
    await migrate(db, [...main, a, b]);

    const fromZero = await (await newDatabase()).connect();
    await migrate(fromZero, [...main, a, b]);
    expect(await schema(db)).not.toEqual(await schema(fromZero));
  });

  it("does not mistake a new rendering of ts-query for an edited migration", async () => {
    await migrate(db, main);
    const upgraded = main.map(({ key, statements }) => ({
      key,
      statements: statements.map((s) => (typeof s === "string" ? s : { toJSON: () => s.toJSON(), toSQL: () => "changed" })),
    }));
    expect(await migrate(db, upgraded)).toEqual([]);
  });

  it("stops before any change when a definition cannot be rendered", async () => {
    const invalid = migration("20260105090000_index_without_columns", [Q.createIndex("nothing").on("orders")]);
    await expect(migrate(db, [...main, invalid])).rejects.toThrow("requires columns");
    expect(await ledger(db)).toEqual([]);
  });

  it("stops before any change when an applied migration was edited", async () => {
    await migrate(db, main);
    const edited = migration(orders.key, [
      Q.createTable("orders").column("id", T.int64(), { primaryKey: true }),
    ]);
    await expect(migrate(db, [customers, edited, branchA])).rejects.toMatchObject({
      code: "changed",
      key: orders.key,
    });
    expect(await ledger(db)).toEqual(main.map((m) => m.key));
  });

  it("stops before any change when an applied migration is missing", async () => {
    await migrate(db, main);
    await expect(migrate(db, [customers, branchA])).rejects.toMatchObject({
      code: "missing",
      key: orders.key,
    });
    expect(await ledger(db)).toEqual(main.map((m) => m.key));
  });

  it("stops at data that an empty database does not have, and continues after a fix", async () => {
    const unique = migration("20260105090000_unique_email", [
      Q.createIndex("customers_email").on("customers").column("email").unique(),
    ]);
    // The build from zero passes, because the table is empty.
    const empty = await (await newDatabase()).connect();
    await migrate(empty, [...main, unique]);

    await migrate(db, main);
    const before = await schema(db);
    for (const id of [1, 2])
      await db.query(Q.insert("customers").values([{ id, email: "a@example.com" }]).toSQL(flavor));
    await expect(migrate(db, [...main, unique])).rejects.toMatchObject({ code: "failed", key: unique.key });
    expect(await schema(db)).toEqual(before);
    expect(await ledger(db)).toEqual(main.map((m) => m.key));

    // The fix gets an earlier key than the migration it unblocks.
    const fix = migration("20260104120000_remove_duplicate_customers", [
      Q.delete("customers").where(Cond.equal("id", 2)),
    ]);
    expect(await migrate(db, [...main, fix, unique])).toEqual([fix.key, unique.key]);
  });

  it("leaves nothing behind when custom SQL that changes only data fails in the middle", async () => {
    await migrate(db, main);
    const seed = migration("20260105090000_seed_customers", [
      Q.insert("customers").values([{ id: 1, email: "first" }]),
      "INSERT INTO customers (id, email) VALUES (1, 'duplicate; id')",
    ]);
    await expect(migrate(db, [...main, seed])).rejects.toMatchObject({ code: "failed" });
    expect(await db.query("SELECT id FROM customers")).toEqual([]);
    expect(await ledger(db)).toEqual(main.map((m) => m.key));
  });

  it("applies every migration once when two runners start together", async () => {
    const other = await database.connect();
    const all = [...main, branchA, branchB];
    const applied = await Promise.all([migrate(db, all), migrate(other, all)]);
    expect(applied.flat().sort()).toEqual(all.map((m) => m.key));
    expect(await ledger(db)).toEqual(all.map((m) => m.key));
  });

  const half = migration("20260105090000_two_schema_changes", [
    Q.createTable("invoices").column("id", T.int32(), { primaryKey: true }),
    Q.alterTable("nowhere").addColumn("x", T.int32()),
  ]);

  if (server.name !== "MySQL")
    it("rolls back the schema when a migration fails in the middle", async () => {
      await migrate(db, main);
      await expect(migrate(db, [...main, half])).rejects.toMatchObject({ code: "failed" });
      expect(await tables(db)).toEqual(["customers", "orders"]);
      expect(await ledger(db)).toEqual(main.map((m) => m.key));
    });

  if (server.name === "MySQL") {
    it("keeps the first schema change after a rollback, which is why a migration has only one", async () => {
      await db.query("START TRANSACTION");
      await db.query("CREATE TABLE invoices (id INT PRIMARY KEY)");
      await db.query("ROLLBACK");
      expect(await tables(db)).toEqual(["invoices"]);
    });

    it("refuses two schema changes in one migration", async () => {
      await migrate(db, main);
      await expect(migrate(db, [...main, half])).rejects.toThrow("must be the only statement");
      expect(await tables(db)).toEqual(["customers", "orders"]);
      expect(await ledger(db)).toEqual(main.map((m) => m.key));
    });

    it("stops after a lost connection until a person checks what happened", async () => {
      await migrate(db, main);
      // An open transaction that read the table makes ALTER TABLE wait, so it can be killed.
      const reader = await database.connect();
      await reader.query("START TRANSACTION");
      await reader.query("SELECT * FROM customers");
      const [{ id }] = await db.query("SELECT CONNECTION_ID() AS id");
      const run = migrate(db, [...main, branchA]).catch((error) => error);
      await expect
        .poll(() => reader.query(`SELECT state FROM performance_schema.processlist WHERE id = ${id}`))
        .toEqual([{ state: "Waiting for table metadata lock" }]);
      await reader.query(`KILL ${id}`);
      expect(await run).toMatchObject({ code: "failed", key: branchA.key });
      await reader.query("COMMIT");

      const next = await database.connect();
      await expect(migrate(next, [...main, branchA])).rejects.toMatchObject({
        code: "unfinished",
        key: branchA.key,
      });

      // The column is not there, so the row is removed and the migration runs again.
      expect((await schema(next)).filter((row) => String(row.item).startsWith("points"))).toEqual([]);
      await next.query(`DELETE FROM _migrations WHERE name = '${branchA.key}'`);
      expect(await migrate(next, [...main, branchA])).toEqual([branchA.key]);
    });
  }

  if (server.name === "SQLite" || server.name === "D1")
    describe("table rebuild", () => {
      const parent = (onDelete: string) =>
        migration("20260102100000_create_notes", [
          `CREATE TABLE notes (id INTEGER PRIMARY KEY, customer_id INTEGER REFERENCES customers (id) ${onDelete})`,
          "INSERT INTO customers (id, email) VALUES (1, 'a@example.com')",
          "INSERT INTO notes (id, customer_id) VALUES (10, 1)",
        ]);
      // Makes email nullable, which SQLite cannot do with ALTER TABLE.
      const rebuild = [
        "PRAGMA defer_foreign_keys = ON",
        "CREATE TABLE customers_copy AS SELECT * FROM customers",
        "DROP TABLE customers",
        "CREATE TABLE customers (id INTEGER PRIMARY KEY, email TEXT)",
        "INSERT INTO customers (id, email) SELECT id, email FROM customers_copy",
        "DROP TABLE customers_copy",
      ];
      const guard = [
        "CREATE TABLE rebuild_guard (tables TEXT CONSTRAINT rebuild_would_change_referencing_rows CHECK (tables IS NULL))",
        `INSERT INTO rebuild_guard
           SELECT group_concat(m.name) FROM sqlite_master m JOIN pragma_foreign_key_list(m.name) f
           WHERE m.type = 'table' AND m.name NOT LIKE '\\_cf\\_%' ESCAPE '\\'
             AND lower(f."table") = 'customers' AND f.on_delete IN ('CASCADE', 'SET NULL', 'SET DEFAULT')`,
        "DROP TABLE rebuild_guard",
      ];
      const key = "20260105090000_nullable_email";
      const notes = () => db.query("SELECT id, customer_id FROM notes");

      it.each([
        ["ON DELETE CASCADE", []],
        ["ON DELETE SET NULL", [{ id: 10, customer_id: null }]],
      ])("loses data without an error when a table refers to it with %s", async (action, left) => {
        await migrate(db, [customers, parent(action), migration(key, [...rebuild])]);
        expect(await notes()).toEqual(left);
      });

      it.each(["ON DELETE CASCADE", "ON DELETE SET NULL"])("is refused by the guard with %s", async (action) => {
        await migrate(db, [customers, parent(action)]);
        await expect(migrate(db, [customers, parent(action), migration(key, [...guard, ...rebuild])])).rejects.toThrow(
          "rebuild_would_change_referencing_rows"
        );
        expect(await notes()).toEqual([{ id: 10, customer_id: 1 }]);
      });

      it("keeps the data when the reference has no action", async () => {
        await migrate(db, [customers, parent(""), migration(key, [...guard, ...rebuild])]);
        expect(await notes()).toEqual([{ id: 10, customer_id: 1 }]);
        expect(await db.query("PRAGMA foreign_key_check")).toEqual([]);
      });
    });
});

describe("definitions", () => {
  it("lists every file of the example", () => {
    const files = readdirSync(new URL("./example", import.meta.url)).filter((name) => name !== "index.ts");
    expect(example.map((m) => `${m.key}.ts`).sort()).toEqual(files.sort());
  });

  it("refuses two migrations with the same key", async () => {
    await expect(migrate(null, [example[0], { ...example[0] }])).rejects.toMatchObject({ code: "duplicate" });
  });

  // These checksums are stored in the databases of the projects. When this test fails, the JSON of a
  // builder changed, and every project would stop with "changed". Fix the builder, not the test.
  it("keeps the checksum of every kind of statement", () => {
    const statements = {
      createTable: Q.createTable("customers")
        .column("id", T.int32(), { primaryKey: true })
        .column("email", T.string(), { nullable: false }),
      addColumn: Q.alterTable("customers").addColumn("points", T.int32(), { nullable: false, default: L.number(0) }),
      dropTable: Q.dropTable("customers"),
      createIndex: Q.createIndex("customers_email").on("customers").column("email").unique(),
      insert: Q.insert("customers").values([{ id: 1, email: "a@example.com" }]),
      update: Q.update("customers").set({ points: 1 }).where(Cond.equal("id", 1)),
      delete: Q.delete("customers").where(Cond.equal("id", 1)),
      custom: "SELECT 1",
    };
    expect(
      Object.fromEntries(
        Object.entries(statements).map(([name, s]) => [name, checksum(migration("20260101000000_x", [s])).slice(0, 16)])
      )
    ).toMatchInlineSnapshot(`
      {
        "addColumn": "410ce449cf1457f0",
        "createIndex": "c49f3e054dbd70f7",
        "createTable": "b947ce5f784e29dc",
        "custom": "a1879c30e1b528c8",
        "delete": "ff0d8cb2edca7bea",
        "dropTable": "0f58abddbb5d5b43",
        "insert": "3160058be7d4e963",
        "update": "4daca1553dfcb441",
      }
    `);
  });

  it("shows the SQL of a migration for a review", () => {
    expect(render(example[2], Q.flavors.sqlite)).toEqual([
      "CREATE INDEX `orders_customer` ON `orders` (`customer_id`)",
    ]);
  });
});
