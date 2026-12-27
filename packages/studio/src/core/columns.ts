import type {
  ColumnKind,
  FilterOperator,
  StudioColumn,
  StudioRow,
} from "./types.js";

const KINDS: [RegExp, ColumnKind][] = [
  [/^(json|variant|super)/, "json"],
  // MySQL has no boolean type and prints BOOL as tinyint(1).
  [/^(bool|tinyint\(1\))/, "boolean"],
  [/^(timestamp|datetime)/, "datetime"],
  [/^date$/, "date"],
  [
    /^(u?(tiny|small|medium|big|huge)?int(eger)?\d*\b|(big|small)?serial|numeric|decimal|real|double|float|number)/,
    "number",
  ],
  [/(char|text|string|uuid|enum|clob)/, "text"],
];

export function columnKind(column: StudioColumn): ColumnKind {
  if (column.kind) return column.kind;
  const type = column.type.trim().toLowerCase();
  // An array of numbers is not a number.
  if (type.endsWith("[]")) return "other";
  return KINDS.find(([pattern]) => pattern.test(type))?.[1] ?? "other";
}

/** Searching inside the text fails on types such as uuid in PostgreSQL. */
export const isSearchable = (column: StudioColumn) =>
  columnKind(column) === "text" &&
  /^(n?(var)?char|character|bpchar|(tiny|medium|long|ci|n)?text|string|n?clob)/i.test(
    column.type.trim()
  );

/** PostgreSQL cannot order these types, nor their arrays. */
const UNORDERED = /^(xml|point|line|lseg|box|path|polygon|circle|[xc]id)\b/i;

/** Whether the user may sort by the column. */
export const isSortable = (column: StudioColumn) =>
  columnKind(column) !== "json" &&
  !/^json/i.test(column.type.trim()) &&
  !UNORDERED.test(column.type.trim());

const ORDERED =
  /^(time|interval|bytea|inet|cidr|macaddr|bit|(var)?binary|(tiny|medium|long)?blob)\b(?!.*\[\])/i;

/**
 * Whether every database can order the column, so that Studio may sort by it
 * on its own. An unknown type would make the table impossible to open.
 */
export const isOrdered = (column: StudioColumn) =>
  isSortable(column) &&
  (columnKind(column) !== "other" || ORDERED.test(column.type.trim()));

const NULL_CHECKS: FilterOperator[] = ["isNull", "isNotNull"];

const OPERATORS: Record<ColumnKind, FilterOperator[]> = {
  text: ["equals", "notEquals", ...NULL_CHECKS],
  number: ["equals", "notEquals", "gt", "gte", "lt", "lte", ...NULL_CHECKS],
  boolean: ["isTrue", "isFalse", ...NULL_CHECKS],
  date: ["equals", "gte", "lte", ...NULL_CHECKS],
  datetime: ["gte", "lt", ...NULL_CHECKS],
  json: NULL_CHECKS,
  other: NULL_CHECKS,
};

export const filterOperators = (column: StudioColumn): FilterOperator[] =>
  isSearchable(column)
    ? ["contains", "equals", "notEquals", "startsWith", ...NULL_CHECKS]
    : OPERATORS[columnKind(column)];

const VALUELESS: ReadonlySet<FilterOperator> = new Set([
  "isTrue",
  "isFalse",
  "isNull",
  "isNotNull",
]);

export const needsValue = (operator: FilterOperator) =>
  !VALUELESS.has(operator);

export const isUuid = (text: string) =>
  /^[\da-f]{8}(-?[\da-f]{4}){3}-?[\da-f]{12}$/i.test(text);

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
  column: StudioColumn,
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
      if (/^uuid$/i.test(column.type)) return isUuid(text) ? text : null;
      return input;
  }
}

/** Databases without a boolean type return 1 and 0. */
export function readBooleans(
  columns: StudioColumn[],
  rows: StudioRow[]
): StudioRow[] {
  const names = columns
    .filter((column) => columnKind(column) === "boolean")
    .map((column) => column.name);
  if (!names.length) return rows;
  const read = (value: unknown) =>
    value === 1 || value === "1" ? true : value === 0 || value === "0" ? false : value;
  return rows.map((row) => ({
    ...row,
    ...Object.fromEntries(
      names.filter((name) => name in row).map((name) => [name, read(row[name])])
    ),
  }));
}

export function formatValue(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}
