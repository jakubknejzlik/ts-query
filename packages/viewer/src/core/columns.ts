import type { ColumnKind, FilterOperator, ViewerColumn } from "./types.js";

const KINDS: [RegExp, ColumnKind][] = [
  [/^(json|variant|super)/, "json"],
  [/^bool/, "boolean"],
  [/^(timestamp|datetime)/, "datetime"],
  [/^date$/, "date"],
  [
    /^(u?(tiny|small|medium|big|huge)?int(eger)?\d*\b|(big|small)?serial|numeric|decimal|real|double|float|number)/,
    "number",
  ],
  [/(char|text|string|uuid|enum|clob)/, "text"],
];

export function columnKind(column: ViewerColumn): ColumnKind {
  if (column.kind) return column.kind;
  const type = column.type.trim().toLowerCase();
  // An array of numbers is not a number.
  if (type.endsWith("[]")) return "other";
  return KINDS.find(([pattern]) => pattern.test(type))?.[1] ?? "other";
}

export const isSortable = (column: ViewerColumn) =>
  columnKind(column) !== "json";

const NULL_CHECKS: FilterOperator[] = ["isNull", "isNotNull"];

const OPERATORS: Record<ColumnKind, FilterOperator[]> = {
  text: ["contains", "equals", "notEquals", "startsWith", ...NULL_CHECKS],
  number: ["equals", "notEquals", "gt", "gte", "lt", "lte", ...NULL_CHECKS],
  boolean: ["isTrue", "isFalse", ...NULL_CHECKS],
  date: ["equals", "gte", "lte", ...NULL_CHECKS],
  datetime: ["gte", "lt", ...NULL_CHECKS],
  json: NULL_CHECKS,
  other: NULL_CHECKS,
};

export const filterOperators = (column: ViewerColumn): FilterOperator[] =>
  OPERATORS[columnKind(column)];

const VALUELESS: ReadonlySet<FilterOperator> = new Set([
  "isTrue",
  "isFalse",
  "isNull",
  "isNotNull",
]);

export const needsValue = (operator: FilterOperator) =>
  !VALUELESS.has(operator);

export const isCalendarDate = (value: string) => {
  const parsed = new Date(`${value}T00:00:00Z`);
  return (
    !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === value
  );
};

/**
 * Turns text typed by the user into a filter value, or returns `null` when it
 * does not fit the column.
 */
export function parseFilterValue(
  column: ViewerColumn,
  input: string
): string | number | null {
  const text = input.trim();
  if (text === "") return null;
  switch (columnKind(column)) {
    case "number": {
      if (!/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(text)) return null;
      // Long numbers stay text, so that no digit is lost.
      const digits = text.replace(/\D/g, "").replace(/^0+/, "");
      return digits.length > 15 ? text : Number(text);
    }
    case "date":
      return /^\d{4}-\d\d-\d\d$/.test(text) && isCalendarDate(text)
        ? text
        : null;
    case "datetime": {
      const match =
        /^(\d{4}-\d\d-\d\d)(?:[ T]([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?)?$/.exec(
          text
        );
      return match && isCalendarDate(match[1]!) ? text.replace("T", " ") : null;
    }
    default:
      return input;
  }
}

export function formatValue(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}
