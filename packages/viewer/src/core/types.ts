import type {
  DescribeTable,
  SelectQuery,
  ShowTables,
  UpdateMutation,
} from "@jakub.knejzlik/ts-query";

/** What the viewer needs to know about a column type to filter and format it. */
export type ColumnKind =
  | "text"
  | "number"
  | "boolean"
  | "date"
  | "datetime"
  | "json"
  | "other";

export interface ViewerColumn {
  name: string;
  /** Database type as shown to the user, e.g. `numeric(10,2)`. */
  type: string;
  /** Overrides the kind derived from `type`. */
  kind?: ColumnKind;
  nullable?: boolean;
  primaryKey?: boolean;
  /** The column cannot be edited, for example because it is generated. */
  readOnly?: boolean;
}

export interface ViewerTable {
  name: string;
  /** Shown next to the table name. Leave out when counting is expensive. */
  rowCount?: number;
  /**
   * Columns, when the source lists them together with the tables. Without them
   * the viewer describes the table once a table is expanded or opened, and
   * the table filter can match only the columns loaded so far.
   */
  columns?: ViewerColumn[];
  /** Rows cannot be edited, for example in a view. */
  readOnly?: boolean;
}

export type FilterOperator =
  | "contains"
  | "startsWith"
  | "equals"
  | "notEquals"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "isTrue"
  | "isFalse"
  | "isNull"
  | "isNotNull";

export type FilterValue = string | number;

export interface ViewerFilter {
  column: string;
  operator: FilterOperator;
  /** Absent for operators without a value. */
  value?: FilterValue;
}

export interface ViewerSort {
  column: string;
  direction: "asc" | "desc";
}

/** The rows to read, before they become a ts-query SELECT. */
export interface RowsRequest {
  table: string;
  columns: string[];
  filters: ViewerFilter[];
  search?: { text: string; columns: string[] };
  orderBy: ViewerSort[];
  limit: number;
  offset: number;
}

export type ViewerRow = Record<string, unknown>;

/** A change to one row, before it becomes a ts-query UPDATE. */
export interface RowUpdate {
  table: string;
  /** Primary key of the row. */
  key: ViewerRow;
  /** New values. JSON comes as text. */
  set: ViewerRow;
  /**
   * Values the changed columns had when the user saw them. Write only while
   * they still match, or the change of somebody else is lost. Columns whose
   * values cannot be compared reliably, such as JSON, are left out.
   */
  expected: ViewerRow;
}

export interface RequestOptions {
  signal: AbortSignal;
}

/** Every ts-query statement the viewer sends. */
export type ViewerQuery =
  | SelectQuery
  | UpdateMutation
  | ShowTables
  | DescribeTable;

export interface QueryResult {
  /**
   * Rows of a read, keyed by column name. Send integers and decimals that do
   * not fit a JavaScript number as strings, and dates and times as the text
   * the database prints.
   */
  rows?: ViewerRow[];
  /** Number of rows an `UPDATE` matched. The viewer needs it to see conflicts. */
  affectedRows?: number;
}

/**
 * Connects the viewer to an API that runs ts-query. The viewer does not limit
 * what is asked: the API must check every statement and refuse what the user
 * may not do.
 */
export interface DataAdapter {
  /**
   * Runs one statement, usually by sending `query.serialize()` to the API.
   * Throw when it is refused: the message is shown to the user.
   */
  execute(query: ViewerQuery, options: RequestOptions): Promise<QueryResult>;
  /** Replaces `Q.showTables()`, which works in PostgreSQL and DuckDB. */
  listTables?(options: RequestOptions): Promise<ViewerTable[]>;
  /**
   * Replaces `Q.describeTable()`, which works in PostgreSQL and DuckDB and does
   * not return primary keys. Rows can be edited only in tables with a key.
   */
  describeTable?(
    table: string,
    options: RequestOptions
  ): Promise<ViewerColumn[]>;
  /** Most rows one request may ask for. Defaults to 500. */
  maxLimit?: number;
}

/** Throw from an adapter to show "no access" in place of a general error. */
export class AccessDeniedError extends Error {
  constructor(message = "Access denied") {
    super(message);
    this.name = "AccessDeniedError";
  }
}
