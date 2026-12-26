import { DuckDBInstance } from "@duckdb/node-api";
import { PGlite } from "@electric-sql/pglite";
import initSqlJs from "sql.js";
import { Cond, ISQLFlavor, L, Q, T } from "./index";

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
        async (sql, bindings) => {
          const statement = db.prepare(sql, bindings as any);
          const rows = [];
          while (statement.step()) rows.push(statement.getAsObject());
          statement.free();
          return rows;
        },
        () => db.close(),
      ];
    },
  ],
];

describe.each(engines)("%s index and key execution", (name, flavor, open) => {
  let run: Run;
  let close: () => unknown;
  // SQLite has no boolean type.
  const flag = (value: boolean) => (name === "SQLite" ? Number(value) : value);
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
  if (flavor.capabilities!.partialIndex)
    it("lets a soft-deleted value be used again and lists the condition", async () => {
      const table = "app.accounts";
      await run(
        Q.createTable(table)
          .column("email", T.string())
          .column("kind", T.string())
          .column("deleted_at", T.string())
          .toSQL(flavor)
      );
      await run(
        Q.createIndex("accounts_email_uq")
          .on(table)
          .column("email")
          .unique()
          .where(Cond.isNull("deleted_at"))
          .toSQL(flavor)
      );
      await insert(table, { email: "a", deleted_at: "2026-01-01" });
      await insert(table, { email: "a", deleted_at: "2026-01-02" });
      await insert(table, { email: "a" });
      await expect(insert(table, { email: "a" })).rejects.toThrow();
      // Every supported condition must be valid in a real index.
      await run(
        Q.createIndex("accounts_kind")
          .on(table)
          .column("kind")
          .where(
            Cond.or([
              Cond.in("kind", ["it's", "b\\c", " where "]),
              Cond.not(Cond.between("kind", ["x", "z"])),
              Cond.columnNotEqual("kind", "email"),
              Cond.notIn("email", ["q"]),
            ])
          )
          .toSQL(flavor)
      );
      const rows = await run(Q.showIndexes(table).toSQL(flavor));
      expect(rows.map((row) => row.index_name)).toEqual([
        "accounts_email_uq",
        "accounts_kind",
      ]);
      expect(rows[0].predicate).toBe(
        name === "SQLite" ? "`deleted_at` IS NULL" : "(deleted_at IS NULL)"
      );
      expect(rows[1].predicate).toMatch(/^\(.*it''s.* where .*\)$/);
    });
  else
    it("cannot create partial indexes, which is why the builder refuses them", async () => {
      await run("CREATE TABLE p (a INTEGER)");
      await expect(
        run("CREATE INDEX p_a ON p (a) WHERE a IS NULL")
      ).rejects.toThrow(/partial/i);
    });
  if (name === "SQLite")
    it("finds the condition in hand-written SQL", async () => {
      await run("CREATE TABLE hand (a TEXT, b TEXT UNIQUE)");
      await run("create index hand_1 on hand (a)\n\twhere\n a > 'x'");
      await run("create index hand_2 on hand (a)where(a > 'x')");
      expect(
        (await run(Q.showIndexes("hand").toSQL(flavor))).map((row) => [
          row.index_name,
          row.is_unique,
          row.definition === null,
          row.predicate,
        ])
      ).toEqual([
        ["hand_1", 0, false, "a > 'x'"],
        // No match is reported as NULL; the definition still has the text.
        ["hand_2", 0, false, null],
        ["sqlite_autoindex_hand_1", 1, true, null],
      ]);
    });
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
            is_unique: flag(false),
            is_primary: flag(false),
            definition: expect.stringMatching(/\(`?a`?\)/),
            predicate: null,
          },
          {
            index_name: `${prefix}_uq`,
            is_unique: flag(true),
            is_primary: flag(false),
            definition: expect.stringMatching(/UNIQUE.*\(`?b`?, `?a`?\)/),
            predicate: null,
          },
        ]);
        const bound = node.toSQLWithBindings(flavor);
        expect(await run(bound.sql, bound.bindings)).toEqual(rows);
      }
      // DuckDB does not report the indexes that back constraints.
      await run(
        Q.createTable("keyed")
          .column("a", T.string())
          .primaryKey(["a"])
          .toSQL(flavor)
      );
      expect(
        (await run(Q.showIndexes("keyed").toSQL(flavor))).map(
          (row) => row.is_primary
        )
      ).toEqual(name === "DuckDB" ? [] : [flag(true)]);
    });
});
