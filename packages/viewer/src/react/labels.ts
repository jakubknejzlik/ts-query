import {
  columnKind,
  type FilterOperator,
  type ViewerColumn,
  type ViewerFilter,
} from "../core/index.js";

const SYMBOLS: Partial<Record<FilterOperator, string>> = {
  equals: "=",
  notEquals: "≠",
  gt: ">",
  gte: "≥",
  lt: "<",
  lte: "≤",
};

const WORDS: Record<FilterOperator, string> = {
  contains: "contains",
  startsWith: "starts with",
  equals: "equals",
  notEquals: "does not equal",
  gt: "after",
  gte: "from",
  lt: "before",
  lte: "until",
  isTrue: "is true",
  isFalse: "is false",
  isNull: "is NULL",
  isNotNull: "is not NULL",
};

export const operatorLabel = (
  column: ViewerColumn | undefined,
  operator: FilterOperator
) =>
  (column && columnKind(column) === "number" && SYMBOLS[operator]) ||
  WORDS[operator];

export const filterLabel = (
  column: ViewerColumn | undefined,
  filter: ViewerFilter
) =>
  [operatorLabel(column, filter.operator), filter.value]
    .filter((part) => part !== undefined)
    .join(" ");
