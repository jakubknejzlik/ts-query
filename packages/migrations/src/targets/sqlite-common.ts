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

const SPACE = String.raw`(?:\s|--[^\n]*(?:\n|$)|/\*(?:[^*]|\*(?!/))*\*/)`;
const NAME = String.raw`"(?:[^"]|"")*"|\x60(?:[^\x60]|\x60\x60)*\x60|\[[^\]]*\]|'(?:[^']|'')*'|[^\s"\x60'\[.;/-]+`;
const DROP_TABLE = new RegExp(
  `^${SPACE}*DROP${SPACE}+TABLE(?:${SPACE}+IF${SPACE}+EXISTS)?(?![\\w$])${SPACE}*(${NAME})(?:${SPACE}*\\.${SPACE}*(${NAME}))?`,
  "i"
);

const unquote = (name: string) => {
  const quote = name[0]!;
  if (quote === "[") return name.slice(1, -1);
  return /["'`]/.test(quote) ? name.slice(1, -1).replaceAll(quote + quote, quote) : name;
};
const text = (value: string) => `'${value.replaceAll("'", "''")}'`;

/**
 * `DROP TABLE` deletes the rows first, which runs the ON DELETE actions of other tables without
 * an error. The check runs in the same transaction right before the drop, so it sees what the
 * previous statements of the migration did. It compares the schema, not the rows, so that the
 * migration fails on an empty database too.
 */
export const guardDrops = (statements: readonly string[]): string[] =>
  statements.flatMap((statement) => {
    const [, first, second] = DROP_TABLE.exec(statement) ?? [];
    if (!first) return [statement];
    const table = text(unquote(second ?? first));
    const schema = second ? unquote(first) : "main";
    const master = `"${schema.replaceAll('"', '""')}".sqlite_master`;
    // Only a trigger can RAISE an error. An invalid JSON path is an error that contains the path.
    // D1 does not allow reading its own tables, and a virtual table may need a missing module.
    const check = `
      SELECT json_extract('{}', 'DROP TABLE ' || parent || ' would change rows in ' || group_concat(child, ', ')) FROM (
        SELECT DISTINCT p.name AS parent, c.name AS child
        FROM ${master} p JOIN ${master} c JOIN pragma_foreign_key_list(c.name, ${text(schema)}) f
        WHERE p.type = 'table' AND p.name = ${table} COLLATE NOCASE
          AND c.type = 'table' AND c.name <> p.name
          AND c.name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND c.sql NOT LIKE 'CREATE VIRTUAL%'
          AND f."table" = p.name COLLATE NOCASE AND f.on_delete IN ('CASCADE', 'SET NULL', 'SET DEFAULT')
          AND (SELECT foreign_keys FROM pragma_foreign_keys)
        ORDER BY c.name
      ) GROUP BY parent`;
    return [check, statement];
  });

/** Takes the message of `guardDrops` out of the error about the JSON path. */
export function readableRefusal(error: unknown): unknown {
  const message = error instanceof Error && /DROP TABLE [^]+ would change rows in [^]+(?=')/.exec(error.message)?.[0];
  return message ? new Error(message.replaceAll("''", "'"), { cause: error }) : error;
}
