import { DuckDBInstance } from "@duckdb/node-api";
import { PGlite } from "@electric-sql/pglite";
import initSqlJs from "sql.js";
import { Cond, Condition, Q } from "./index";

const CREATE = "CREATE TABLE deals (label VARCHAR(20))";
const INSERT =
  "INSERT INTO deals VALUES ('100% wool'), ('100 KC'), ('a_b'), ('aXb'), ('Hey!')";

type Run = (sql: string, bindings?: unknown[]) => Promise<string[]>;

const databases: [string, keyof typeof Q.flavors, (use: (run: Run) => Promise<void>) => Promise<void>][] = [
  [
    "PostgreSQL",
    "postgres",
    async (use) => {
      const db = new PGlite();
      try {
        await use(async (sql, bindings) =>
          (await db.query<{ label: string }>(sql, bindings)).rows.map(
            (row) => row.label
          )
        );
      } finally {
        await db.close();
      }
    },
  ],
  [
    "SQLite",
    "sqlite",
    async (use) => {
      const db = new (await initSqlJs()).Database();
      try {
        await use(async (sql, bindings) =>
          (db.exec(sql, bindings as any)[0]?.values ?? []).map(([label]) =>
            String(label)
          )
        );
      } finally {
        db.close();
      }
    },
  ],
  [
    "DuckDB",
    "duckdb",
    async (use) => {
      const db = await DuckDBInstance.create(":memory:");
      const connection = await db.connect();
      try {
        await use(async (sql, bindings) =>
          (await connection.runAndReadAll(sql, bindings as any))
            .getRows()
            .map(([label]) => String(label))
        );
      } finally {
        connection.closeSync();
        db.closeSync();
      }
    },
  ],
];

describe("LIKE with an escape character", () => {
  it.each(databases)("%s matches %% and _ as they are", async (_, flavor, open) => {
    await open(async (run) => {
      await run(CREATE);
      await run(INSERT);
      const find = async (condition: Condition) => {
        const query = Q.select().from("deals").where(condition).orderBy("label");
        // Studio and other clients send the statement as text.
        const sent = Q.deserialize(query.serialize());
        const { sql, bindings } = sent.toSQLWithBindings(Q.flavors[flavor]);
        const bound = await run(sql, bindings);
        expect(await run(query.toSQL(Q.flavors[flavor]))).toEqual(bound);
        return bound;
      };
      const escape = "!";
      expect(await find(Cond.like("label", "100!%%", { escape }))).toEqual(["100% wool"]);
      expect(await find(Cond.ilike("label", "%A!_B%", { escape }))).toEqual(["a_b"]);
      expect(await find(Cond.ilike("label", "%y!!", { escape }))).toEqual(["Hey!"]);
      expect(await find(Cond.notLike("label", "%!_%", { escape }))).toHaveLength(4);
      expect(await find(Cond.notIlike("label", "%!%%", { escape }))).toHaveLength(4);
    });
  });

  it("takes only characters that are safe in SQL, also from JSON", () => {
    const { escape, ...plain } = Cond.like("a", "b", { escape: "!" }).toJSON();
    expect(escape).toBe("!");
    expect(Cond.like("a", "b").toJSON()).toEqual(plain);
    for (const other of ["'", "%", "a", "!!", "' OR 1=1 --", ["!"], 1, ""])
      expect(() => Condition.fromJSON({ ...plain, escape: other })).toThrow(
        "LIKE can only be escaped"
      );
  });
});
