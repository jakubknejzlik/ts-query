import { Q, schemaNodeKinds } from "@jakub.knejzlik/ts-query";
import type { Database } from "@sqlite.org/sqlite-wasm";
import type { DataAdapter } from "../../src/react/index.js";

/**
 * Runs the statements of Studio in a SQLite database in the page. An
 * application sends them to its API instead.
 */
export function sqliteAdapter(db: Database) {
  return {
    dialect: "sqlite",
    async execute(query) {
      // What an API does: read the serialized statement, check it and run it.
      const { sql, bindings } = Q.deserialize(query.serialize(), {
        allowRaw: false,
        allowedNodes: ["SelectQuery", "UpdateMutation", ...schemaNodeKinds],
      }).toSQLWithBindings(Q.flavors.sqlite);
      const rows = db.selectObjects(sql, bindings as never);
      return { rows, affectedRows: db.changes() };
    },
    // Optional: adds row counts, and columns for the filter of the table list.
    async listTables() {
      const names = db.selectValues(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
      ) as string[];
      return names.map((name) => ({
        name,
        columns: db
          .selectObjects("SELECT * FROM pragma_table_info(?) ORDER BY cid", [
            name,
          ])
          .map((column) => ({
            name: String(column.name),
            type: String(column.type).toLowerCase(),
            nullable: !column.notnull && !column.pk,
            primaryKey: Boolean(column.pk),
            default:
              column.dflt_value === null
                ? undefined
                : String(column.dflt_value),
          })),
        rowCount: Number(
          db.selectValue(`SELECT COUNT(*) FROM "${name.replace(/"/g, '""')}"`)
        ),
      }));
    },
  } satisfies DataAdapter;
}
