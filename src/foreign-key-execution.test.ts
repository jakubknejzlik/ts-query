import { DuckDBInstance } from "@duckdb/node-api";
import { PGlite } from "@electric-sql/pglite";
import initSqlJs from "sql.js";
import { ISQLFlavor, Q, T } from "./index";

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
      db.run("PRAGMA foreign_keys = ON");
      return [
        async (sql, bindings) => {
          const statement = db.prepare(sql, bindings as any);
          const rows: any[] = [];
          while (statement.step()) rows.push(statement.getAsObject());
          statement.free();
          return rows;
        },
        () => db.close(),
      ];
    },
  ],
];

describe.each(engines)("%s foreign key execution", (name, flavor, open) => {
  let run: Run;
  let close: () => unknown;
  const exec = (node: { toSQL(flavor: ISQLFlavor): string }) =>
    run(node.toSQL(flavor));
  const insert = (table: string, row: Record<string, any>) =>
    exec(Q.insert(table).values([row]));
  const remove = (table: string, id: number) =>
    run(`DELETE FROM ${table} WHERE id = ${id}`);
  const list = async (table: string) => {
    const node = Q.showForeignKeys(table);
    const rows = await exec(node);
    const { sql, bindings } = node.toSQLWithBindings(flavor);
    expect(await run(sql, bindings)).toEqual(rows);
    return rows;
  };
  const row = (
    index: number,
    position: number,
    column: string,
    target: string,
    changes: object = {}
  ) => {
    const [schema, table, referenced] = target.split(".");
    return {
      constraint_index: index,
      constraint_name: name === "SQLite" ? null : expect.any(String),
      ordinal_position: position,
      column_name: column,
      referenced_table_schema:
        schema === "main" && name === "PostgreSQL" ? "public" : schema,
      referenced_table_name: table,
      referenced_column_name: referenced,
      on_delete: "NO ACTION",
      on_update: "NO ACTION",
      ...changes,
    };
  };
  beforeAll(async () => {
    [run, close] = await open();
    await run(
      name === "SQLite"
        ? "ATTACH DATABASE ':memory:' AS app"
        : "CREATE SCHEMA app"
    );
    for (const schema of ["", "app."])
      await exec(
        Q.createTable(`${schema}users`)
          .column("id", T.int64(), { primaryKey: true })
          .column("tenant_id", T.int64())
          .unique(["tenant_id", "id"])
      );
  }, 30000);
  afterAll(() => close());

  it.each(["", "app."])(
    "enforces and lists composite and self-referencing keys in '%s'",
    async (schema) => {
      const orders = `${schema}orders`;
      await exec(
        Q.createTable(orders)
          .column("id", T.int64(), { primaryKey: true })
          .column("user_id", T.int64())
          .column("tenant_id", T.int64())
          .column("parent_id", T.int64())
          .foreignKey(["tenant_id", "user_id"], {
            table: `${schema}users`,
            columns: ["tenant_id", "id"],
            onDelete: "RESTRICT",
          })
          .foreignKey(["parent_id"], { table: orders, columns: ["id"] })
      );
      await insert(`${schema}users`, { id: 1, tenant_id: 7 });
      await insert(orders, { id: 1, user_id: 1, tenant_id: 7 });
      await insert(orders, { id: 2, parent_id: 1 });
      await expect(
        insert(orders, { id: 3, user_id: 1, tenant_id: 8 })
      ).rejects.toThrow();
      await expect(insert(orders, { id: 3, parent_id: 9 })).rejects.toThrow();
      await expect(remove(`${schema}users`, 1)).rejects.toThrow();

      const rows = await list(orders);
      const target = schema === "" ? "main" : "app";
      // The order of the keys is up to the database.
      const first = rows[0].column_name === "tenant_id" ? 1 : 2;
      // DuckDB treats RESTRICT and NO ACTION alike and does not store either.
      const restrict = name === "DuckDB" ? {} : { on_delete: "RESTRICT" };
      expect(rows).toHaveLength(3);
      expect(rows).toEqual(
        expect.arrayContaining([
          row(first, 1, "tenant_id", `${target}.users.tenant_id`, restrict),
          row(first, 2, "user_id", `${target}.users.id`, restrict),
          row(3 - first, 1, "parent_id", `${target}.orders.id`),
        ])
      );
      expect(await list(`${schema}users`)).toEqual([]);
    }
  );
  if (name === "DuckDB")
    it("cannot store names or alter foreign keys, hence the refusals", async () => {
      await run(
        "CREATE TABLE named (a BIGINT, CONSTRAINT my_fk FOREIGN KEY (a) REFERENCES users (id))"
      );
      expect((await list("named"))[0].constraint_name).not.toBe("my_fk");
      for (const sql of [
        "ALTER TABLE named ADD FOREIGN KEY (a) REFERENCES users (id)",
        "ALTER TABLE named DROP CONSTRAINT named_a_id_fkey",
        "ALTER TABLE named ADD COLUMN b BIGINT REFERENCES users (id)",
        "CREATE TABLE c (a BIGINT, FOREIGN KEY (a) REFERENCES users (id) ON DELETE CASCADE)",
      ])
        await expect(run(sql)).rejects.toThrow();
    });
  else {
    it("performs and lists every advertised action", async () => {
      for (const action of flavor.capabilities!.referentialActions) {
        const table = `act_${action.replace(" ", "_").toLowerCase()}`;
        await exec(
          Q.createTable(table)
            .column("id", T.int64())
            .column("user_id", T.int64())
            .foreignKey(["user_id"], {
              table: "users",
              columns: ["id"],
              onDelete: action,
              onUpdate: action,
            })
        );
        expect(await list(table)).toEqual([
          row(1, 1, "user_id", "main.users.id", {
            on_delete: action,
            on_update: action,
          }),
        ]);
        await insert("users", { id: 50 });
        await insert(table, { id: 1, user_id: 50 });
        const removed = remove("users", 50);
        if (["NO ACTION", "RESTRICT"].includes(action))
          await expect(removed).rejects.toThrow();
        else await removed;
        const rows = await run(`SELECT user_id FROM ${table}`);
        expect(rows.map((r) => r.user_id && Number(r.user_id))).toEqual(
          action === "CASCADE" ? [] : action.startsWith("SET") ? [null] : [50]
        );
        await exec(Q.dropTable(table));
        await remove("users", 50);
      }
    });
    it("adds a column with a foreign key to a table with rows", async () => {
      await exec(Q.createTable("notes").column("id", T.int64()));
      await insert("notes", { id: 1 });
      await exec(
        Q.alterTable("notes").addColumn("user_id", T.int64(), {
          references: { table: "users", column: "id", onDelete: "CASCADE" },
        })
      );
      await expect(insert("notes", { id: 2, user_id: 999 })).rejects.toThrow();
      expect(await list("notes")).toEqual([
        row(1, 1, "user_id", "main.users.id", { on_delete: "CASCADE" }),
      ]);
    });
  }
  if (name === "PostgreSQL") {
    it("adds and drops a foreign key", async () => {
      await exec(Q.createTable("late").column("user_id", T.int64()));
      const alter = Q.alterTable("late");
      await exec(
        alter.addForeignKey(["user_id"], {
          name: "late_fk",
          table: "users",
          columns: ["id"],
        })
      );
      await expect(insert("late", { user_id: 999 })).rejects.toThrow();
      expect((await list("late"))[0].constraint_name).toBe("late_fk");
      await exec(alter.dropForeignKey("late_fk"));
      await insert("late", { user_id: 999 });
      expect(await list("late")).toEqual([]);
    });
    it("lists a key to a partitioned table once, also as a read-only role", async () => {
      for (const sql of [
        "CREATE TABLE parts (id BIGINT PRIMARY KEY) PARTITION BY RANGE (id)",
        "CREATE TABLE parts_a PARTITION OF parts FOR VALUES FROM (0) TO (10)",
        "CREATE TABLE parts_b PARTITION OF parts FOR VALUES FROM (10) TO (20)",
        "CREATE TABLE to_parts (part_id BIGINT REFERENCES parts (id))",
        "CREATE ROLE reader",
        "GRANT SELECT ON ALL TABLES IN SCHEMA public TO reader",
        "SET ROLE reader",
      ])
        await run(sql);
      try {
        expect(await list("to_parts")).toEqual([
          row(1, 1, "part_id", "main.parts.id"),
        ]);
      } finally {
        await run("RESET ROLE");
      }
    });
  }
  if (name === "SQLite") {
    it("resolves a reference without columns to the primary key", async () => {
      await run("CREATE TABLE pair (a INT, b INT, PRIMARY KEY (b, a))");
      await run(
        "CREATE TABLE implicit (x INT, y INT, FOREIGN KEY (x, y) REFERENCES pair)"
      );
      expect(await list("implicit")).toEqual([
        row(1, 1, "x", "main.pair.b"),
        row(1, 2, "y", "main.pair.a"),
      ]);
    });
    it("rejects the default that the builder refuses", async () => {
      await run("CREATE TABLE filled (id INT)");
      await run("INSERT INTO filled VALUES (1)");
      await expect(
        run(
          "ALTER TABLE filled ADD COLUMN u INT DEFAULT 1 REFERENCES users (id)"
        )
      ).rejects.toThrow(/REFERENCES/);
    });
  }
});
