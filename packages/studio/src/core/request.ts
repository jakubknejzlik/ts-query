import { Cond, Q, type Condition, type SelectQuery } from "@jakub.knejzlik/ts-query";
import { isOrdered, isSearchable } from "./columns.js";
import type {
  RowsRequest,
  StudioColumn,
  StudioFilter,
  StudioSort,
} from "./types.js";

export interface ViewState {
  table: string;
  filters: StudioFilter[];
  search: string;
  sort: StudioSort | null;
  page: number;
  pageSize: number;
}

const MAX_ORDER_COLUMNS = 8;

/**
 * Orders by the chosen column, then by the primary key. Without a key it uses
 * other columns, so equal rows do not move between pages.
 */
function stableOrder(
  columns: StudioColumn[],
  sort: StudioSort | null
): StudioSort[] {
  const keys = columns.filter((column) => column.primaryKey);
  const rest = keys.length ? keys : columns.filter(isOrdered);
  return [
    ...(sort ? [sort] : []),
    ...rest
      .filter((column) => column.name !== sort?.column)
      .map((column) => ({ column: column.name, direction: "asc" as const })),
  ].slice(0, Math.max(MAX_ORDER_COLUMNS, keys.length + 1));
}

/** Asks for one row more than a page holds, to learn whether another follows. */
export function buildRowsRequest(
  state: ViewState,
  columns: StudioColumn[]
): RowsRequest {
  const text = state.search.trim();
  const searchable = columns
    .filter(isSearchable)
    .map((column) => column.name);
  return {
    table: state.table,
    columns: columns.map((column) => column.name),
    filters: state.filters,
    ...(text && searchable.length
      ? { search: { text, columns: searchable } }
      : {}),
    orderBy: stableOrder(columns, state.sort),
    limit: state.pageSize + 1,
    offset: state.page * state.pageSize,
  };
}

/** Finds the text as it was typed: `%` and `_` stand for themselves. */
function matchText(column: string, text: string, before: "" | "%"): Condition {
  const escaped = text.replace(/[!%_]/g, "!$&");
  return Cond.ilike(
    column,
    `${before}${escaped}%`,
    // Without an escape character of its own, PostgreSQL and MySQL take `\`.
    /[!%_\\]/.test(text) ? { escape: "!" } : undefined
  );
}

export function filterCondition({ column, operator, value }: StudioFilter): Condition {
  switch (operator) {
    case "isNull":
      return Cond.isNull(column);
    case "isNotNull":
      return Cond.isNotNull(column);
    case "isTrue":
      return Cond.equal(column, true);
    case "isFalse":
      return Cond.equal(column, false);
  }
  if (value === undefined)
    throw new Error(`Filter on ${column} needs a value`);
  switch (operator) {
    case "contains":
      return matchText(column, String(value), "%");
    case "startsWith":
      return matchText(column, String(value), "");
    case "equals":
      return Cond.equal(column, value);
    case "notEquals":
      return Cond.notEqual(column, value);
    case "gt":
      return Cond.greaterThan(column, value);
    case "gte":
      return Cond.greaterThanOrEqual(column, value);
    case "lt":
      return Cond.lessThan(column, value);
    case "lte":
      return Cond.lessThanOrEqual(column, value);
  }
}

/** Builds the ts-query SELECT for a request. */
export function toSelectQuery(request: RowsRequest): SelectQuery {
  let query = Q.select()
    .from(request.table)
    .addFields(request.columns.map((name) => ({ name })));
  for (const filter of request.filters)
    query = query.where(filterCondition(filter));
  const { search } = request;
  if (search)
    query = query.where(
      Cond.or(
        search.columns.map((column) => matchText(column, search.text, "%"))
      )
    );
  for (const { column, direction } of request.orderBy)
    query = query.orderBy(column, direction === "asc" ? "ASC" : "DESC");
  return query.limit(request.limit).offset(request.offset);
}
