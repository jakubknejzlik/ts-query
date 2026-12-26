import { DuckDBInstance } from "@duckdb/node-api";
import { PGlite } from "@electric-sql/pglite";
import initSqlJs from "sql.js";
import { ISQLFlavor, L, Q, T } from "./index";

type Run = (sql: string, bindings?: unknown[]) => Promise<any[]>;
const engines: [string, ISQLFlavor, () => Promise<[Run, () => unknown]>][] = [
  [
    "DuckDB",
    Q.flavors.duckdb,
    async () => {
      const db = await DuckDBInstance.create(":memory:");
      const connection = await db.connect();
      return [
        async (sql, bindings) =>
          (
            await connection.runAndReadAll(sql, bindings as any)
          ).getRowObjects(),
        () => {
          connection.closeSync();
          db.closeSync();
        },
      ];
    },
  ],
  [
    "PostgreSQL",
    Q.flavors.postgres,
    async () => {
      const db = new PGlite();
      await db.waitReady;
      return [
        async (sql, bindings) => (await db.query(sql, bindings)).rows,
        () => db.close(),
      ];
    },
  ],
  [
    "SQLite",
    Q.flavors.sqlite,
    async () => {
      const db = new (await initSqlJs()).Database();
      return [
        async (sql) => db.exec(sql).flatMap((result) => result.values),
        () => db.close(),
      ];
    },
  ],
];

describe.each(engines)("%s index and key execution", (name, flavor, open) => {
  let run: Run;
  let close: () => unknown;
  const insert = (table: string, row: Record<string, any>) =>
    run(Q.insert(table).values([row]).toSQL(flavor));
  beforeAll(async () => {
    [run, close] = await open();
    await run(
      name === "SQLite"
        ? "ATTACH DATABASE ':memory:' AS app"
        : "CREATE SCHEMA app"
    );
  }, 30000);
  afterAll(() => close());

  it.each(["users", "app.users"])(
    "enforces a unique index on %s until it is dropped",
    async (table) => {
      await run(
        Q.createTable(table)
          .column("id", T.int64())
          .column("email", T.string())
          .toSQL(flavor)
      );
      const create = Q.createIndex("users_email_uq")
        .on(table)
        .column("email")
        .column("id")
        .unique()
        .ifNotExists();
      await run(create.toSQL(flavor));
      await run(create.toSQL(flavor));
      await insert(table, { id: 1, email: "a" });
      await insert(table, { id: 2, email: "a" });
      await expect(insert(table, { id: 1, email: "a" })).rejects.toThrow();
      const drop = Q.dropIndex("users_email_uq", { on: table });
      await run(drop.toSQL(flavor));
      await insert(table, { id: 1, email: "a" });
      await expect(run(drop.toSQL(flavor))).rejects.toThrow();
      await run(drop.ifExists().toSQL(flavor));
    }
  );
  it("enforces composite primary keys and unique constraints", async () => {
    await run(
      Q.createTable("members")
        .column("tenant_id", T.int64(), { nullable: false })
        .column("user_id", T.int64())
        .column("email", T.string())
        .primaryKey(["tenant_id", "user_id"])
        .unique(["tenant_id", "email"])
        .toSQL(flavor)
    );
    await insert("members", { tenant_id: 1, user_id: 1, email: "a" });
    await insert("members", { tenant_id: 1, user_id: 2, email: "b" });
    await insert("members", { tenant_id: 2, user_id: 1, email: "a" });
    await expect(
      insert("members", { tenant_id: 1, user_id: 1, email: "c" })
    ).rejects.toThrow();
    await expect(
      insert("members", { tenant_id: 1, user_id: 3, email: "a" })
    ).rejects.toThrow();
    await expect(
      insert("members", { tenant_id: 3, email: "a" })
    ).rejects.toThrow();
  });
  it("enforces keys on bounded strings, and the length only on PostgreSQL", async () => {
    await run(
      Q.createTable("bounded")
        .column("code", T.string({ length: 3 }), { default: L.string("abc") })
        .column("n", T.int32())
        .unique(["code"])
        .toSQL(flavor)
    );
    await insert("bounded", { n: 1 });
    await expect(insert("bounded", { n: 2 })).rejects.toThrow();
    const long = insert("bounded", { code: "abcd", n: 3 });
    if (name === "PostgreSQL") await expect(long).rejects.toThrow();
    else await long;
  });
  it("accepts every advertised key type", async () => {
    const caps = flavor.capabilities!;
    for (const kind of caps.types) {
      const type = kind === "decimal" ? T.decimal(18, 2) : T[kind]();
      const table = Q.createTable(`key_${kind}`)
        .column("a", type)
        .column("b", type);
      if (caps.primaryKeyTypes.includes(kind))
        await run(table.primaryKey(["a", "b"]).toSQL(flavor));
      else
        await expect(
          run(`CREATE TABLE bad (a ${kind}, PRIMARY KEY (a))`)
        ).rejects.toThrow();
      await run(Q.dropTable(`key_${kind}`).ifExists().toSQL(flavor));
      if (caps.uniqueTypes.includes(kind))
        await run(table.unique(["a", "b"]).toSQL(flavor));
    }
  });
  if (name === "DuckDB")
    it("discards DESC, which is why the builder refuses it", async () => {
      await run("CREATE TABLE d (a INTEGER)");
      await run("CREATE INDEX d_a ON d (a DESC)");
      const [row] = await run(Q.showIndexes("d").toSQL(flavor));
      expect(row.definition).not.toContain("DESC");
    });
  else
    it("executes a descending index", async () => {
      await run(Q.createTable("d").column("a", T.int32()).toSQL(flavor));
      await run(Q.createIndex("d_a").on("d").column("a", "DESC").toSQL(flavor));
    });
  if (name === "DuckDB")
    it("allows only ADD COLUMN while a table has an index", async () => {
      await run(
        Q.createTable("altered")
          .column("a", T.int32())
          .column("b", T.int32())
          .toSQL(flavor)
      );
      await run(
        Q.createIndex("altered_a").on("altered").column("a").toSQL(flavor)
      );
      const alter = Q.alterTable("altered");
      await run(
        alter.addColumn("c", T.int32(), { default: L.number(1) }).toSQL(flavor)
      );
      const blocked = [alter.dropColumn("b"), alter.renameColumn("a", "z")];
      for (const node of blocked)
        await expect(run(node.toSQL(flavor))).rejects.toThrow(
          /Dependency Error/
        );
      await run(Q.dropIndex("altered_a", { on: "altered" }).toSQL(flavor));
      for (const node of blocked) await run(node.toSQL(flavor));
    });
  if (flavor.capabilities!.operations.includes("show_indexes"))
    it("lists indexes of the requested table only", async () => {
      for (const table of ["listed", "app.listed", "other"]) {
        await run(
          Q.createTable(table)
            .column("a", T.int32())
            .column("b", T.int32())
            .toSQL(flavor)
        );
        const prefix = table.replace(".", "_");
        await run(
          Q.createIndex(`${prefix}_uq`)
            .on(table)
            .column("b")
            .column("a")
            .unique()
            .toSQL(flavor)
        );
        await run(
          Q.createIndex(`${prefix}_a`).on(table).column("a").toSQL(flavor)
        );
      }
      for (const [table, prefix] of [
        ["listed", "listed"],
        ["app.listed", "app_listed"],
      ]) {
        const node = Q.showIndexes(table);
        const rows = await run(node.toSQL(flavor));
        expect(rows).toEqual([
          {
            index_name: `${prefix}_a`,
            is_unique: false,
            is_primary: false,
            definition: expect.stringMatching(/\(a\)/),
          },
          {
            index_name: `${prefix}_uq`,
            is_unique: true,
            is_primary: false,
            definition: expect.stringMatching(/UNIQUE.*\(b, a\)/),
          },
        ]);
        const bound = node.toSQLWithBindings(flavor);
        expect(await run(bound.sql, bound.bindings)).toEqual(rows);
      }
      // PostgreSQL also reports indexes that back constraints; DuckDB does not.
      await run(
        Q.createTable("keyed")
          .column("a", T.int32())
          .primaryKey(["a"])
          .toSQL(flavor)
      );
      expect(
        (await run(Q.showIndexes("keyed").toSQL(flavor))).map(
          (row) => row.is_primary
        )
      ).toEqual(name === "PostgreSQL" ? [true] : []);
    });
});
