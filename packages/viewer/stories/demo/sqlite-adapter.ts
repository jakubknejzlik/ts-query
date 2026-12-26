import { Q } from "@jakub.knejzlik/ts-query";
import type { Database } from "@sqlite.org/sqlite-wasm";
import type { DataAdapter, ViewerColumn } from "../../src/react/index.js";

/**
 * Runs the statements of the viewer in a SQLite database in the page. An
 * application sends them to its API instead. ts-query cannot list the tables
 * of SQLite yet, so the adapter does.
 */
export function sqliteAdapter(db: Database) {
  const describe = (table: string): ViewerColumn[] =>
    db
      .selectObjects("SELECT * FROM pragma_table_info(?) ORDER BY cid", [table])
      .map((column) => ({
        name: String(column.name),
        type: String(column.type).toLowerCase(),
        nullable: !column.notnull && !column.pk,
        primaryKey: Boolean(column.pk),
      }));

  return {
    async listTables() {
      const names = db.selectValues(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
      ) as string[];
      return names.map((name) => ({
        name,
        columns: describe(name),
        rowCount: Number(
          db.selectValue(`SELECT COUNT(*) FROM "${name.replace(/"/g, '""')}"`)
        ),
      }));
    },
    async describeTable(table) {
      return describe(table);
    },
    async execute(query) {
      // What an API does: read the serialized statement, check it and run it.
      const { sql, bindings } = Q.deserialize(
        query.serialize()
      ).toSQLWithBindings(Q.flavors.sqlite);
      const rows = db.selectObjects(sql, bindings as never);
      return { rows, affectedRows: db.changes() };
    },
  } satisfies DataAdapter;
}
