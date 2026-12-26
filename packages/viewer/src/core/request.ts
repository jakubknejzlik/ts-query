import { Cond, Q, type Condition, type SelectQuery } from "@jakub.knejzlik/ts-query";
import { columnKind, isSortable } from "./columns.js";
import type {
  RowsRequest,
  ViewerColumn,
  ViewerFilter,
  ViewerSort,
} from "./types.js";

export interface ViewState {
  table: string;
  filters: ViewerFilter[];
  search: string;
  sort: ViewerSort | null;
  page: number;
  pageSize: number;
}

const MAX_ORDER_COLUMNS = 8;

/**
 * Orders by the chosen column, then by the primary key. Without a key it uses
 * other sortable columns, so equal rows do not move between pages.
 */
function stableOrder(
  columns: ViewerColumn[],
  sort: ViewerSort | null
): ViewerSort[] {
  const keys = columns.filter((column) => column.primaryKey);
  const rest = keys.length ? keys : columns.filter(isSortable);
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
  columns: ViewerColumn[]
): RowsRequest {
  const text = state.search.trim();
  const searchable = columns
    .filter((column) => columnKind(column) === "text")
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

function filterCondition({ column, operator, value }: ViewerFilter): Condition {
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
      return Cond.ilike(column, `%${value}%`);
    case "startsWith":
      return Cond.ilike(column, `${value}%`);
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

/** Builds the ts-query SELECT for a request, for adapters that send queries. */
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
        search.columns.map((column) => Cond.ilike(column, `%${search.text}%`))
      )
    );
  for (const { column, direction } of request.orderBy)
    query = query.orderBy(column, direction === "asc" ? "ASC" : "DESC");
  return query.limit(request.limit).offset(request.offset);
}
