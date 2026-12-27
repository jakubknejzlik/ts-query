import type { SchemaItem } from "../target.js";

export const SQLITE_LEDGER =
  "CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, checksum TEXT NOT NULL, applied_at TEXT NOT NULL)";

export interface SQLiteObject {
  type: string;
  tbl_name: string;
  sql: string;
}
export const SQLITE_SCHEMA = `
  SELECT type, tbl_name, sql FROM sqlite_master
  WHERE sql IS NOT NULL AND tbl_name <> '_migrations'
    AND tbl_name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND tbl_name NOT LIKE 'sqlite\\_%' ESCAPE '\\'`;

/**
 * The pragmas do not know collations, checks, generated expressions or AUTOINCREMENT, so
 * tables are compared by the text of each definition. The order of columns does not matter.
 */
export const sqliteSchema = (objects: readonly SQLiteObject[]): SchemaItem[] =>
  objects
    .flatMap(({ type, tbl_name: table, sql }) =>
      (type === "table" && !/^create\s+virtual/i.test(sql) ? definitions(sql) : [sql]).map((item) => ({
        table,
        kind: type === "table" ? "definition" : type,
        item,
      }))
    )
    .sort((a, b) => (lineOf(a) < lineOf(b) ? -1 : 1));

const lineOf = ({ table, kind, item }: SchemaItem) => `${table}\0${kind}\0${item}`;

// A quoted name or string, a comment, or any other single character.
const TOKEN = /'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|--[^\n]*|\/\*[^]*?\*\/|[^]/g;

/** `CREATE TABLE t (a INT, CHECK (a > 1)) STRICT` becomes `a INT`, `CHECK (a > 1)` and `STRICT`. */
export function definitions(sql: string): string[] {
  const items = [""];
  let depth = 0;
  for (const [token] of sql.matchAll(TOKEN)) {
    if (token === ")") depth--;
    if ((token === "(" && depth === 0) || (token === ")" && depth === 0) || (token === "," && depth === 1)) items.push("");
    else items[items.length - 1] += token;
    if (token === "(") depth++;
  }
  // The first part is CREATE TABLE with the name, which `table` already has.
  return items
    .slice(1)
    .map((item) => item.trim())
    .filter(Boolean);
}
