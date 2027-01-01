import { readdirSync } from "node:fs";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { Cond, L, Q, T } from "@jakub.knejzlik/ts-query";
import { d1Server, duckdbServer, mysqlServer, postgresServer, sqliteServer, type Connection, type Database, type Server } from "./databases.js";
import { migrations as example } from "./example/index.js";
import { baseline, migrate, migration, render, verify, type Migration } from "../src/index.js";
import { checksum } from "../src/migration.js";
import { duckdb } from "../src/targets/duckdb.js";
import { definitions } from "../src/targets/sqlite-common.js";

// `npm test` needs nothing installed, `npm run test:databases` adds the servers from compose.yaml.
const servers = [sqliteServer, duckdbServer, d1Server(), ...(process.env.DATABASES ? [postgresServer(), mysqlServer()] : [])];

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
  const schema = (connection: Connection) => connection.readSchema();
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
      await Promise.all(
        [customers, orders, branchA, branchB].map(async (m) => ({
          name: m.key,
          checksum: await checksum(m),
          applied_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
        }))
      )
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

  const create = async () => (await newDatabase()).connect();

  it("applies a migration that was merged late, although a newer one already ran", async () => {
    await migrate(db, main);
    await migrate(db, [...main, branchB]);
    expect(await migrate(db, [...main, branchA, branchB])).toEqual([branchA.key]);
    await verify({ create, base: [...main, branchB], migrations: [...main, branchA, branchB] });
  });

  it("verify reports branches whose result depends on the order", async () => {
    // Both branches add the same table. IF NOT EXISTS hides the conflict instead of failing.
    const tags = (key: string, extra: string) =>
      migration(key, [
        Q.createTable("tags").ifNotExists().column("id", T.int32(), { primaryKey: true }).column(extra, T.string()),
      ]);
    const a = tags("20260103090000_create_tags", "label");
    const b = tags("20260104090000_create_tags", "color");
    await expect(verify({ create, base: [...main, b], migrations: [...main, a, b] })).rejects.toThrow(
      /only after main: {2}tags: \w+ [`"]?color.*\n.*only from zero: {3}tags: \w+ [`"]?label/
    );
  });

  const id = { primaryKey: true };
  const table = (columns: string) => `CREATE TABLE IF NOT EXISTS t (id INT PRIMARY KEY, ${columns})`;
  const collation = { SQLite: "NOCASE", D1: "NOCASE", PostgreSQL: '"C"', MySQL: "utf8mb4_bin", DuckDB: "NOCASE" }[server.name];
  const differences: Record<string, (first: boolean) => Migration["statements"][number]> = {
    default: (first) =>
      Q.createTable("t").ifNotExists().column("id", T.int32(), id).column("n", T.int32(), { default: L.number(first ? 1 : 2) }),
    unique: (first) => {
      const created = Q.createTable("t").ifNotExists().column("id", T.int32(), id).column("n", T.int32());
      return first ? created.unique(["n"]) : created;
    },
    "foreign key": (first) => {
      // DuckDB has no names and no actions, so there the key itself is the difference.
      if (server.name === "DuckDB") return table(`n INT${first ? " REFERENCES orders (id)" : ""}`);
      return Q.createTable("t")
        .ifNotExists()
        .column("id", T.int32(), id)
        .foreignKey(["id"], { table: "orders", columns: ["id"], name: "t_fk", ...(first && { onDelete: "CASCADE" }) });
    },
    // DuckDB has no automatic IDs.
    ...(server.name !== "DuckDB" && {
      "automatic ID": (first: boolean) =>
        Q.createTable("t").ifNotExists().column("id", T.int32(), { primaryKey: true, autoIncrement: first }),
    }),
    collation: (first) => table(`n VARCHAR(10)${first ? ` COLLATE ${collation}` : ""}`),
    "generated column": (first) =>
      table(`n INT GENERATED ALWAYS AS (id + ${first ? 1 : 2}) ${server.name === "DuckDB" ? "VIRTUAL" : "STORED"}`),
    check: (first) => table(`n INT, CONSTRAINT n_check CHECK (n > ${first ? 1 : 2})`),
  };
  it.each(Object.keys(differences))("verify sees a different %s", async (kind) => {
    const a = migration("20260103090000_change", [differences[kind]!(true)]);
    const b = migration("20260104090000_change", [differences[kind]!(false)]);
    await expect(verify({ create, base: [...main, b], migrations: [...main, a, b] })).rejects.toThrow(
      "depends on the order"
    );
  });

  it("verify ignores the order in which columns were added", async () => {
    const other = addColumn("20260105090000_add_customer_level", "customers", "level");
    await verify({ create, base: [...main, other], migrations: [...main, branchA, other] });
  });

  it("verify refuses a database that is not empty", async () => {
    await expect(verify({ create: () => db, base: main, migrations: main })).rejects.toThrow("new empty database");
  });

  it("verify runs new migrations on the rows that main already has", async () => {
    const unique = migration("20260105090000_unique_order", [
      Q.createIndex("customers_email").on("customers").column("email").unique(),
    ]);
    const seed = (target: Connection) =>
      target.query(
        Q.insert("customers")
          .values([1, 2].map((id) => ({ id, email: "a@example.com" })))
          .toSQL(flavor)
      );
    await verify({ create, base: main, migrations: [...main, unique] });
    await expect(verify({ create, base: main, migrations: [...main, unique], seed })).rejects.toMatchObject({
      code: "failed",
    });
  });

  it("takes over a database that had the schema before it had migrations", async () => {
    for (const m of main) for (const sql of render(m, flavor)) await db.query(sql);
    await baseline(db, main);
    expect(await migrate(db, [...main, branchA])).toEqual([branchA.key]);
    await expect(baseline(db, main)).rejects.toMatchObject({ code: "not_empty" });
  });

  it("records the whole baseline or nothing", async () => {
    // A ledger that refuses the second migration stands in for a run that dies in the middle.
    await db.query(
      `CREATE TABLE _migrations (name VARCHAR(255) PRIMARY KEY, checksum CHAR(64) NOT NULL, applied_at VARCHAR(30), CHECK (name <> '${orders.key}'))`
    );
    for (const m of main) for (const sql of render(m, flavor)) await db.query(sql);
    await expect(baseline(db, main)).rejects.toThrow();
    expect(await ledger(db)).toEqual([]);
  });

  it("refuses a baseline for a database without tables", async () => {
    await expect(baseline(db, main)).rejects.toMatchObject({ code: "empty" });
    expect(await migrate(db, main)).toEqual(main.map((m) => m.key));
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

  if (server.name === "PostgreSQL")
    it("names the migration that lost the connection", async () => {
      const lost = migration("20260105090000_lost", ["SELECT pg_terminate_backend(pg_backend_pid())"]);
      await expect(migrate(db, [...main, lost])).rejects.toMatchObject({ code: "failed", key: lost.key });
      expect(await ledger(await database.connect())).toEqual(main.map((m) => m.key));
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
      const [row] = await db.query("SELECT CONNECTION_ID() AS id");
      const run = migrate(db, [...main, branchA]).catch((error) => error);
      await expect
        .poll(() => reader.query(`SELECT state FROM performance_schema.processlist WHERE id = ${row!.id}`))
        .toEqual([{ state: "Waiting for table metadata lock" }]);
      await reader.query(`KILL ${row!.id}`);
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

  if (server.name === "DuckDB") {
    const index = Q.createIndex("customers_email").on("customers").column("email");
    const indexed = migration("20260103090000_index_email", [index]);
    const rename = Q.alterTable("customers").renameColumn("email", "contact");

    it("changes a table with an index only without the index, in one migration", async () => {
      await migrate(db, [...main, indexed]);
      const refused = migration("20260104090000_rename_email", [rename]);
      await expect(migrate(db, [...main, indexed, refused])).rejects.toThrow("entries that depend on it");
      const renamed = migration("20260104090000_rename_email", [
        Q.dropIndex("customers_email"),
        rename,
        Q.createIndex("customers_contact").on("customers").column("contact"),
      ]);
      await migrate(db, [...main, indexed, renamed]);
      expect((await schema(db)).filter((row) => row.kind === "index")).toEqual([
        { table: "customers", kind: "index", item: "CREATE INDEX customers_contact ON customers(contact);" },
      ]);
    });

    it("needs a second migration for an index on rows that the first one updated", async () => {
      await migrate(db, main);
      await db.query("INSERT INTO customers VALUES (1, 'A@example.com')");
      const update = Q.update("customers").set({ email: "a@example.com" });
      const together = migration("20260103090000_lower_email", [update, index]);
      await expect(migrate(db, [...main, together])).rejects.toThrow("outstanding updates");
      expect(await db.query("SELECT email FROM customers")).toEqual([{ email: "A@example.com" }]);
      const alone = migration("20260103080000_lower_email", [update]);
      expect(await migrate(db, [...main, alone, indexed])).toEqual([alone.key, indexed.key]);
    });

    it("changes a column with several statements, all or none", async () => {
      await migrate(db, main);
      await db.query("INSERT INTO customers VALUES (2, '7')");
      const alter = (key: string, ...definition: Parameters<ReturnType<typeof Q.alterTable>["alterColumn"]>) =>
        migration(key, [Q.alterTable("customers").alterColumn(...definition)]);
      const changed = alter("20260103090000_email", "email", T.int32(), { nullable: true, default: L.number(3) });
      await migrate(db, [...main, changed]);
      await db.query("INSERT INTO customers (id) VALUES (3)");
      await db.query("INSERT INTO customers VALUES (4, NULL)");
      expect(await db.query("SELECT email FROM customers ORDER BY id")).toEqual([{ email: 7 }, { email: 3 }, { email: null }]);

      // The type changes before the NULL is found, so the rollback has to take it back.
      const before = await schema(db);
      const required = alter("20260104090000_email", "email", T.string(), { nullable: false });
      await expect(migrate(db, [...main, changed, required])).rejects.toThrow("NOT NULL constraint failed");
      expect(await schema(db)).toEqual(before);
      expect(await ledger(db)).toEqual([...main, changed].map((m) => m.key));
    });

    it("waits for a run on another connection, also when that one fails", async () => {
      const other = await database.connect();
      const events: string[] = [];
      let started = () => {};
      const running = new Promise<void>((resolve) => (started = resolve));
      const first = db.exclusively(async () => {
        started();
        await new Promise((resolve) => setTimeout(resolve, 50));
        events.push("first");
        throw new Error("first failed");
      });
      // Two calls at the same moment may get the lock in any order.
      await running;
      const second = other.exclusively(async () => events.push("second"));
      await expect(first).rejects.toThrow("first failed");
      await second;
      expect(events).toEqual(["first", "second"]);
    });

    it("verify sees a different view and sequence", async () => {
      const objects = (key: string, n: number) =>
        migration(key, [
          `CREATE VIEW IF NOT EXISTS v AS SELECT ${n} AS n`,
          `CREATE SEQUENCE IF NOT EXISTS s START ${n}`,
        ]);
      const a = objects("20260103090000_objects", 1);
      const b = objects("20260104090000_objects", 2);
      await expect(verify({ create, base: [...main, b], migrations: [...main, a, b] })).rejects.toThrow(
        /after main: {2}s: sequence[^]*after main: {2}v: view/
      );
    });

    it("keeps the ledger of an attached database in that database", async () => {
      await db.query("ATTACH ':memory:' AS other");
      await db.query("USE other");
      await migrate(db, main);
      expect(await tables(db)).toEqual(["customers", "orders"]);
      await db.query("USE test");
      expect(await tables(db)).toEqual([]);
    });

    it("refuses a catalog that is not a DuckDB database before any change", async () => {
      const sent: string[] = [];
      const iceberg = duckdb({
        run: async (sql) => void sent.push(sql),
        runAndReadAll: async () => ({ getRowObjectsJson: () => [{ name: "lake", type: "iceberg", place: "lake" }] }),
      });
      await expect(migrate(iceberg, main)).rejects.toThrow('"lake" is iceberg');
      expect(sent).toEqual([]);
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
      const key = "20260105090000_nullable_email";
      const notes = () => db.query("SELECT id, customer_id FROM notes");

      const refusal = `Migration ${key} failed: DROP TABLE customers would change rows in notes`;

      it.each([
        ["ON DELETE CASCADE", []],
        ["ON DELETE SET NULL", [{ id: 10, customer_id: null }]],
      ])("changes other tables with %s only when the migration allows it", async (action, left) => {
        await migrate(db, [customers, parent(action), migration(key, rebuild, { allowReferencedDrop: true })]);
        expect(await notes()).toEqual(left);
      });

      it.each(["ON DELETE CASCADE", "ON DELETE SET NULL", "ON DELETE SET DEFAULT"])("is refused with %s", async (action) => {
        await migrate(db, [customers, parent(action)]);
        const before = [await schema(db), await ledger(db)];
        await expect(migrate(db, [customers, parent(action), migration(key, rebuild)])).rejects.toMatchObject({
          code: "failed",
          message: refusal,
        });
        expect(await notes()).toEqual([{ id: 10, customer_id: 1 }]);
        expect([await schema(db), await ledger(db)]).toEqual(before);
      });

      it("is refused without any rows, so that CI finds it", async () => {
        const empty = migration("20260102100000_create_notes", [
          "CREATE TABLE notes (id INTEGER PRIMARY KEY, customer_id INTEGER REFERENCES customers (id) ON DELETE CASCADE)",
        ]);
        await expect(migrate(db, [customers, empty, migration(key, rebuild)])).rejects.toThrow(refusal);
      });

      it.each([
        ["create, drop, rename", ["CREATE TABLE new (id INTEGER PRIMARY KEY)", "DROP TABLE customers", "ALTER TABLE new RENAME TO customers"], "customers"],
        ["rename, create, drop", ["ALTER TABLE customers RENAME TO old", "CREATE TABLE customers (id INTEGER PRIMARY KEY)", "DROP TABLE old"], "old"],
      ])("is refused in the order %s", async (_, statements, dropped) => {
        await expect(
          migrate(db, [customers, parent("ON DELETE CASCADE"), migration(key, statements)])
        ).rejects.toThrow(`DROP TABLE ${dropped} would change rows in notes`);
        expect(await notes()).toEqual([{ id: 10, customer_id: 1 }]);
      });

      it.each([
        Q.dropTable("customers"),
        "drop table if exists CUSTOMERS;",
        'DROP TABLE "customers"',
        "DROP TABLE[customers]",
        "DROP TABLE `main`.`customers`",
        "-- DROP TABLE other\n/* a * b */ DROP /**/ TABLE\n\tmain . customers -- the end",
      ])("recognizes %s", async (statement) => {
        await expect(
          migrate(db, [customers, parent("ON DELETE CASCADE"), migration(key, [statement])])
        ).rejects.toThrow(refusal);
      });

      it("recognizes unusual names and lists every table", async () => {
        const child = (name: string) =>
          `CREATE TABLE ${name} (id INTEGER PRIMARY KEY, a INTEGER REFERENCES "it's ""x""" (id) ON DELETE CASCADE, b INTEGER REFERENCES "it's ""x""" (id) ON DELETE SET NULL)`;
        const create = migration("20260101090000_create", [
          `CREATE TABLE "it's ""x""" (id INTEGER PRIMARY KEY)`,
          child("b"),
          child(`"a's"`),
        ]);
        await expect(migrate(db, [create, migration(key, [`DROP TABLE "it's ""x"""`])])).rejects.toThrow(
          `failed: DROP TABLE it's "x" would change rows in a's, b`
        );
      });

      it.each(["", "ON DELETE RESTRICT"])("keeps the data when the reference has the action '%s'", async (action) => {
        await migrate(db, [customers, parent(action), migration(key, rebuild)]);
        expect(await notes()).toEqual([{ id: 10, customer_id: 1 }]);
        expect(await db.query("PRAGMA foreign_key_check")).toEqual([]);
      });

      it("drops a table that refers only to itself, and one that is not there", async () => {
        const tree = migration("20260101090000_create_tree", [
          "CREATE TABLE tree (id INTEGER PRIMARY KEY, parent INTEGER REFERENCES tree (id) ON DELETE CASCADE)",
          "CREATE TABLE lost (id INTEGER PRIMARY KEY, a INTEGER REFERENCES missing (id) ON DELETE CASCADE)",
        ]);
        await migrate(db, [tree, migration(key, ["DROP TABLE tree", "DROP TABLE IF EXISTS missing"])]);
        expect(await tables(db)).toEqual(["lost"]);
      });

      it("passes when the referencing table is set aside first", async () => {
        await migrate(db, [
          customers,
          parent("ON DELETE CASCADE"),
          migration(key, [
            "CREATE TABLE notes_copy AS SELECT * FROM notes",
            "DROP TABLE notes",
            ...rebuild,
            "CREATE TABLE notes (id INTEGER PRIMARY KEY, customer_id INTEGER REFERENCES customers (id) ON DELETE CASCADE)",
            "INSERT INTO notes (id, customer_id) SELECT id, customer_id FROM notes_copy",
            "DROP TABLE notes_copy",
          ]),
        ]);
        expect(await notes()).toEqual([{ id: 10, customer_id: 1 }]);
        expect(await tables(db)).toEqual(["customers", "notes"]);
      });

      it("accepts the exception in a migration that is already applied", async () => {
        const drop = ["CREATE TABLE a (id INTEGER)", "DROP TABLE a"];
        await migrate(db, [migration(key, drop)]);
        expect(await migrate(db, [migration(key, drop, { allowReferencedDrop: true })])).toEqual([]);
      });

      it.runIf(server.name === "SQLite")("checks nothing while foreign keys are off", async () => {
        await db.query("PRAGMA foreign_keys = OFF");
        await migrate(db, [customers, parent("ON DELETE CASCADE"), migration(key, rebuild)]);
        expect(await notes()).toEqual([{ id: 10, customer_id: 1 }]);
      });
    });

  // SQLite and D1 have to rebuild the table instead. DuckDB is tested above, because it has no automatic IDs.
  describe.runIf(server.name === "PostgreSQL" || server.name === "MySQL")("a changed column", () => {
    const create = migration("20260101090000_create_notes", [
      Q.createTable("notes")
        .column("id", T.int32(), { primaryKey: true, autoIncrement: true })
        .column("text", T.string({ length: 5 }), { default: L.string("old") })
        .column("points", T.int32(), { default: L.number(1) }),
    ]);
    const alter = (...definition: Parameters<ReturnType<typeof Q.alterTable>["alterColumn"]>) =>
      migrate(db, [create, migration("20260102090000_alter_notes", [Q.alterTable("notes").alterColumn(...definition)])]);
    const insert = (columns: string, values: string) => db.query(`INSERT INTO notes (${columns}) VALUES (${values})`);

    beforeEach(async () => {
      await migrate(db, [create]);
      await insert("text", "'abcde'");
    });

    it("has the new type, nullability and default", async () => {
      await alter("text", T.string({ length: 20 }), { nullable: false, default: L.string("a longer default") });
      await insert("points", "2");
      expect(await db.query("SELECT text FROM notes ORDER BY id")).toEqual([{ text: "abcde" }, { text: "a longer default" }]);
      await expect(insert("text", "NULL")).rejects.toThrow(/null/i);
    });

    it("loses a default that is left out", async () => {
      await alter("points", T.int32(), { nullable: true });
      await insert("text", "'b'");
      expect(await db.query("SELECT points FROM notes ORDER BY id")).toEqual([{ points: 1 }, { points: null }]);
    });

    it("keeps automatic IDs in a longer type", async () => {
      await alter("id", T.int64(), { nullable: false, autoIncrement: true });
      await insert("id, text", "3000000000, 'long'");
      await insert("text", "'b'");
      expect(await db.query("SELECT text FROM notes WHERE id > 1 ORDER BY text")).toEqual([{ text: "b" }, { text: "long" }]);
    });

    it.each([
      ["a NULL does not fit", "points", T.int32(), { nullable: false }],
      ["a text is too long", "text", T.string({ length: 3 }), { nullable: true }],
    ] as const)("keeps the data and fails when %s", async (_, name, type, options) => {
      await insert("text, points", "'x', NULL");
      await expect(alter(name, type, options)).rejects.toThrow();
      expect(await db.query("SELECT text, points FROM notes ORDER BY id")).toEqual([
        { text: "abcde", points: 1 },
        { text: "x", points: null },
      ]);
    });
  });
});

describe("definitions", () => {
  it("lists every file of the example", () => {
    const files = readdirSync(new URL("./example", import.meta.url)).filter((name) => name !== "index.ts");
    expect(example.map((m) => `${m.key}.ts`).sort()).toEqual(files.sort());
  });

  it("refuses two migrations with the same key", async () => {
    const [first] = example;
    await expect(migrate({} as Connection, [first!, { ...first! }])).rejects.toMatchObject({ code: "duplicate" });
  });

  // These checksums are stored in the databases of the projects. When this test fails, the JSON of a
  // builder changed, and every project would stop with "changed". Fix the builder, not the test.
  it("keeps the checksum of every kind of statement", async () => {
    const statements = {
      createTable: Q.createTable("customers")
        .column("id", T.int32(), { primaryKey: true })
        .column("email", T.string(), { nullable: false }),
      addColumn: Q.alterTable("customers").addColumn("points", T.int32(), { nullable: false, default: L.number(0) }),
      dropTable: Q.dropTable("customers"),
      truncateTable: Q.truncateTable("customers"),
      createIndex: Q.createIndex("customers_email").on("customers").column("email").unique(),
      insert: Q.insert("customers").values([{ id: 1, email: "a@example.com" }]),
      update: Q.update("customers").set({ points: 1 }).where(Cond.equal("id", 1)),
      delete: Q.delete("customers").where(Cond.equal("id", 1)),
      keysAndTypes: Q.createTable("app.members")
        .ifNotExists()
        .column("tenant_id", T.int64())
        .column("code", T.string({ length: 20 }), { collation: "caseInsensitive" })
        .column("price", T.decimal(10, 2), { nullable: true, default: L.null() })
        .primaryKey(["tenant_id", "code"])
        .unique(["tenant_id", "price"])
        .foreignKey(["tenant_id"], { table: "tenants", columns: ["id"], name: "tenant_fk", onDelete: "CASCADE", onUpdate: "RESTRICT" }),
      autoIncrement: Q.createTable("logs").column("id", T.int64(), { primaryKey: true, autoIncrement: true }),
      dropColumn: Q.alterTable("customers").dropColumn("points"),
      alterColumn: Q.alterTable("customers").alterColumn("email", T.string({ length: 100 }), { nullable: false, default: L.string("") }),
      renameColumn: Q.alterTable("customers").renameColumn("points", "score"),
      addForeignKey: Q.alterTable("orders").addForeignKey(["customer_id"], { table: "customers", columns: ["id"], name: "customer_fk" }),
      dropForeignKey: Q.alterTable("orders").dropForeignKey("customer_fk"),
      partialIndex: Q.createIndex("open_orders").on("orders").column("created_at", "DESC").where(Cond.null("closed_at")),
      dropIndex: Q.dropIndex("open_orders", { on: "orders" }),
      custom: "SELECT 1",
    };
    expect(
      Object.fromEntries(
        await Promise.all(
          Object.entries(statements).map(async ([name, s]) => [
            name,
            (await checksum(migration("20260101000000_x", [s]))).slice(0, 16),
          ])
        )
      )
    ).toMatchInlineSnapshot(`
      {
        "addColumn": "410ce449cf1457f0",
        "addForeignKey": "1e2209ef86c546f1",
        "alterColumn": "58af8225aba3a36f",
        "autoIncrement": "bedf5ec9512dea12",
        "createIndex": "c49f3e054dbd70f7",
        "createTable": "b947ce5f784e29dc",
        "custom": "a1879c30e1b528c8",
        "delete": "ff0d8cb2edca7bea",
        "dropColumn": "e5aca0d306699b68",
        "dropForeignKey": "f8d4efd4975206d1",
        "dropIndex": "d3786cbc8b18579d",
        "dropTable": "0f58abddbb5d5b43",
        "insert": "3160058be7d4e963",
        "keysAndTypes": "3ab89a9493c10fc3",
        "partialIndex": "94a7fc3b67dd5fe5",
        "renameColumn": "6c2e8fac2aee0816",
        "truncateTable": "15f7c71e46437a69",
        "update": "4daca1553dfcb441",
      }
    `);
  });

  it("splits the text of a SQLite table into its definitions", () => {
    expect(
      definitions(
        "CREATE TABLE \"a(,\" (id INTEGER PRIMARY KEY, -- it's, (a note\n n DECIMAL(10, 2) DEFAULT ',)', [x,y] INT, CHECK (n IN (1, 2))) STRICT"
      )
    ).toEqual(["id INTEGER PRIMARY KEY", "-- it's, (a note\n n DECIMAL(10, 2) DEFAULT ',)'", "[x,y] INT", "CHECK (n IN (1, 2))", "STRICT"]);
  });

  it("shows the SQL of a migration for a review", () => {
    expect(render(example[2]!, Q.flavors.sqlite)).toEqual([
      "CREATE INDEX `orders_customer` ON `orders` (`customer_id`)",
    ]);
  });
});
