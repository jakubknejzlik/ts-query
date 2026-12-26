import { assertSerializationVersion } from "./deserialize";
import {
  columnDefinition,
  columnNames,
  ddlIdentifier,
  ddlObject,
  hasDuplicateNames,
  indexColumn,
  invalidDdl,
} from "./ddl-types";

import { indexConditionSQL } from "./index-condition";

export const schemaNodeKinds = Object.freeze([
  "create_table",
  "drop_table",
  "alter_table",
  "show_schemas",
  "show_tables",
  "describe_table",
  "show_columns",
  "show_primary_key",
  "create_index",
  "drop_index",
  "show_indexes",
] as const);
export type SchemaNodeKind = (typeof schemaNodeKinds)[number];
export function isSchemaNodeKind(kind: unknown): kind is SchemaNodeKind {
  return schemaNodeKinds.includes(kind as SchemaNodeKind);
}
export function booleanFlag(value: unknown): void {
  if (typeof value !== "boolean") invalidDdl("Expected boolean flag");
}
export function validateColumn(value: any): void {
  ddlObject(value, ["name", "dataType", "options"]);
  if (value.options === undefined) invalidDdl("Column options are required");
  columnDefinition(value.name, value.dataType, value.options);
}
export function validateAction(value: any): void {
  switch (value?.kind) {
    case "addColumn":
      ddlObject(value, ["kind", "column"]);
      validateColumn(value.column);
      break;
    case "dropColumn":
      ddlObject(value, ["kind", "name"]);
      ddlIdentifier(value.name);
      break;
    case "renameColumn":
      ddlObject(value, ["kind", "name", "newName"]);
      ddlIdentifier(value.name);
      ddlIdentifier(value.newName);
      break;
    default:
      invalidDdl("Unknown ALTER action; exactly one action is required");
  }
}
function validateIndexColumn(value: any): void {
  ddlObject(value, ["name", "direction"]);
  if (value.direction === undefined) invalidDdl("Index direction is required");
  indexColumn(value.name, value.direction);
}
/** Expects already validated columns. */
function validateTableConstraints(node: any): void {
  const find = (name: string) => {
    const column = node.columns.find((c) => c.name === name);
    if (!column) invalidDdl(`Unknown key column: ${name}`);
    return column;
  };
  if (node.primaryKey !== undefined) {
    const columns = columnNames(node.primaryKey).map(find);
    if (node.columns.some((c) => c.options.primaryKey))
      invalidDdl("Use either a table-level or a column-level primary key");
    for (const { options } of columns) {
      if (options.nullable === true)
        invalidDdl("A primary key cannot be nullable");
      if (options.default?.kind === "null")
        invalidDdl("A non-null column cannot default to NULL");
    }
  }
  if (node.unique !== undefined) {
    if (!Array.isArray(node.unique) || !node.unique.length)
      invalidDdl("Expected a non-empty array of unique constraints");
    // Array.from also visits holes, which forEach would skip.
    Array.from(node.unique, (names) => columnNames(names).forEach(find));
  }
}
/** Always applied to new nodes, even through direct fromJSON entry points. */
export function validateSchemaNode(node: any): void {
  assertSerializationVersion(node);
  switch (node?.type) {
    case "create_table":
      ddlObject(node, [
        "v",
        "type",
        "tableName",
        "columns",
        "ifNotExists",
        "primaryKey",
        "unique",
      ]);
      ddlIdentifier(node.tableName, true);
      booleanFlag(node.ifNotExists);
      if (!Array.isArray(node.columns) || !node.columns.length)
        invalidDdl("CREATE TABLE requires columns");
      node.columns.forEach(validateColumn);
      if (hasDuplicateNames(node.columns.map((c) => c.name)))
        invalidDdl("Duplicate column name");
      if (node.columns.filter((c) => c.options.primaryKey).length > 1)
        invalidDdl("Use primaryKey([...]) for a multi-column primary key");
      validateTableConstraints(node);
      break;
    case "drop_table":
      ddlObject(node, ["v", "type", "tableName", "ifExists"]);
      ddlIdentifier(node.tableName, true);
      booleanFlag(node.ifExists);
      break;
    case "alter_table":
      ddlObject(node, ["v", "type", "tableName", "ifExists", "action"]);
      ddlIdentifier(node.tableName, true);
      booleanFlag(node.ifExists);
      validateAction(node.action);
      break;
    case "show_schemas":
      ddlObject(node, ["v", "type"]);
      break;
    case "show_tables":
      ddlObject(node, ["v", "type", "schema"]);
      if (node.schema !== undefined) ddlIdentifier(node.schema);
      break;
    case "create_index":
      ddlObject(node, [
        "v",
        "type",
        "indexName",
        "tableName",
        "columns",
        "unique",
        "ifNotExists",
        "where",
      ]);
      ddlIdentifier(node.indexName);
      if (node.tableName === undefined)
        invalidDdl("CREATE INDEX requires a table; use on(tableName)");
      ddlIdentifier(node.tableName, true);
      booleanFlag(node.unique);
      booleanFlag(node.ifNotExists);
      if (!Array.isArray(node.columns) || !node.columns.length)
        invalidDdl("CREATE INDEX requires columns");
      Array.from(node.columns, validateIndexColumn);
      if (hasDuplicateNames(node.columns.map((c) => c.name)))
        invalidDdl("Duplicate index column name");
      if (node.where !== undefined) indexConditionSQL(node.where);
      break;
    case "drop_index":
      ddlObject(node, ["v", "type", "indexName", "tableName", "ifExists"]);
      ddlIdentifier(node.indexName);
      if (node.tableName !== undefined) ddlIdentifier(node.tableName, true);
      booleanFlag(node.ifExists);
      break;
    case "describe_table":
    case "show_columns":
    case "show_primary_key":
    case "show_indexes":
      ddlObject(node, ["v", "type", "tableName"]);
      ddlIdentifier(node.tableName, true);
      break;
    default:
      invalidDdl("Unknown schema node");
  }
}
