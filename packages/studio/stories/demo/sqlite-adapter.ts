import { Q, schemaNodeKinds } from "@jakub.knejzlik/ts-query";
import type { Database } from "@sqlite.org/sqlite-wasm";
import type { DataAdapter } from "../../src/react/index.js";

/**
 * SQLite has no enum. The demo reads the values from the condition of the
 * column: `CHECK (status IN ('new', 'paid'))`.
 */
function allowedValues(sql: string, column: string): string[] | undefined {
  const [, list] =
    sql
      .replace(/"/g, "")
      .split("CHECK (")
      .map((check) => /^(\w+) IN \(([^)]*)\)/.exec(check))
      .find((match) => match?.[1] === column)
      ?.slice(1) ?? [];
  return list?.match(/[^',\s]+/g) ?? undefined;
}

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
        allowedNodes: [
          "SelectQuery",
          "InsertMutation",
          "UpdateMutation",
          "DeleteMutation",
          ...schemaNodeKinds,
        ],
      }).toSQLWithBindings(Q.flavors.sqlite);
      const rows = db.selectObjects(sql, bindings as never);
      return { rows, affectedRows: db.changes() };
    },
    // Optional: adds row counts, the values to pick from, and columns for the
    // filter of the table list.
    async listTables() {
      const tables = db.selectArrays(
        "SELECT name, sql FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
      ) as [string, string][];
      return tables.map(([name, sql]) => ({
        name,
        columns: db
          .selectObjects("SELECT * FROM pragma_table_info(?) ORDER BY cid", [
            name,
          ])
          .map((column, _, rows) => ({
            name: String(column.name),
            type: String(column.type).toLowerCase(),
            values: allowedValues(sql, String(column.name)),
            nullable: !column.notnull && !column.pk,
            primaryKey: Boolean(column.pk),
            // SQLite numbers rows only by a single key of this type.
            autoIncrement:
              column.pk === 1 && column.type === "INTEGER" &&
              !rows.some((other) => other.pk === 2),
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
