import { assertSerializationVersion } from "./deserialize";
import {
  alteredColumnDefinition,
  columnDefinition,
  columnNames,
  columnReference,
  ddlIdentifier,
  ddlObject,
  foreignKeyDefinition,
  hasDuplicateNames,
  indexColumn,
  invalidDdl,
  requireNullableForSetNull,
} from "./ddl-types";

import { checkColumns, ddlConditionSQL } from "./ddl-condition";

export const schemaNodeKinds = Object.freeze([
  "create_table",
  "drop_table",
  "truncate_table",
  "alter_table",
  "show_schemas",
  "show_tables",
  "describe_table",
  "show_columns",
  "show_primary_key",
  "create_index",
  "drop_index",
  "show_indexes",
  "show_foreign_keys",
  "show_collations",
  "show_checks",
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
function isNonNull(options: any): boolean {
  return options.nullable === false || options.primaryKey === true;
}
function validateForeignKey(value: any): void {
  ddlObject(value, ["columns", "references"]);
  foreignKeyDefinition(value.columns, value.references);
}
export function validateAction(value: any): void {
  switch (value?.kind) {
    case "addColumn":
      ddlObject(value, ["kind", "column", "references", "check"]);
      validateColumn(value.column);
      if (value.references !== undefined) {
        columnReference(value.references);
        requireNullableForSetNull(
          value.references,
          isNonNull(value.column.options)
        );
      }
      if (value.check !== undefined) checkColumns(value.check);
      break;
    case "alterColumn":
      ddlObject(value, ["kind", "column"]);
      ddlObject(value.column, ["name", "dataType", "options"]);
      alteredColumnDefinition(
        value.column.name,
        value.column.dataType,
        value.column.options
      );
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
    case "addForeignKey":
      ddlObject(value, ["kind", "foreignKey"]);
      validateForeignKey(value.foreignKey);
      break;
    case "addCheck":
      ddlObject(value, ["kind", "check"]);
      checkColumns(value.check);
      break;
    case "dropForeignKey":
    case "dropCheck":
      ddlObject(value, ["kind", "name"]);
      ddlIdentifier(value.name);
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
    const column = node.columns.find((c: any) => c.name === name);
    if (!column) invalidDdl(`Unknown column in a constraint: ${name}`);
    return column;
  };
  if (node.primaryKey !== undefined) {
    const columns = columnNames(node.primaryKey).map(find);
    if (node.columns.some((c: any) => c.options.primaryKey))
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
  const names: string[] = [];
  if (node.foreignKeys !== undefined) {
    if (!Array.isArray(node.foreignKeys) || !node.foreignKeys.length)
      invalidDdl("Expected a non-empty array of foreign keys");
    Array.from(node.foreignKeys as any[], (key) => {
      validateForeignKey(key);
      const columns = key.columns.map(find);
      requireNullableForSetNull(
        key.references,
        columns.some(
          (c: any) => isNonNull(c.options) || node.primaryKey?.includes(c.name)
        )
      );
      if (key.references.name !== undefined) names.push(key.references.name);
    });
  }
  if (node.checks !== undefined) {
    if (!Array.isArray(node.checks) || !node.checks.length)
      invalidDdl("Expected a non-empty array of checks");
    Array.from(node.checks as any[], (check) => {
      checkColumns(check).forEach(find);
      if (check.name !== undefined) names.push(check.name);
    });
  }
  if (hasDuplicateNames(names)) invalidDdl("Duplicate constraint name");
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
        "foreignKeys",
        "checks",
      ]);
      ddlIdentifier(node.tableName, true);
      booleanFlag(node.ifNotExists);
      if (!Array.isArray(node.columns) || !node.columns.length)
        invalidDdl("CREATE TABLE requires columns");
      node.columns.forEach(validateColumn);
      if (hasDuplicateNames(node.columns.map((c: any) => c.name)))
        invalidDdl("Duplicate column name");
      if (node.columns.filter((c: any) => c.options.primaryKey).length > 1)
        invalidDdl("Use primaryKey([...]) for a multi-column primary key");
      validateTableConstraints(node);
      break;
    case "drop_table":
      ddlObject(node, ["v", "type", "tableName", "ifExists"]);
      ddlIdentifier(node.tableName, true);
      booleanFlag(node.ifExists);
      break;
    case "truncate_table":
      ddlObject(node, ["v", "type", "tableName"]);
      ddlIdentifier(node.tableName, true);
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
      if (hasDuplicateNames(node.columns.map((c: any) => c.name)))
        invalidDdl("Duplicate index column name");
      if (node.where !== undefined) ddlConditionSQL(node.where);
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
    case "show_foreign_keys":
    case "show_collations":
    case "show_checks":
      ddlObject(node, ["v", "type", "tableName"]);
      ddlIdentifier(node.tableName, true);
      break;
    default:
      invalidDdl("Unknown schema node");
  }
}
