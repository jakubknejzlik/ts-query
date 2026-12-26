import { formatValue } from "./columns.js";
import type { Source } from "./source.js";
import type { RowsRequest, ViewerRow } from "./types.js";

export const DEFAULT_MAX_LIMIT = 500;

export interface CollectedRows {
  rows: ViewerRow[];
  /** More rows matched than `maxRows` allowed. */
  limited: boolean;
}

/** Reads every row of a request page by page, up to `maxRows`. */
export async function collectRows(
  source: Source,
  request: RowsRequest,
  maxRows: number,
  signal: AbortSignal
): Promise<CollectedRows> {
  const rows: ViewerRow[] = [];
  const maxLimit = source.maxLimit ?? DEFAULT_MAX_LIMIT;
  for (;;) {
    const limit = Math.min(maxLimit, maxRows + 1 - rows.length);
    const page = await source.selectRows(
      { ...request, limit, offset: rows.length },
      { signal }
    );
    signal.throwIfAborted();
    rows.push(...page);
    if (rows.length > maxRows)
      return { rows: rows.slice(0, maxRows), limited: true };
    if (page.length < limit) return { rows, limited: false };
  }
}

const quote = (text: string) =>
  /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;

// Spreadsheets run text that starts like a formula, so it gets an apostrophe.
const neutralize = (text: string) =>
  /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;

const isPlainNumber = (value: unknown) =>
  typeof value === "number" ||
  typeof value === "bigint" ||
  (typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value));

const cell = (value: unknown) => {
  if (value === null || value === undefined) return "";
  const text = formatValue(value);
  return quote(isPlainNumber(value) ? text : neutralize(text));
};

export function toCsv(columns: string[], rows: ViewerRow[]): string {
  const lines = [
    columns.map((name) => quote(neutralize(name))),
    ...rows.map((row) => columns.map((name) => cell(row[name]))),
  ];
  return `\uFEFF${lines.map((line) => line.join(",")).join("\r\n")}\r\n`;
}
