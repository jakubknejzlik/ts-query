import type {
  AlterTable,
  CreateIndex,
  CreateTable,
  DeleteMutation,
  DescribeTable,
  DropIndex,
  DropTable,
  InsertMutation,
  SelectQuery,
  ShowForeignKeys,
  ShowIndexes,
  ShowPrimaryKey,
  ShowTables,
  TruncateTable,
  UpdateMutation,
} from "@jakub.knejzlik/ts-query";

/** What Studio needs to know about a column type to filter and format it. */
export type ColumnKind =
  | "text"
  | "number"
  | "boolean"
  | "date"
  | "datetime"
  | "time"
  | "json"
  | "other";

export interface StudioColumn {
  name: string;
  /** Database type as shown to the user, e.g. `numeric(10,2)`. */
  type: string;
  /** Overrides the kind derived from `type`. */
  kind?: ColumnKind;
  /**
   * The values the user can pick, in this order. Read from `type` when it lists
   * them, as in `enum('new','paid')`.
   */
  values?: string[];
  nullable?: boolean;
  primaryKey?: boolean;
  /** The default as the database prints it. */
  default?: string;
  /** The database numbers new rows by itself. */
  autoIncrement?: boolean;
  /** The column cannot be edited, for example because it is generated. */
  readOnly?: boolean;
}

export interface StudioTable {
  name: string;
  /** Shown next to the table name. Leave out when counting is expensive. */
  rowCount?: number;
  /**
   * Columns, when the source lists them together with the tables. Without them
   * Studio describes the table once a table is expanded or opened, and
   * the table filter can match only the columns loaded so far.
   */
  columns?: StudioColumn[];
  /** Neither rows nor structure can be edited, for example in a view. */
  readOnly?: boolean;
}

export interface StudioIndex {
  name: string;
  unique: boolean;
  primaryKey: boolean;
  /** Columns as the database prints them, e.g. `status, created_at DESC`. */
  columns?: string;
  /** Condition of a partial index. */
  where?: string;
}

export interface StudioForeignKey {
  /** Absent in databases that do not keep names. */
  name?: string;
  columns: string[];
  schema?: string;
  table: string;
  referencedColumns: string[];
  onDelete: string;
  onUpdate: string;
}

/** Databases whose limits ts-query knows. */
export type Dialect = "postgres" | "mysql" | "sqlite" | "duckdb";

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

export interface StudioFilter {
  column: string;
  operator: FilterOperator;
  /** Absent for operators without a value. */
  value?: FilterValue;
}

export interface StudioSort {
  column: string;
  direction: "asc" | "desc";
}

/** The rows to read, before they become a ts-query SELECT. */
export interface RowsRequest {
  table: string;
  columns: string[];
  filters: StudioFilter[];
  search?: { text: string; columns: string[] };
  orderBy: StudioSort[];
  limit: number;
  offset: number;
}

export type StudioRow = Record<string, unknown>;

/** A change to one row, before it becomes a ts-query UPDATE. */
export interface RowUpdate {
  table: string;
  /** Primary key of the row. */
  key: StudioRow;
  /** New values. JSON comes as text. */
  set: StudioRow;
  /**
   * Values the changed columns had when the user saw them. Write only while
   * they still match, or the change of somebody else is lost. Columns whose
   * values cannot be compared reliably, such as JSON, are left out.
   */
  expected: StudioRow;
  /**
   * Columns of `expected` that hold text. The database may take values for
   * equal that differ in letter case or accents, so they are compared exactly.
   */
  text?: string[];
}

/** One row, by its primary key. */
export type RowKey = Pick<RowUpdate, "table" | "key">;

/** The row to delete, before it becomes a ts-query DELETE. */
export type RowDelete = Omit<RowUpdate, "set">;

export interface RequestOptions {
  signal: AbortSignal;
}

/** Statements that change the structure of the database, or empty a table. */
export type StructureQuery =
  | CreateTable
  | DropTable
  | AlterTable
  | CreateIndex
  | DropIndex
  | DeleteMutation
  | TruncateTable;

/** Every ts-query statement Studio sends. */
export type StudioQuery =
  | SelectQuery
  | InsertMutation
  | UpdateMutation
  | DeleteMutation
  | ShowTables
  | DescribeTable
  | ShowPrimaryKey
  | ShowIndexes
  | ShowForeignKeys
  | StructureQuery;

export interface QueryResult {
  /**
   * Rows of a read, keyed by column name. Send integers and decimals that do
   * not fit a JavaScript number as strings, and dates and times as the text
   * the database prints.
   */
  rows?: StudioRow[];
  /**
   * Number of rows an `UPDATE` matched or a `DELETE` removed. Studio needs it to
   * see conflicts.
   */
  affectedRows?: number;
}

/**
 * Connects Studio to an API that runs ts-query. Studio does not limit
 * what is asked: the API must check every statement and refuse what the user
 * may not do.
 */
export interface DataAdapter {
  /**
   * Runs one statement, usually by sending `query.serialize()` to the API.
   * Throw when it is refused: the message is shown to the user.
   */
  execute(query: StudioQuery, options: RequestOptions): Promise<QueryResult>;
  /**
   * The database behind the API. Studio then leaves out what that database
   * cannot do, such as adding a foreign key to a column in SQLite. Without it
   * Studio offers everything and shows the error of the API.
   */
  dialect?: Dialect;
  /**
   * Replaces `Q.showTables()`, for example to add columns and row counts.
   */
  listTables?(options: RequestOptions): Promise<StudioTable[]>;
  /** Replaces `Q.describeTable()` and `Q.showPrimaryKey()`. */
  describeTable?(
    table: string,
    options: RequestOptions
  ): Promise<StudioColumn[]>;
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

/** The change was written, but not only to the row it was meant for. */
export class ManyRowsChangedError extends Error {
  constructor(count: number, done: "changed" | "deleted" = "changed") {
    super(`${count} rows were ${done} instead of one.`);
    this.name = "ManyRowsChangedError";
  }
}
