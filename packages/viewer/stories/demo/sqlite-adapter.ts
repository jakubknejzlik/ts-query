import { Q } from "@jakub.knejzlik/ts-query";
import type { Database } from "@sqlite.org/sqlite-wasm";
import {
  toSelectQuery,
  toUpdateMutation,
  type DataAdapter,
  type ViewerColumn,
} from "../../src/core/index.js";

/**
 * Reads and changes a SQLite database that runs in the page. An application talks to its
 * server here instead: it sends the request, and the server checks it.
 */
export function sqliteAdapter(db: Database): DataAdapter {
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
    async selectRows(request) {
      const { sql, bindings } = toSelectQuery(request).toSQLWithBindings(
        Q.flavors.sqlite
      );
      return db.selectObjects(sql, bindings as never);
    },
    async updateRow(update) {
      const { sql, bindings } = toUpdateMutation(update).toSQLWithBindings(
        Q.flavors.sqlite
      );
      db.exec(sql, { bind: bindings as never });
      return db.changes() === 1;
    },
  };
}
