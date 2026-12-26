import { Q } from "@jakub.knejzlik/ts-query";
import { toUpdateMutation } from "./edit.js";
import { toSelectQuery } from "./request.js";
import type {
  DataAdapter,
  RequestOptions,
  RowsRequest,
  RowUpdate,
  StudioColumn,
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
  /** Resolves to `false` when no row matched. */
  updateRow(update: RowUpdate): Promise<boolean>;
  maxLimit?: number;
}

export function createSource(adapter: DataAdapter): Source {
  const read: DataAdapter["execute"] = (query, options) =>
    adapter.execute(query, options);
  const rowsOf = async (...args: Parameters<typeof read>) => {
    const { rows } = await read(...args);
    if (!rows) throw new Error("The data source returned no rows");
    return rows;
  };

  return {
    maxLimit: adapter.maxLimit,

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
      const rows = await rowsOf(Q.describeTable(table), options);
      return rows.map((row) => ({
        name: String(row.column_name),
        type: String(row.data_type).toLowerCase(),
        nullable: row.is_nullable === "YES" || row.is_nullable === true,
      }));
    },

    selectRows: (request, options) => rowsOf(toSelectQuery(request), options),

    async updateRow(update) {
      // A change that was sent must not be cancelled half way.
      const { signal } = new AbortController();
      const { affectedRows } = await read(toUpdateMutation(update), { signal });
      if (affectedRows === undefined)
        throw new Error(
          "the data source did not say whether the row was changed."
        );
      return affectedRows > 0;
    },
  };
}
