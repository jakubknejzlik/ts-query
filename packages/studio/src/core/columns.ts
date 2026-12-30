import { Bytes, isBinary, toBytes } from "./bytes.js";
import type {
  ColumnKind,
  Dialect,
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
  [/^time/, "time"],
  [
    /^(u?(tiny|small|medium|big|huge)?int(eger)?\d*\b|(big|small)?serial|numeric|decimal|real|double|float|number)/,
    "number",
  ],
  [/(char|text|string|uuid|enum|clob)/, "text"],
];

const ESCAPED: Record<string, string> = { n: "\n", r: "\r", 0: "\0" };

/** The values the user can pick, or `undefined` when any value may be typed. */
export function columnValues(column: StudioColumn): string[] | undefined {
  if (column.values) return column.values.length ? column.values : undefined;
  // MySQL and DuckDB print the values as a part of the type.
  const list = /^enum\s*\(((?:\s*'(?:[^']|'')*'\s*,?)+)\)$/i.exec(
    column.type.trim()
  )?.[1];
  if (!list) return undefined;
  const values = list
    .match(/'(?:[^']|'')*'/g)!
    .map((value) => value.slice(1, -1).replace(/''/g, "'"));
  // Only MySQL escapes a backslash and a line break. It has no space after the
  // comma, unlike DuckDB.
  return list.includes("', '")
    ? values
    : values.map((value) =>
        value.replace(/\\(.)/g, (_, char: string) => ESCAPED[char] ?? char)
      );
}

export function columnKind(column: StudioColumn): ColumnKind {
  if (column.kind) return column.kind;
  const type = column.type.trim().toLowerCase();
  // An array of numbers is not a number.
  if (type.endsWith("[]")) return "other";
  return (
    KINDS.find(([pattern]) => pattern.test(type))?.[1] ??
    (column.values ? "text" : "other")
  );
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
  /^(interval|bytea|inet|cidr|macaddr|bit|(var)?binary|(tiny|medium|long)?blob)\b(?!.*\[\])/i;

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
  time: ["gte", "lt", ...NULL_CHECKS],
  json: NULL_CHECKS,
  other: NULL_CHECKS,
};

export const filterOperators = (column: StudioColumn): FilterOperator[] =>
  !isSearchable(column)
    ? OPERATORS[columnKind(column)]
    : columnValues(column)
    ? ["equals", "notEquals", "contains", "startsWith", ...NULL_CHECKS]
    : ["contains", "equals", "notEquals", "startsWith", ...NULL_CHECKS];

const VALUELESS: ReadonlySet<FilterOperator> = new Set([
  "isTrue",
  "isFalse",
  "isNull",
  "isNotNull",
]);

export const needsValue = (operator: FilterOperator) =>
  !VALUELESS.has(operator);

/** Whether a column of whole numbers only. */
export const isWhole = (column: StudioColumn) =>
  /int|serial/i.test(column.type);

export const DATETIME =
  /^(\d{4}-\d\d-\d\d)[ T]([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d{1,9})?)?(Z|[+-]\d\d(:?\d\d)?)?$/;

/**
 * Whether the text is a time for the column. MySQL also keeps spans of time in
 * it, such as `-12:30:00` or `100:00:00`; other databases refuse those.
 */
export function isTime(column: StudioColumn, text: string): boolean {
  const match =
    /^-?\d{1,3}:[0-5]\d(:[0-5]\d(\.\d{1,9})?)?(Z|[+-]\d\d(:?\d\d){0,2})?$/.exec(
      text
    );
  // Without a time zone in the column, databases ignore it.
  return !!match && (!match[3] || /with time zone|timetz/i.test(column.type));
}

export const isUuid = (text: string) =>
  /^[\da-f]{8}(-?[\da-f]{4}){3}-?[\da-f]{12}$/i.test(text);

export const isCalendarDate = (value: string) => {
  const parsed = new Date(`${value}T00:00:00Z`);
  return (
    !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === value
  );
};

/** The text of a field as the value of a native date or time picker. */
export function pickerValue(column: StudioColumn, text: string): string {
  if (columnKind(column) === "time")
    return /^([01]\d|2[0-3]):[0-5]\d(?!\d)/.exec(text.trim())?.[0] ?? "";
  const [, date, time = "00:00"] =
    /^(\d{4}-\d\d-\d\d)(?:[ T](\d\d:\d\d).*)?$/.exec(text.trim()) ?? [];
  if (!date || !isCalendarDate(date)) return "";
  return columnKind(column) === "date" ? date : `${date}T${time}`;
}

/**
 * Puts a picked time into the text of a field. A picker knows no seconds and no
 * time zone, so the text keeps its own unless another time was picked.
 */
export function pickedTime(text: string, picked: string): string {
  const minutes = picked.slice(0, 5);
  const [, before, seconds = "", zone = ""] =
    /^(\d\d:\d\d)(:[\d.]+)?(.*)$/.exec(text.trim()) ?? [];
  return `${minutes}${before === minutes ? seconds : seconds && ":00"}${zone}`;
}

/** Puts a picked date, with or without a time, into the text of a field. */
export function pickedDate(text: string, picked: string): string {
  const [date, time] = picked.split("T");
  if (!time) return date!;
  const [, separator = " ", rest = ""] =
    /^\S{10}([ T])(.*)$/.exec(text.trim()) ?? [];
  return `${date}${separator}${pickedTime(rest, time)}`;
}

/**
 * Turns text typed by the user into a filter value, or returns `null` when it
 * does not fit the column.
 */
export function parseFilterValue(
  column: StudioColumn,
  input: string
): string | number | null {
  // An enum may contain an empty value.
  if (columnKind(column) === "text" && columnValues(column)?.includes(input))
    return input;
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
      const match = /^(\d{4}-\d\d-\d\d)$/.exec(text) ?? DATETIME.exec(text);
      if (!match || !isCalendarDate(match[1]!)) return null;
      // Without a time zone in the column, databases ignore or misread it.
      if (match[5] && !/with time zone|timestamptz/i.test(column.type))
        return null;
      return text.replace("T", " ");
    }
    case "time":
      return isTime(column, text) ? text : null;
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

/**
 * Rows as Studio works with them. Bytes are read only when the dialect is
 * known, because each database takes them back in its own way.
 */
export function readRows(
  columns: StudioColumn[],
  rows: StudioRow[],
  dialect?: Dialect
): StudioRow[] {
  const names = dialect
    ? columns.filter(isBinary).map((column) => column.name)
    : [];
  return readBooleans(columns, rows).map((row) =>
    names.length
      ? {
          ...row,
          ...Object.fromEntries(
            names
              .filter((name) => name in row)
              .map((name) => [name, toBytes(row[name]) ?? row[name]])
          ),
        }
      : row
  );
}

export function formatValue(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Bytes) return value.toString();
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}
