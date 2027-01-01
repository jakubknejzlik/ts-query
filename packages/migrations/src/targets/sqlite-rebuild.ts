import { Q, T } from "@jakub.knejzlik/ts-query";
import { render, type Migration, type Statement } from "../migration.js";
import { guardDrop, referencesCheck, refuse, splitTable, text, tokens, unquote } from "./sqlite-common.js";

type ColumnArguments = Parameters<ReturnType<typeof Q.createTable>["column"]>;
type References = Parameters<ReturnType<typeof Q.createTable>["foreignKey"]>[1];

/** The changes that SQLite has no ALTER TABLE for, as ts-query serializes them. */
type Action =
  | { kind: "alterColumn"; column: { name: string; dataType: ColumnArguments[1]; options: NonNullable<ColumnArguments[2]> } }
  | { kind: "addForeignKey"; foreignKey: { columns: string[]; references: References } }
  | { kind: "dropForeignKey"; name: string };

interface Change {
  table: string;
  action: Action;
  /** The new column or foreign key. */
  sql: string;
}

interface Column {
  name: string;
  type: string;
  /** Position in the primary key, or 0. */
  pk: number;
  /** Not 0 for a generated column. */
  hidden: number;
}

interface Table {
  /** As written in the database. */
  name: string;
  columns: Column[];
  /** `CREATE TABLE name`, the definitions of columns and constraints, and options such as `STRICT`. */
  head: string;
  items: string[];
  options: string;
  /** Indexes and triggers. */
  others: string[];
}

type Read = (sql: string) => Promise<unknown[]>;

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const tableSQL = ({ head, items, options }: Table) => `${head}(${items.join(",")})${options}`;

/** Returns the change when SQLite needs a rebuild for it. Throws when its definition is invalid. */
function changeOf(statement: Statement): Change | undefined {
  if (typeof statement === "string") return;
  const node = statement.toJSON() as { type?: string; tableName: string; ifExists?: boolean; action?: Action };
  const { action } = node;
  if (node.type !== "alter_table" || !action) return;
  if (!["alterColumn", "addForeignKey", "dropForeignKey"].includes(action.kind)) return;
  if (node.ifExists) throw new Error("SQLite does not support AlterTable.ifExists");
  const [table, schema] = node.tableName.split(".").reverse() as [string, string?];
  if (schema && !same(schema, "main")) throw new Error(`Cannot rebuild ${node.tableName}, only tables in the main schema`);

  // A table with nothing else in it lets ts-query write the SQL of the definition.
  let part = Q.createTable(node.tableName);
  if (action.kind === "alterColumn") {
    const { autoIncrement, ...options } = action.column.options;
    part = part.column(action.column.name, action.column.dataType, options);
  } else if (action.kind === "addForeignKey") {
    for (const name of action.foreignKey.columns) part = part.column(name, T.int32());
    part = part.foreignKey(action.foreignKey.columns, action.foreignKey.references);
  }
  const sql = action.kind === "dropForeignKey" ? "" : splitTable(part.toSQL(Q.flavors.sqlite)).at(-2)!.trim();
  return { table, action, sql };
}

/**
 * Like `render`, but a change that SQLite has no ALTER TABLE for becomes a rebuild of the table.
 * It is built from the definition in the database right before the migration.
 */
export function prepareSQLite(migration: Migration, read: Read): () => Promise<string[]> {
  const steps = migration.statements.flatMap<string | Change>(
    (statement) => changeOf(statement) ?? render({ ...migration, statements: [statement] }, Q.flavors.sqlite)
  );
  return async () => {
    const tables = new Map<string, Table>();
    const sql: string[] = [];
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i]!;
      if (typeof step === "string") {
        sql.push(...(migration.allowReferencedDrop ? [step] : guardDrop(step)));
        continue;
      }
      // Changes of one table that follow each other need only one rebuild.
      const changes = [step];
      for (let next = steps[i + 1]; next && typeof next !== "string" && same(next.table, step.table); next = steps[++i + 1])
        changes.push(next);
      const key = step.table.toLowerCase();
      const before = tables.get(key) ?? (await readTable(step.table, read));
      const after = changes.reduce(applyChange, before);
      tables.set(key, after);
      sql.push(...rebuild(before, after, changes));
    }
    return sql;
  };
}

async function readTable(name: string, read: Read): Promise<Table> {
  const objects = (await read(
    `SELECT type, name, sql FROM sqlite_master WHERE tbl_name = ${text(name)} COLLATE NOCASE AND sql IS NOT NULL ORDER BY rowid`
  )) as { type: string; name: string; sql: string }[];
  const table = objects.find(({ type }) => type === "table");
  if (!table) throw new Error(`Cannot rebuild ${name}, because it was not a table before this migration`);
  if (/^create\s+virtual/i.test(table.sql)) throw new Error(`Cannot rebuild the virtual table ${table.name}`);
  const parts = splitTable(table.sql);
  return {
    name: table.name,
    columns: (await read(
      `SELECT name, type, pk, hidden FROM pragma_table_xinfo(${text(table.name)}) ORDER BY cid`
    )) as Column[],
    head: parts[0]!,
    items: parts.slice(1, -1),
    options: parts.at(-1)!,
    others: objects.filter((object) => object !== table).map(({ sql }) => sql),
  };
}

const withoutComments = (item: string) =>
  tokens(item)
    .map((token) => (/^(--|\/\*)/.test(token) ? " " : token))
    .join("")
    .trim();

// A quoted name or string, a word, or any other single character.
const WORD = /'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|[\w$\x80-\uffff]+|\S/g;

/**
 * Splits the definition of a column before each constraint: `a INT NOT NULL CONSTRAINT x
 * REFERENCES b (c)` becomes `a INT`, `NOT NULL` and `CONSTRAINT x REFERENCES b (c)`.
 */
function clauses(item: string): string[] {
  const sql = withoutComments(item);
  let depth = 0;
  const words = [...sql.matchAll(WORD)].filter(([word]) => {
    if (word === ")") depth--;
    return word === "(" ? !depth++ : !depth;
  });
  const starts = [0];
  let named = false;
  words.forEach(({ 0: word, index }, i) => {
    const previous = words[i - 1]?.[0].toUpperCase();
    const next = words[i + 1]?.[0].toUpperCase();
    // The first word is the name of the column, and the one after CONSTRAINT its name.
    if (!previous || previous === "CONSTRAINT") return;
    if (
      /^(CONSTRAINT|PRIMARY|UNIQUE|CHECK|COLLATE|REFERENCES|GENERATED)$/i.test(word) ||
      (/^NOT$/i.test(word) && next !== "DEFERRABLE") ||
      (/^NULL$/i.test(word) && !["NOT", "SET", "DEFAULT"].includes(previous)) ||
      (/^DEFAULT$/i.test(word) && previous !== "SET") ||
      (/^AS$/i.test(word) && previous !== "ALWAYS")
    ) {
      if (!named) starts.push(index);
      named = /^CONSTRAINT$/i.test(word);
    }
  });
  return starts.map((start, i) => sql.slice(start, starts[i + 1]).trim());
}

const NAMED = /^CONSTRAINT\s*("(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|'(?:[^']|'')*'|[^\s"`'[]+)\s*/i;
const kindOf = (clause: string) => /^\w*/.exec(clause.replace(NAMED, ""))![0].toUpperCase();
const hasName = (name: string) => (clause: string) => {
  const own = NAMED.exec(clause)?.[1];
  return !!own && same(unquote(own), name);
};
/** The definitions of columns come first, those of the table after them. */
const constraints = ({ items, columns }: Table, i: number) =>
  i < columns.length ? clauses(items[i]!).slice(1) : [withoutComments(items[i]!)];
const AUTOINCREMENT = /\s+AUTOINCREMENT$/i;
const isAutoIncrement = ({ columns, items }: Table) =>
  columns.some((_, i) => clauses(items[i]!).some((clause) => kindOf(clause) === "PRIMARY" && AUTOINCREMENT.test(clause)));

function applyChange(table: Table, { action, sql }: Change): Table {
  const { name, columns, items } = table;
  if (action.kind === "addForeignKey") {
    const key = action.foreignKey.references.name;
    if (key && items.some((_, i) => constraints(table, i).some(hasName(key))))
      throw new Error(`${name} already has a constraint ${key}`);
    return { ...table, items: [...items, ` ${sql}`] };
  }

  if (action.kind === "dropForeignKey") {
    const matches = (clause: string) => hasName(action.name)(clause) && /^(FOREIGN|REFERENCES)$/.test(kindOf(clause));
    let found = false;
    const left = items.flatMap((item, i) => {
      if (!constraints(table, i).some(matches)) return [item];
      found = true;
      return i < columns.length ? [` ${clauses(item).filter((clause) => !matches(clause)).join(" ")}`] : [];
    });
    if (!found) throw new Error(`${name} has no foreign key ${action.name}`);
    return { ...table, items: left };
  }

  const { options } = action.column;
  const index = columns.findIndex((column) => same(column.name, action.column.name));
  const column = columns[index];
  if (!column) throw new Error(`${name} has no column ${action.column.name}`);
  if (column.hidden) throw new Error(`Cannot change the generated column ${name}.${column.name}`);
  if (column.pk && options.nullable) throw new Error(`${name}.${column.name} is in the primary key, so it cannot be nullable`);
  // The new definition replaces the type, nullability, default and collation. Keys and checks stay.
  const kept = clauses(items[index]!)
    .slice(1)
    .filter((clause) => ["PRIMARY", "UNIQUE", "CHECK", "REFERENCES"].includes(kindOf(clause)))
    .map((clause) =>
      kindOf(clause) === "PRIMARY"
        ? clause.replace(AUTOINCREMENT, "") + (options.autoIncrement ? " AUTOINCREMENT" : "")
        : clause
    );
  if (options.autoIncrement && !kept.some((clause) => kindOf(clause) === "PRIMARY"))
    throw new Error(`${name}.${column.name} cannot be autoIncrement, because it was not created with primaryKey: true`);
  const type = clauses(sql)[0]!.replace(/^`[^`]*`\s*/, "");
  return {
    ...table,
    columns: columns.map((c) => (c === column ? { ...c, type } : c)),
    items: items.map((item, i) => (i === index ? ` ${[sql, ...kept].join(" ")}` : item)),
  };
}

/** What `typeof` returns for values that belong to a type. Others would stay in the column as they are. */
const STORED_AS: Record<string, string[]> = {
  boolean: ["integer"],
  int32: ["integer"],
  int64: ["integer"],
  float64: ["real"],
  string: ["text"],
};

function rebuild(before: Table, after: Table, changes: Change[]): string[] {
  const { name, others } = after;
  const [table, copy] = [quote(name), quote(`_rebuild_${name}`)];
  const columns = after.columns.filter((column) => !column.hidden).map((column) => quote(column.name)).join(", ");
  const definitions = [tableSQL(before), ...others];
  const objects = `(SELECT count(*) FROM sqlite_master WHERE tbl_name = ${text(name)} AND sql IS NOT NULL`;
  const keepsSequence = isAutoIncrement(before) && isAutoIncrement(after);
  const altered = new Map(
    changes.flatMap(({ action }) => (action.kind === "alterColumn" ? [[action.column.name.toLowerCase(), action.column]] : []))
  );
  return [
    // The new table comes from what was read before the migration, so nothing may have changed since.
    `SELECT ${refuse(text(`${name} was changed earlier in the same migration. Move the change that rebuilds it to the next migration`))}
      WHERE ${objects}) <> ${definitions.length} OR ${objects} AND sql IN (${definitions.map(text).join(", ")})) <> ${definitions.length}`,
    referencesCheck(name, "Rebuilding"),
    // References without an action are checked at the end, when the rows are back. The table gets its
    // original name at once, because renaming would leave the checks unsatisfied on D1.
    "PRAGMA defer_foreign_keys = ON",
    `CREATE TABLE ${copy} AS SELECT ${columns} FROM ${table}`,
    // Dropping the table forgets its highest ID, and the ID of a deleted row would be used again.
    ...(keepsSequence
      ? [`INSERT INTO sqlite_sequence (name, seq) SELECT ${text(`_rebuild_${name}`)}, seq FROM sqlite_sequence WHERE name = ${text(name)}`]
      : []),
    `DROP TABLE ${table}`,
    tableSQL(after),
    `INSERT INTO ${table} (${columns}) SELECT ${columns} FROM ${copy}`,
    ...(keepsSequence
      ? [
          `DELETE FROM sqlite_sequence WHERE name = ${text(name)}`,
          `UPDATE sqlite_sequence SET name = ${text(name)} WHERE name = ${text(`_rebuild_${name}`)}`,
        ]
      : []),
    `DROP TABLE ${copy}`,
    ...[...altered.values()].flatMap((column) => {
      const index = after.columns.findIndex((c) => same(c.name, column.name));
      const { name: columnName, type } = after.columns[index]!;
      if (same(before.columns[index]!.type, type)) return [];
      const stored = ["null", ...STORED_AS[column.dataType.kind]!].map(text).join(", ");
      return [
        `SELECT ${refuse(text(`${name}.${columnName} has values that do not fit ${type}`))} FROM ${table} WHERE typeof(${quote(columnName)}) NOT IN (${stored}) LIMIT 1`,
      ];
    }),
    // The commit would fail too, but D1 reports only an internal error then.
    `SELECT ${refuse(`${text(`${name} has rows without a matching row in `)} || parent`)} FROM pragma_foreign_key_check(${text(name)})
      WHERE (SELECT foreign_keys FROM pragma_foreign_keys) LIMIT 1`,
    // Last, so that the triggers do not run for the copied rows.
    ...others,
  ];
}
