import { Cond, Q, type Condition, type SelectQuery } from "@jakub.knejzlik/ts-query";
import { columnKind, isOrdered, isSearchable } from "./columns.js";
import type {
  RowsRequest,
  StudioColumn,
  StudioFilter,
  StudioIndex,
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

/** The order an index keeps, or `null` when it cannot serve every row. */
function indexOrder(
  index: StudioIndex,
  columns: StudioColumn[]
): StudioSort[] | null {
  if (!index.columns || index.where) return null;
  const order: StudioSort[] = [];
  for (const part of index.columns.split(", ")) {
    // Anything else is an expression or has an order of its own.
    const [, name, descending] = /^(.+?)( DESC)?$/.exec(part)!;
    const column = columns.find((item) => item.name === name);
    if (!column || !isOrdered(column)) return null;
    order.push({ column: column.name, direction: descending ? "desc" : "asc" });
  }
  return order;
}

/**
 * The order of a table without a primary key. A unique index without NULL is as
 * good as a key. Any other index goes before the rest of the columns:
 * PostgreSQL then reads only the start of it, not the whole table.
 */
function keylessOrder(
  columns: StudioColumn[],
  indexes: StudioIndex[]
): StudioSort[] {
  const usable = indexes.flatMap((index) => {
    const order = indexOrder(index, columns);
    return order ? [{ unique: index.unique, order }] : [];
  });
  const required = ({ column }: StudioSort) =>
    columns.some((item) => item.name === column && item.nullable === false);
  const key = usable.find((item) => item.unique && item.order.every(required));
  if (key) return key.order;
  // Many rows share a text such as a status, but few share a time or a number.
  const first =
    usable.find(({ unique }) => unique) ??
    usable.find(({ order }) =>
      columns.some(
        (item) => item.name === order[0]!.column && columnKind(item) !== "text"
      )
    ) ??
    usable[0];
  const order = first?.order ?? [];
  return [
    ...order,
    ...columns
      .filter((item) => isOrdered(item))
      .filter(({ name }) => !order.some(({ column }) => column === name))
      .map(({ name }) => ({ column: name, direction: "asc" as const })),
  ].slice(0, Math.max(MAX_ORDER_COLUMNS, order.length));
}

/**
 * Orders by the chosen column, then by the primary key. Without a key it uses
 * other columns, so equal rows do not move between pages.
 */
function stableOrder(
  columns: StudioColumn[],
  sort: StudioSort | null,
  indexes: StudioIndex[]
): StudioSort[] {
  const keys = columns
    .filter((column) => column.primaryKey)
    .map(({ name }) => ({ column: name, direction: "asc" as const }));
  const rest = keys.length ? keys : keylessOrder(columns, indexes);
  return sort
    ? [sort, ...rest.filter(({ column }) => column !== sort.column)]
    : rest;
}

/** Asks for one row more than a page holds, to learn whether another follows. */
export function buildRowsRequest(
  state: ViewState,
  columns: StudioColumn[],
  /** Indexes of a table without a primary key, when they are known. */
  indexes: StudioIndex[] = []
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
    orderBy: stableOrder(columns, state.sort, indexes),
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
