import { CreateIndex, Q } from "@jakub.knejzlik/ts-query";
import { MigrationError, ordered, type RawOptions } from "./migrate.js";
import type { Migration } from "./migration.js";

interface Column {
  name: string;
  type: string;
  nullable: boolean;
  default?: string | number | boolean | null;
  autoIncrement?: true;
  collation?: string;
}
interface ForeignKey {
  name?: string;
  columns: string[];
  references: { table: string; columns: string[]; onDelete?: string; onUpdate?: string };
}
interface Index {
  indexName: string;
  columns: { name: string; direction: string }[];
  unique: boolean;
  /** The condition of a partial index, as ts-query serializes it. */
  where?: any;
}
interface Table {
  name: string;
  columns: Column[];
  primaryKey: string[];
  unique: string[][];
  foreignKeys: ForeignKey[];
  indexes: Index[];
}

/** They change rows, not the schema. */
const DATA = ["SelectQuery", "InsertMutation", "UpdateMutation", "DeleteMutation", "truncate_table"];
/** A newer ts-query may describe more than this file does. Whatever is not here must not disappear silently. */
const TABLE_KEYS = ["type", "tableName", "columns", "ifNotExists", "primaryKey", "unique", "foreignKeys"];
const COLUMN_OPTIONS = ["nullable", "primaryKey", "autoIncrement", "default", "collation"];

function toColumn({ name, dataType, options }: any, inPrimaryKey = false): Column {
  const { kind, length, precision, scale } = dataType;
  const size = kind === "decimal" ? `(${precision},${scale})` : length === undefined ? "" : `(${length})`;
  return {
    name,
    type: kind + size,
    nullable: !(options.nullable === false || options.primaryKey || inPrimaryKey),
    // `value` is missing in the literal NULL.
    ...(options.default && { default: options.default.value ?? null }),
    ...(options.autoIncrement && { autoIncrement: true }),
    ...(options.collation && { collation: options.collation }),
  };
}

function toForeignKey(columns: string[], references: any): ForeignKey {
  const { name, table, columns: target, column, onDelete, onUpdate } = references;
  return {
    ...(name && { name }),
    columns,
    references: { table, columns: target ?? [column], ...(onDelete && { onDelete }), ...(onUpdate && { onUpdate }) },
  };
}

/** Replaces the columns of an index condition. Values are left alone, even when they look like a column. */
function mapCondition(node: any, column: (name: string) => string): any {
  const result = { ...node };
  // Q.column("name") is encoded as #name#.
  for (const key of ["key", "leftKey", "rightKey"])
    if (key in result) result[key] = column(result[key].replace(/^#(.*)#$/, "$1"));
  if (result.condition) result.condition = mapCondition(result.condition, column);
  if (result.conditions) result.conditions = result.conditions.map((c: any) => mapCondition(c, column));
  return result;
}

function indexColumns({ columns, where }: Index): string[] {
  const names = columns.map((c) => c.name);
  if (where)
    mapCondition(where, (name) => {
      names.push(name);
      return name;
    });
  return names;
}

function project(list: readonly Migration[]) {
  const tables = new Map<string, Table>();
  const notApplied: object[] = [];
  // After raw SQL nobody knows what exists, so a later operation that does not fit is not an error.
  let unknown = false;

  const foreignKeysTo = (name: string) =>
    [...tables.values()].flatMap((table) =>
      table.foreignKeys.filter((key) => key.references.table === name).map((key) => ({ table, key }))
    );

  for (const { key, statements } of list) {
    const dropped = new Set<string>();
    const fail = (reason: string) => new MigrationError("invalid", key, { cause: new Error(reason) });

    statements.forEach((statement, index) => {
      const at = { migration: key, statement: index + 1 };
      if (typeof statement === "string") {
        unknown = true;
        notApplied.push({ ...at, sql: statement });
        return;
      }
      const operation = JSON.parse(JSON.stringify(statement));
      const skip = (reason: string) => notApplied.push({ ...at, reason, operation });
      /** The schema cannot follow this operation, nor anything that depends on it. */
      const opaque = (reason: string) => {
        unknown = true;
        skip(reason);
      };
      /** Without raw SQL a conflict is a mistake. After it, the database knows better and the operation wins. */
      const conflict = (reason: string) => {
        if (!unknown) throw fail(`statement ${index + 1}: ${reason}`);
      };
      const missing = (reason: string) => {
        conflict(reason);
        skip(reason);
      };
      const unsupported = (node: any, known: string[], where: string) => {
        const extra = Object.keys(node).filter((name) => !known.includes(name));
        if (extra.length) skip(`${extra.join(", ")} of ${where} is not shown in tables`);
      };

      if (DATA.includes(operation?.type)) return;
      const { type, tableName, indexName } = operation ?? {};
      const table = tables.get(tableName);

      switch (type) {
        case "create_table": {
          if (table) {
            if (operation.ifNotExists) return;
            conflict(`table ${tableName} already exists`);
          }
          const { columns, primaryKey, unique = [], foreignKeys = [] } = operation;
          tables.set(tableName, {
            name: tableName,
            columns: columns.map((c: any) => toColumn(c, primaryKey?.includes(c.name))),
            primaryKey: primaryKey ?? columns.filter((c: any) => c.options.primaryKey).map((c: any) => c.name),
            unique,
            foreignKeys: foreignKeys.map((f: any) => toForeignKey(f.columns, f.references)),
            indexes: [],
          });
          unsupported(operation, TABLE_KEYS, `table ${tableName}`);
          for (const c of columns) unsupported(c.options, COLUMN_OPTIONS, `column ${tableName}.${c.name}`);
          return;
        }
        case "drop_table":
          if (table) {
            tables.delete(tableName);
            dropped.add(tableName);
          } else if (!operation.ifExists) missing(`table ${tableName} is not known`);
          return;
        case "create_index": {
          if (!table) return missing(`table ${tableName} is not known`);
          const { columns, unique, where } = operation;
          const created: Index = { indexName, columns, unique, ...(where && { where }) };
          if (table.indexes.some((i) => i.indexName === indexName)) {
            if (operation.ifNotExists) return;
            conflict(`index ${indexName} on ${tableName} already exists`);
          }
          const absent = indexColumns(created).find((name) => !table.columns.some((c) => c.name === name));
          if (absent) return missing(`column ${tableName}.${absent} is not known`);
          table.indexes = [...table.indexes.filter((i) => i.indexName !== indexName), created];
          return;
        }
        case "drop_index": {
          // PostgreSQL and SQLite may qualify the name with the schema of the table.
          const [name, schema] = indexName.split(".").reverse();
          const candidates = [...tables.values()].filter(
            (t) => (tableName === undefined || t.name === tableName) && (!schema || t.name.startsWith(`${schema}.`))
          );
          const owners = candidates.filter((t) => t.indexes.some((i) => i.indexName === name));
          const [owner] = owners;
          if (owners.length > 1) return missing(`index ${indexName} is on more tables, name the table with on()`);
          if (owner) owner.indexes = owner.indexes.filter((i) => i.indexName !== name);
          else if (operation.ifExists) return;
          else if (candidates.some((t) => t.unique.length))
            opaque(`index ${indexName} is not known, it may belong to a unique constraint`);
          else missing(`index ${indexName} is not known`);
          return;
        }
        case "alter_table":
          if (table) return alter(table, operation.action);
          if (!operation.ifExists) missing(`table ${tableName} is not known`);
          return;
        case "ctas":
        case "cvas":
          return opaque("the columns of a SELECT are known only to the database");
        default:
          return opaque("this version of ts-query-migrations does not know the operation");
      }

      function alter(table: Table, action: any): void {
        const find = (name: string) => table.columns.findIndex((c) => c.name === name);
        const label = (name: string) => `column ${table.name}.${name}`;
        switch (action.kind) {
          case "addColumn": {
            const { column, references } = action;
            const position = find(column.name);
            if (position >= 0) conflict(`${label(column.name)} already exists`);
            table.columns.splice(position < 0 ? table.columns.length : position, 1, toColumn(column));
            if (references) table.foreignKeys.push(toForeignKey([column.name], references));
            return unsupported(column.options, COLUMN_OPTIONS, label(column.name));
          }
          case "alterColumn": {
            const { column } = action;
            const position = find(column.name);
            if (position < 0) return missing(`${label(column.name)} is not known`);
            table.columns[position] = toColumn(column);
            return unsupported(column.options, COLUMN_OPTIONS, label(column.name));
          }
          case "dropColumn": {
            const { name } = action;
            if (find(name) < 0) return missing(`${label(name)} is not known`);
            const incoming = foreignKeysTo(table.name).filter(({ key }) => key.references.columns.includes(name));
            const users = [
              ...(table.primaryKey.includes(name) ? ["the primary key"] : []),
              ...(table.unique.some((columns) => columns.includes(name)) ? ["a unique constraint"] : []),
              ...(table.foreignKeys.some((f) => f.columns.includes(name)) ? ["a foreign key"] : []),
              ...table.indexes.filter((i) => indexColumns(i).includes(name)).map((i) => `index ${i.indexName}`),
              ...incoming.filter((i) => i.table !== table).map((i) => `a foreign key of ${i.table.name}`),
            ];
            if (users.length) conflict(`${label(name)} is still used by ${users.join(", ")}. Drop that first`);
            table.columns.splice(find(name), 1);
            if (table.primaryKey.includes(name)) table.primaryKey = [];
            table.unique = table.unique.filter((columns) => !columns.includes(name));
            table.foreignKeys = table.foreignKeys.filter((f) => !f.columns.includes(name));
            table.indexes = table.indexes.filter((i) => !indexColumns(i).includes(name));
            return;
          }
          case "renameColumn": {
            const { name, newName } = action;
            if (find(name) < 0) return missing(`${label(name)} is not known`);
            if (find(newName) >= 0) {
              conflict(`${label(newName)} already exists`);
              table.columns.splice(find(newName), 1);
            }
            const rename = (column: string) => (column === name ? newName : column);
            table.columns[find(name)]!.name = newName;
            table.primaryKey = table.primaryKey.map(rename);
            table.unique = table.unique.map((columns) => columns.map(rename));
            for (const f of table.foreignKeys) f.columns = f.columns.map(rename);
            for (const { key } of foreignKeysTo(table.name))
              key.references.columns = key.references.columns.map(rename);
            for (const i of table.indexes) {
              i.columns = i.columns.map((c) => ({ ...c, name: rename(c.name) }));
              if (i.where) i.where = mapCondition(i.where, rename);
            }
            return;
          }
          case "addForeignKey": {
            const { columns, references } = action.foreignKey;
            const absent = columns.find((name: string) => find(name) < 0);
            if (absent) return missing(`${label(absent)} is not known`);
            const { name } = references;
            if (name && table.foreignKeys.some((f) => f.name === name)) {
              conflict(`foreign key ${name} of ${table.name} already exists`);
              table.foreignKeys = table.foreignKeys.filter((f) => f.name !== name);
            }
            table.foreignKeys.push(toForeignKey(columns, references));
            return;
          }
          case "dropForeignKey": {
            const rest = table.foreignKeys.filter((f) => f.name !== action.name);
            if (rest.length < table.foreignKeys.length) table.foreignKeys = rest;
            else if (rest.some((f) => !f.name))
              opaque(`foreign key ${action.name} is not known, it may be one that got its name from the database`);
            else missing(`foreign key ${action.name} of ${table.name} is not known`);
            return;
          }
          default:
            return opaque("this version of ts-query-migrations does not know the operation");
        }
      }
    });

    // Not right after DROP TABLE, because a rebuild creates the table again in the same migration.
    for (const name of unknown ? [] : dropped) {
      const [reference] = tables.has(name) ? [] : foreignKeysTo(name);
      if (reference) throw fail(`table ${name} was dropped, but a foreign key of ${reference.table.name} refers to it`);
    }
  }
  return { tables: [...tables.values()], notApplied };
}

const byName = (a: { name: string }, b: { name: string }) => (a.name < b.name ? -1 : 1);

function toIndex(tableName: string, { indexName, columns, unique, where }: Index) {
  // Names have no spaces, so the first WHERE starts the condition.
  const node = { type: "create_index", indexName, tableName, columns, unique, ifNotExists: false, where };
  const sql = where && CreateIndex.fromJSON(node).toSQL(Q.flavors.postgres).split(" WHERE ").slice(1).join(" WHERE ");
  return { name: indexName, columns, unique, ...(sql && { where: sql }) };
}

/** A column, a key or an index stays on one line, so that the file is short and a change is one line in a diff. */
function format(value: any, depth = 0): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  const list = Array.isArray(value);
  const items = list
    ? value.map((item) => format(item, depth + 1))
    : Object.entries(value).map(([key, item]) => `${JSON.stringify(key)}: ${format(item, depth + 1)}`);
  const [open, close] = list ? "[]" : "{}";
  if (depth > 3 || (list && value.every((item) => typeof item !== "object"))) return open + items.join(", ") + close;
  const line = `\n${"  ".repeat(depth)}`;
  return `${open}${line}  ${items.join(`,${line}  `)}${line}${close}`;
}

/**
 * The content of `schema.json`: the tables that the migrations end with, for people and agents
 * to read. Needs no database. What cannot be computed, such as raw SQL, is listed in `notApplied`.
 */
export function schemaJson(list: readonly Migration[], options: RawOptions = {}): string {
  const { tables, notApplied } = project(ordered(list, options));
  const sorted = tables
    .map((table) => ({ ...table, indexes: table.indexes.map((index) => toIndex(table.name, index)).sort(byName) }))
    .sort(byName);
  return `${format({ format: 1, notApplied, tables: sorted })}\n`;
}
