import {
  Cond,
  Q,
  type Condition,
  type DeleteMutation,
  type InsertMutation,
  type UpdateMutation,
} from "@jakub.knejzlik/ts-query";
import {
  DATETIME,
  columnKind,
  formatValue,
  isCalendarDate,
  isUuid,
  isWhole,
} from "./columns.js";
import type {
  RowDelete,
  RowUpdate,
  StudioColumn,
  StudioRow,
} from "./types.js";

const isMissing = (value: unknown): value is null | undefined =>
  value === null || value === undefined;

/** Rows are found by their primary key, so a table without one is read-only. */
export const isEditable = (column: StudioColumn) =>
  !column.primaryKey && !column.readOnly && columnKind(column) !== "other";

const compact = (text: string) => text.replace(/\s/g, "");

/** The whole value as text to read or edit. JSON is indented. */
export function valueText(column: StudioColumn, value: unknown): string {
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
  | { value: StudioRow[string]; error?: undefined }
  | { error: string };

/** Turns text typed by the user into a value for the column. */
export function parseCellValue(
  column: StudioColumn,
  input: string
): ParsedValue {
  const text = input.trim();
  switch (columnKind(column)) {
    case "number": {
      if (!/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(text))
        return { error: "Enter a number" };
      if (isWhole(column) && text.includes("."))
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
function isComparable(column: StudioColumn, value: unknown): boolean {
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

/** Whether the value may differ from the stored one because it was rounded. */
function isRounded(column: StudioColumn, value: unknown): boolean {
  if (value instanceof Date) return true;
  if (typeof value === "number")
    return Number.isInteger(value)
      ? !Number.isSafeInteger(value)
      : String(value).replace(/e.*|\D/g, "").replace(/^0+/, "").length > 15;
  // A `Date` that travelled as JSON.
  return (
    columnKind(column) === "datetime" && /\.\d{3}Z$/.test(String(value))
  );
}

/**
 * Why the row cannot be told apart from the others by its primary key, or
 * `null` when it can. An update of such a row could change another one.
 */
export function rowProblem(
  columns: StudioColumn[],
  row: StudioRow
): string | null {
  for (const column of columns) {
    if (!column.primaryKey) continue;
    const { name } = column;
    const value = row[name];
    if (isMissing(value))
      return `${name} is NULL, so other rows may have the same primary key.`;
    if (isRounded(column, value))
      return `${name} may be rounded, so the primary key could belong to another row. The API has to send large numbers and times as text.`;
    if (typeof value === "object")
      return `${name} has a value that Studio cannot look up.`;
  }
  return null;
}

const pick = (columns: StudioColumn[], row: StudioRow): StudioRow =>
  Object.fromEntries(
    columns.map(({ name }) => [name, isMissing(row[name]) ? null : row[name]])
  );

/** Documents are sent as text. */
const toStored = (value: unknown) =>
  typeof value === "object" && value !== null && !(value instanceof Date)
    ? JSON.stringify(value)
    : value ?? null;

/** What identifies the row: its key, and the `seen` columns as they were read. */
function identify(
  columns: StudioColumn[],
  row: StudioRow,
  seen: StudioColumn[]
): Pick<RowUpdate, "key" | "expected"> {
  const problem = rowProblem(columns, row);
  if (problem) throw new Error(problem);
  return {
    key: pick(
      columns.filter((column) => column.primaryKey),
      row
    ),
    expected: pick(
      seen.filter((column) => isComparable(column, row[column.name])),
      row
    ),
  };
}

/** Describes a change of `row`, as it was read, to the values in `set`. */
export function buildRowUpdate(
  table: string,
  columns: StudioColumn[],
  row: StudioRow,
  set: StudioRow
): RowUpdate {
  const changed = columns.filter((column) => column.name in set);
  return {
    table,
    ...identify(columns, row, changed),
    set: Object.fromEntries(
      changed.map(({ name }) => [name, toStored(set[name])])
    ),
  };
}

/**
 * Describes the deletion of `row`, as it was read. A row that somebody has
 * changed since then stays.
 */
export const buildRowDelete = (
  table: string,
  columns: StudioColumn[],
  row: StudioRow
): RowDelete => ({
  table,
  ...identify(
    columns,
    row,
    columns.filter((column) => !column.primaryKey)
  ),
});

const matches = ([column, value]: [string, unknown]): Condition =>
  isMissing(value)
    ? Cond.isNull(column)
    : Cond.equal(column, value as string | number | boolean);

/** The conditions that find one row, unless it is gone or has changed. */
function conditions({ key, expected }: RowDelete): Condition[] {
  const keys = Object.entries(key);
  // Without a key the statement would reach every row.
  if (keys.length === 0) throw new Error("The row needs a primary key");
  return [...keys, ...Object.entries(expected)].map(matches);
}

/**
 * Builds the ts-query UPDATE for one row. It changes nothing when the row is
 * gone or when a changed column no longer has the value the user saw.
 */
export function toUpdateMutation(update: RowUpdate): UpdateMutation {
  if (Object.keys(update.set).length === 0)
    throw new Error("An update needs at least one value");
  let query = Q.update(update.table).set(update.set as Record<string, string>);
  for (const condition of conditions(update)) query = query.where(condition);
  return query;
}

/** Builds the ts-query DELETE for one row. */
export function toDeleteMutation(row: RowDelete): DeleteMutation {
  let query = Q.delete(row.table);
  for (const condition of conditions(row)) query = query.where(condition);
  return query;
}

/** Builds the ts-query INSERT for one row. Other columns get their default. */
export function toInsertMutation(
  table: string,
  values: StudioRow
): InsertMutation {
  if (Object.keys(values).length === 0)
    throw new Error("A new row needs at least one value");
  return Q.insert(table).values([
    Object.fromEntries(
      Object.entries(values).map(([name, value]) => [name, toStored(value)])
    ),
  ]);
}
