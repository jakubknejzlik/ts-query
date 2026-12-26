import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { L, Q, T } from "../../src/index";
import { d1, mysqlServer, postgres, sqlite, type Connection, type Database, type Server } from "./databases";
import { BREAKPOINT, checksum, migrate, type Migration } from "./migrate";

// `npm test` needs nothing installed, `npm run test:databases` adds the servers from compose.yaml.
const servers = [sqlite, d1(), ...(process.env.DATABASES ? [postgres(), mysqlServer()] : [])];

const file = (filename: string, ...statements: string[]): Migration => ({
  filename: `${filename}.sql`,
  sql: statements.join(`\n${BREAKPOINT}\n`) + "\n",
});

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
  const ledger = async (connection: Connection) => (await connection.readLedger()).map((row) => row.filename);

  // In a project this SQL is generated once and committed.
  const customers = file(
    "20260101090000_create_customers",
    Q.createTable("customers")
      .column("id", T.int32(), { primaryKey: true })
      .column("email", T.string(), { nullable: false })
      .toSQL(flavor)
  );
  const orders = file(
    "20260102090000_create_orders",
    Q.createTable("orders").column("id", T.int32(), { primaryKey: true }).toSQL(flavor)
  );
  const addColumn = (key: string, table: string, name: string) =>
    file(
      key,
      Q.alterTable(table).addColumn(name, T.int32(), { nullable: false, default: L.number(0) }).toSQL(flavor)
    );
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
      [customers, orders, branchA, branchB].map((m) => m.filename)
    );
    expect(await tables(db)).toEqual(["customers", "orders"]);
    expect(await db.readLedger()).toEqual(
      [customers, orders, branchA, branchB].map(({ filename, sql }) => ({
        filename,
        checksum: checksum(sql),
        applied_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
      }))
    );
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
    expect(await migrate(db, [...main, branchA, branchB])).toEqual([branchA.filename]);

    const fromZero = await (await newDatabase()).connect();
    await migrate(fromZero, [...main, branchA, branchB]);
    expect(await schema(db)).toEqual(await schema(fromZero));
  });

  it("reveals branches whose result depends on the order", async () => {
    // Both branches add the same table. IF NOT EXISTS hides the conflict instead of failing.
    const tags = (key: string, extra: string) =>
      file(
        key,
        Q.createTable("tags").ifNotExists().column("id", T.int32(), { primaryKey: true }).column(extra, T.string()).toSQL(flavor)
      );
    const a = tags("20260103090000_create_tags", "label");
    const b = tags("20260104090000_create_tags", "color");
    await migrate(db, [...main, b]);
    await migrate(db, [...main, a, b]);

    const fromZero = await (await newDatabase()).connect();
    await migrate(fromZero, [...main, a, b]);
    expect(await schema(db)).not.toEqual(await schema(fromZero));
  });

  it("stops before any change when an applied migration was edited", async () => {
    await migrate(db, main);
    const edited = { ...orders, sql: `${orders.sql}-- edited\n` };
    await expect(migrate(db, [customers, edited, branchA])).rejects.toMatchObject({
      code: "changed",
      filename: orders.filename,
    });
    expect(await ledger(db)).toEqual(main.map((m) => m.filename));
  });

  it("stops before any change when an applied migration is missing", async () => {
    await migrate(db, main);
    await expect(migrate(db, [customers, branchA])).rejects.toMatchObject({
      code: "missing",
      filename: orders.filename,
    });
    expect(await ledger(db)).toEqual(main.map((m) => m.filename));
  });

  it("stops at data that an empty database does not have, and continues after a fix", async () => {
    const column = server.name === "MySQL" ? "email(100)" : "email";
    const unique = file("20260105090000_unique_email", `CREATE UNIQUE INDEX customers_email ON customers (${column})`);
    // The build from zero passes, because the table is empty.
    const empty = await (await newDatabase()).connect();
    await migrate(empty, [...main, unique]);

    await migrate(db, main);
    const before = await schema(db);
    for (const id of [1, 2])
      await db.query(Q.insert("customers").values([{ id, email: "a@example.com" }]).toSQL(flavor));
    await expect(migrate(db, [...main, unique])).rejects.toMatchObject({ code: "failed", filename: unique.filename });
    expect(await schema(db)).toEqual(before);
    expect(await ledger(db)).toEqual(main.map((m) => m.filename));

    // The fix gets an earlier key than the migration it unblocks.
    const fix = file("20260104120000_remove_duplicate_customers", "DELETE FROM customers WHERE id = 2");
    expect(await migrate(db, [...main, fix, unique])).toEqual([fix.filename, unique.filename]);
  });

  it("leaves nothing behind when custom SQL that changes only data fails in the middle", async () => {
    await migrate(db, main);
    const seed = file(
      "20260105090000_seed_customers",
      "INSERT INTO customers (id, email) VALUES (1, 'semicolon; inside')",
      "INSERT INTO customers (id, email) VALUES (1, 'duplicate')"
    );
    await expect(migrate(db, [...main, seed])).rejects.toMatchObject({ code: "failed" });
    expect(await db.query("SELECT id FROM customers")).toEqual([]);
    expect(await ledger(db)).toEqual(main.map((m) => m.filename));
  });

  it("applies every migration once when two runners start together", async () => {
    const other = await database.connect();
    const all = [...main, branchA, branchB];
    const applied = await Promise.all([migrate(db, all), migrate(other, all)]);
    expect(applied.flat().sort()).toEqual(all.map((m) => m.filename));
    expect(await ledger(db)).toEqual(all.map((m) => m.filename));
  });

  const half = file(
    "20260105090000_two_schema_changes",
    Q.createTable("invoices").column("id", T.int32(), { primaryKey: true }).toSQL(flavor),
    Q.alterTable("nowhere").addColumn("x", T.int32()).toSQL(flavor)
  );

  if (server.name !== "MySQL")
    it("rolls back the schema when a migration fails in the middle", async () => {
      await migrate(db, main);
      await expect(migrate(db, [...main, half])).rejects.toMatchObject({ code: "failed" });
      expect(await tables(db)).toEqual(["customers", "orders"]);
      expect(await ledger(db)).toEqual(main.map((m) => m.filename));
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
      expect(await ledger(db)).toEqual(main.map((m) => m.filename));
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
      expect(await run).toMatchObject({ code: "failed", filename: branchA.filename });
      await reader.query("COMMIT");

      const next = await database.connect();
      await expect(migrate(next, [...main, branchA])).rejects.toMatchObject({
        code: "unfinished",
        filename: branchA.filename,
      });

      // The column is not there, so the row is removed and the migration runs again.
      expect((await schema(next)).filter((row) => String(row.item).startsWith("points"))).toEqual([]);
      await next.query(`DELETE FROM _migrations WHERE filename = '${branchA.filename}'`);
      expect(await migrate(next, [...main, branchA])).toEqual([branchA.filename]);
    });
  }

  if (server.name === "SQLite" || server.name === "D1")
    describe("table rebuild", () => {
      const parent = (onDelete: string) =>
        file(
          "20260102100000_create_notes",
          `CREATE TABLE notes (id INTEGER PRIMARY KEY, customer_id INTEGER REFERENCES customers (id) ${onDelete})`,
          "INSERT INTO customers (id, email) VALUES (1, 'a@example.com')",
          "INSERT INTO notes (id, customer_id) VALUES (10, 1)"
        );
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
        await migrate(db, [customers, parent(action), file(key, ...rebuild)]);
        expect(await notes()).toEqual(left);
      });

      it.each(["ON DELETE CASCADE", "ON DELETE SET NULL"])("is refused by the guard with %s", async (action) => {
        await migrate(db, [customers, parent(action)]);
        await expect(migrate(db, [customers, parent(action), file(key, ...guard, ...rebuild)])).rejects.toThrow(
          "rebuild_would_change_referencing_rows"
        );
        expect(await notes()).toEqual([{ id: 10, customer_id: 1 }]);
      });

      it("keeps the data when the reference has no action", async () => {
        await migrate(db, [customers, parent(""), file(key, ...guard, ...rebuild)]);
        expect(await notes()).toEqual([{ id: 10, customer_id: 1 }]);
        expect(await db.query("PRAGMA foreign_key_check")).toEqual([]);
      });
    });
});
