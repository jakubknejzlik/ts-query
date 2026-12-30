import { Q } from "@jakub.knejzlik/ts-query";
import {
  toDeleteMutation,
  toInsertMutation,
  toRowQuery,
  toUpdateMutation,
} from "./edit.js";
import { toSelectQuery } from "./request.js";
import { ManyRowsChangedError } from "./types.js";
import type {
  DataAdapter,
  RequestOptions,
  RowsRequest,
  RowDelete,
  RowKey,
  RowUpdate,
  StructureQuery,
  StudioColumn,
  StudioForeignKey,
  StudioIndex,
  StudioRow,
  StudioTable,
} from "./types.js";

/** What the components ask for. Every request becomes one ts-query statement. */
export interface Source {
  listTables(options: RequestOptions): Promise<StudioTable[]>;
  describeTable(
    table: string,
    options: RequestOptions
  ): Promise<StudioColumn[]>;
  selectRows(
    request: RowsRequest,
    options: RequestOptions
  ): Promise<StudioRow[]>;
  /** Reads one row again. Resolves to `null` when it is gone. */
  selectRow(row: RowKey, columns: StudioColumn[]): Promise<StudioRow | null>;
  /**
   * Resolves to `false` when no row matched. Throws `ManyRowsChangedError` when
   * the update has reached more than one.
   */
  updateRow(update: RowUpdate): Promise<boolean>;
  /** Answers like `updateRow`. */
  deleteRow(row: RowDelete): Promise<boolean>;
  insertRow(table: string, values: StudioRow): Promise<void>;
  listIndexes(table: string, options: RequestOptions): Promise<StudioIndex[]>;
  listForeignKeys(
    table: string,
    options: RequestOptions
  ): Promise<StudioForeignKey[]>;
  changeStructure(query: StructureQuery): Promise<void>;
  dialect?: DataAdapter["dialect"];
  maxLimit?: number;
}

const isTrue = (value: unknown) =>
  value === true || String(value) === "1" || value === "YES";
const text = (value: unknown) =>
  value === null || value === undefined ? undefined : String(value);

/** Lower case, except for the quoted values of an enum. */
const typeText = (type: string) =>
  type.replace(/'(?:[^']|'')*'|[^']+/g, (part) =>
    part.startsWith("'") ? part : part.toLowerCase()
  );

/** The part of `CREATE INDEX … (a, b DESC) WHERE …` in brackets. */
export function indexColumns(definition: string): string | undefined {
  // A name may hold a bracket too, so quoted text is stepped over.
  const parts = definition.matchAll(/"[^"]*"|`[^`]*`|'[^']*'|[()]/g);
  let depth = 0;
  let start = 0;
  for (const { 0: part, index } of parts) {
    if (part === "(" && depth++ === 0) start = index + 1;
    if (part === ")" && --depth === 0)
      return definition.slice(start, index).replace(/["`]/g, "");
  }
  return undefined;
}

export function createSource(adapter: DataAdapter): Source {
  const read: DataAdapter["execute"] = (query, options) =>
    adapter.execute(query, options);
  const rowsOf = async (...args: Parameters<typeof read>) => {
    const { rows } = await read(...args);
    if (!rows) throw new Error("The data source returned no rows");
    return rows;
  };

  // A change that was sent must not be cancelled half way.
  const write = (query: Parameters<typeof read>[0]) =>
    read(query, { signal: new AbortController().signal });
  const writeOne = async (
    query: Parameters<typeof read>[0],
    done: "changed" | "deleted"
  ) => {
    const { affectedRows } = await write(query);
    if (affectedRows === undefined)
      throw new Error(`the data source did not say whether the row was ${done}.`);
    if (affectedRows > 1) throw new ManyRowsChangedError(affectedRows, done);
    return affectedRows === 1;
  };

  return {
    maxLimit: adapter.maxLimit,
    dialect: adapter.dialect,

    async listTables(options) {
      if (adapter.listTables) return adapter.listTables(options);
      const rows = await rowsOf(Q.showTables(), options);
      return rows.map((row) => ({
        name: String(row.table_name),
        readOnly: /view/i.test(String(row.table_type)),
      }));
    },

    async describeTable(table, options) {
      if (adapter.describeTable) return adapter.describeTable(table, options);
      const [rows, key] = await Promise.all([
        rowsOf(Q.describeTable(table), options),
        rowsOf(Q.showPrimaryKey(table), options),
      ]);
      const keys = new Set(key.map((row) => row.column_name));
      return rows.map((row) => ({
        name: String(row.column_name),
        type: typeText(String(row.data_type)),
        nullable: isTrue(row.is_nullable),
        primaryKey: keys.has(row.column_name),
        default: text(row.column_default),
        autoIncrement: isTrue(row.is_auto_increment),
      }));
    },

    selectRows: (request, options) => rowsOf(toSelectQuery(request), options),

    async selectRow(row, columns) {
      const { signal } = new AbortController();
      const query = toRowQuery(row, columns, adapter.dialect);
      return (await rowsOf(query, { signal }))[0] ?? null;
    },

    updateRow: async (update) =>
      writeOne(toUpdateMutation(update, adapter.dialect), "changed"),
    deleteRow: async (row) =>
      writeOne(toDeleteMutation(row, adapter.dialect), "deleted"),
    async insertRow(table, values) {
      await write(toInsertMutation(table, values));
    },

    async listIndexes(table, options) {
      const rows = await rowsOf(Q.showIndexes(table), options);
      return rows.map((row) => ({
        name: String(row.index_name),
        unique: isTrue(row.is_unique),
        primaryKey: isTrue(row.is_primary),
        columns: indexColumns(text(row.definition) ?? ""),
        where: text(row.predicate),
      }));
    },

    async listForeignKeys(table, options) {
      const rows = await rowsOf(Q.showForeignKeys(table), options);
      const keys = new Map<string, StudioForeignKey>();
      // One row for each column, in the order of the key.
      for (const row of rows) {
        const id = String(row.constraint_index);
        const key = keys.get(id) ?? {
          name: text(row.constraint_name),
          columns: [],
          schema: text(row.referenced_table_schema),
          table: String(row.referenced_table_name),
          referencedColumns: [],
          onDelete: String(row.on_delete),
          onUpdate: String(row.on_update),
        };
        key.columns.push(String(row.column_name));
        key.referencedColumns.push(text(row.referenced_column_name) ?? "?");
        keys.set(id, key);
      }
      return [...keys.values()];
    },

    async changeStructure(query) {
      await write(query);
    },
  };
}
