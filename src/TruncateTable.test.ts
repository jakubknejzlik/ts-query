import { DuckDBInstance } from "@duckdb/node-api";
import { PGlite } from "@electric-sql/pglite";
import { Q, T, UnsupportedOperationError, summarize } from "./index";

describe("truncateTable", () => {
  const truncate = Q.truncateTable("app.orders");

  it("restarts automatic IDs wherever it is supported", () => {
    expect(truncate.toSQL(Q.flavors.mysql)).toBe(
      "TRUNCATE TABLE `app`.`orders`"
    );
    expect(truncate.toSQL(Q.flavors.postgres)).toBe(
      'TRUNCATE TABLE "app"."orders" RESTART IDENTITY'
    );
    expect(truncate.toSQL(Q.flavors.duckdb)).toBe(
      'TRUNCATE TABLE "app"."orders"'
    );
  });

  it("is refused on SQLite with the statement to use instead", () => {
    expect(() => truncate.toSQL(Q.flavors.sqlite)).toThrow(
      /SQLite has no TRUNCATE; Q\.delete\(table\)/
    );
    for (const flavor of [Q.flavors.sqlite, Q.flavors.awsTimestream])
      expect(() => truncate.toSQL(flavor)).toThrow(UnsupportedOperationError);
  });

  it("names its table, so that a guard can check it", () => {
    expect(summarize(truncate)).toMatchObject({
      kind: "truncate_table",
      tables: ["app.orders"],
    });
    expect(truncate.clone()).toEqual(truncate);
    for (const name of ["", "a; DROP TABLE b", 'a"b'])
      expect(() => Q.truncateTable(name)).toThrow();
  });

  it("empties a table in PostgreSQL and starts IDs from 1", async () => {
    const db = new PGlite();
    const flavor = Q.flavors.postgres;
    try {
      await db.exec(
        Q.createTable("orders")
          .column("id", T.int64(), { primaryKey: true, autoIncrement: true })
          .column("n", T.int32())
          .toSQL(flavor)
      );
      const insert = Q.insert("orders").values([{ n: 1 }, { n: 2 }]);
      await db.exec(insert.toSQL(flavor));
      await db.exec(Q.truncateTable("orders").toSQL(flavor));
      await db.exec(insert.toSQL(flavor));
      const { rows } = await db.query(
        Q.select().from("orders").orderBy("id").toSQL(flavor)
      );
      expect(rows).toEqual([
        { id: 1, n: 1 },
        { id: 2, n: 2 },
      ]);
    } finally {
      await db.close();
    }
  }, 30000);

  it("empties a table in DuckDB", async () => {
    const db = await DuckDBInstance.create(":memory:");
    const connection = await db.connect();
    const flavor = Q.flavors.duckdb;
    try {
      await connection.run(
        Q.createTable("orders").column("n", T.int32()).toSQL(flavor)
      );
      await connection.run(
        Q.insert("orders")
          .values([{ n: 1 }, { n: 2 }])
          .toSQL(flavor)
      );
      await connection.run(Q.truncateTable("orders").toSQL(flavor));
      const rows = await connection.runAndReadAll(
        Q.select().from("orders").toSQL(flavor)
      );
      expect(rows.getRowsJson()).toEqual([]);
    } finally {
      connection.closeSync();
      db.closeSync();
    }
  });
});
