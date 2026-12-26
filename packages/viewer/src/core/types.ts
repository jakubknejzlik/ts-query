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
   * the viewer calls `describeTable` once a table is expanded or opened, and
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

/** Plain description of the rows to read. It holds no SQL. */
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

/** Plain description of a change to one row. It holds no SQL. */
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

/**
 * Connects the viewer to a data source. The source must check access and
 * validate every request itself: the viewer runs in the browser, so anything
 * it hides or refuses is not a protection.
 */
export interface DataAdapter {
  listTables(options: RequestOptions): Promise<ViewerTable[]>;
  describeTable(
    table: string,
    options: RequestOptions
  ): Promise<ViewerColumn[]>;
  /**
   * Returns at most `request.limit` rows, keyed by column name. Send integers
   * and decimals that do not fit a JavaScript number as strings, and dates and
   * times as the text the database prints.
   */
  selectRows(
    request: RowsRequest,
    options: RequestOptions
  ): Promise<ViewerRow[]>;
  /**
   * Changes one row. Return `false` when no row matched, and throw when the
   * change is refused: the message is shown to the user. Leave it out to make
   * the viewer read-only.
   */
  updateRow?(update: RowUpdate): Promise<boolean>;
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
