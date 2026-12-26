import {
  Cond,
  Q,
  type Condition,
  type UpdateMutation,
} from "@jakub.knejzlik/ts-query";
import { columnKind, formatValue, isCalendarDate, isUuid } from "./columns.js";
import type { RowUpdate, ViewerColumn, ViewerRow } from "./types.js";

const isMissing = (value: unknown): value is null | undefined =>
  value === null || value === undefined;

/** Rows are found by their primary key, so a table without one is read-only. */
export const isEditable = (column: ViewerColumn) =>
  !column.primaryKey && !column.readOnly && columnKind(column) !== "other";

const compact = (text: string) => text.replace(/\s/g, "");

/** The whole value as text to read or edit. JSON is indented. */
export function valueText(column: ViewerColumn, value: unknown): string {
  if (isMissing(value)) return "";
  if (columnKind(column) !== "json") return formatValue(value);
  if (typeof value !== "string") return JSON.stringify(value, null, 2);
  try {
    const indented = JSON.stringify(JSON.parse(value), null, 2);
    // Parsing rounds long numbers, and saving the result would lose digits.
    return compact(indented) === compact(value) ? indented : value;
  } catch {
    return value;
  }
}

export type ParsedValue =
  | { value: ViewerRow[string]; error?: undefined }
  | { error: string };

const DATETIME =
  /^(\d{4}-\d\d-\d\d)[ T]([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d{1,9})?)?(Z|[+-]\d\d(:?\d\d)?)?$/;

/** Turns text typed by the user into a value for the column. */
export function parseCellValue(
  column: ViewerColumn,
  input: string
): ParsedValue {
  const text = input.trim();
  switch (columnKind(column)) {
    case "number": {
      if (!/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(text))
        return { error: "Enter a number" };
      if (/int|serial/i.test(column.type) && text.includes("."))
        return { error: "Enter a whole number" };
      const digits = text.replace(/\D/g, "").replace(/^0+/, "");
      // Long numbers stay text, so that no digit is lost.
      return { value: digits.length > 15 ? text : Number(text) };
    }
    case "boolean": {
      const word = text.toLowerCase();
      return word === "true" || word === "false"
        ? { value: word === "true" }
        : { error: "Enter true or false" };
    }
    case "date":
      return /^\d{4}-\d\d-\d\d$/.test(text) && isCalendarDate(text)
        ? { value: text }
        : { error: "Use YYYY-MM-DD" };
    case "datetime": {
      const match = DATETIME.exec(text);
      return match && isCalendarDate(match[1]!)
        ? { value: text }
        : { error: "Use YYYY-MM-DD HH:MM" };
    }
    case "json":
      try {
        JSON.parse(text);
        return { value: text };
      } catch {
        return { error: "This is not valid JSON" };
      }
    default:
      if (/^uuid$/i.test(column.type))
        return isUuid(text) ? { value: text } : { error: "Enter a UUID" };
      return { value: input };
  }
}

/**
 * Whether the database can find the value again with `=`. JSON often has no
 * equality, floats are rounded for display, and a `Date` or its JSON form has
 * dropped the microseconds.
 */
function isComparable(column: ViewerColumn, value: unknown): boolean {
  if (isMissing(value)) return true;
  if (typeof value === "object") return false;
  switch (columnKind(column)) {
    case "json":
    case "other":
      return false;
    case "number":
      return !/real|double|float/i.test(column.type);
    case "datetime":
      return !/\.\d{3}Z$/.test(String(value));
    default:
      return true;
  }
}

const pick = (columns: ViewerColumn[], row: ViewerRow): ViewerRow =>
  Object.fromEntries(
    columns.map(({ name }) => [name, isMissing(row[name]) ? null : row[name]])
  );

/** Describes a change of `row`, as it was read, to the values in `set`. */
export function buildRowUpdate(
  table: string,
  columns: ViewerColumn[],
  row: ViewerRow,
  set: ViewerRow
): RowUpdate {
  const changed = columns.filter((column) => column.name in set);
  return {
    table,
    key: pick(
      columns.filter((column) => column.primaryKey),
      row
    ),
    set: Object.fromEntries(
      changed.map(({ name }) => {
        const value = set[name];
        const isDocument =
          typeof value === "object" &&
          value !== null &&
          !(value instanceof Date);
        return [name, isDocument ? JSON.stringify(value) : value ?? null];
      })
    ),
    expected: pick(
      changed.filter((column) => isComparable(column, row[column.name])),
      row
    ),
  };
}

const matches = ([column, value]: [string, unknown]): Condition =>
  isMissing(value)
    ? Cond.isNull(column)
    : Cond.equal(column, value as string | number | boolean);

/**
 * Builds the ts-query UPDATE for one row. It changes nothing when the row is
 * gone or when a changed column no longer has the value the user saw.
 */
export function toUpdateMutation(update: RowUpdate): UpdateMutation {
  const key = Object.entries(update.key);
  if (key.length === 0) throw new Error("An update needs a primary key");
  if (Object.keys(update.set).length === 0)
    throw new Error("An update needs at least one value");
  let query = Q.update(update.table).set(update.set as Record<string, string>);
  for (const entry of [...key, ...Object.entries(update.expected)])
    query = query.where(matches(entry));
  return query;
}
