import type { Condition } from "./Condition";
import { DeserializeError, isIdentifier } from "./deserialize";
import type { ExpressionValue } from "./Expression";
import { GeneratedColumnStorage, generatedColumn } from "./generated-column";

export type ColumnTypeName =
  | "boolean"
  | "int32"
  | "int64"
  | "float64"
  | "decimal"
  | "string"
  | "date"
  | "timestamp"
  | "timestamptz"
  | "json"
  | "uuid";
export type ColumnType =
  | { readonly kind: Exclude<ColumnTypeName, "decimal" | "string"> }
  | {
      readonly kind: "string";
      /** Maximum length in characters; omitted means unbounded text. */
      readonly length?: number;
    }
  | {
      readonly kind: "decimal";
      readonly precision: number;
      readonly scale: number;
    };
export type DdlLiteral =
  | { readonly kind: "null" }
  | { readonly kind: "boolean"; readonly value: boolean }
  | { readonly kind: "number"; readonly value: number }
  | { readonly kind: "string"; readonly value: string };
/** How a string column compares text, including in its unique keys and indexes. */
export type ColumnCollation = "caseInsensitive" | "caseSensitive";
export interface GeneratedColumn {
  /**
   * The expression the database computes. A string is a column name. It accepts
   * columns, literals and some Fn functions, but no raw SQL.
   */
  readonly as: ExpressionValue;
  /** `virtual` is computed on read, `stored` on write. */
  readonly storage: GeneratedColumnStorage;
}
export interface ColumnOptions {
  nullable?: boolean;
  primaryKey?: boolean;
  /** The database assigns the ID when an insert leaves the column out. */
  autoIncrement?: boolean;
  default?: DdlLiteral;
  /** Omitted means the default of the database, which ignores case on MySQL. */
  collation?: ColumnCollation;
  /** The database computes the value; it cannot be inserted or updated. */
  generated?: GeneratedColumn;
}
/** The complete new definition of an existing column. */
export interface AlterColumnOptions
  extends Omit<ColumnOptions, "nullable" | "primaryKey" | "generated"> {
  /** Required, because an omitted value would remove NOT NULL. */
  nullable: boolean;
  /** Keeps the automatic IDs of a column that already has them. */
  autoIncrement?: boolean;
}
export interface ColumnDefinition {
  readonly name: string;
  readonly dataType: ColumnType;
  readonly options: Readonly<ColumnOptions>;
}
export type IndexDirection = "ASC" | "DESC";
export interface IndexColumn {
  readonly name: string;
  readonly direction: IndexDirection;
}
export const referentialActions = Object.freeze([
  "NO ACTION",
  "RESTRICT",
  "CASCADE",
  "SET NULL",
  "SET DEFAULT",
] as const);
export type ReferentialAction = (typeof referentialActions)[number];
interface ForeignKeyOptions {
  /** Constraint name; needed later to drop the foreign key. */
  readonly name?: string;
  /** Referenced table, as `name` or `schema.name`. */
  readonly table: string;
  readonly onDelete?: ReferentialAction;
  readonly onUpdate?: ReferentialAction;
}
export interface ForeignKeyReference extends ForeignKeyOptions {
  /** Referenced columns, in the order of the referencing columns. */
  readonly columns: readonly string[];
}
export interface ColumnReference extends ForeignKeyOptions {
  /** Referenced column. */
  readonly column: string;
}
export interface ForeignKeyDefinition {
  readonly columns: readonly string[];
  readonly references: ForeignKeyReference;
}
export interface CheckConstraint {
  /** Constraint name; needed later to drop the check. */
  readonly name?: string;
  /** What each row must meet; plain columns and literals only. */
  readonly condition: Condition;
}
export interface TableConstraints {
  readonly primaryKey?: readonly string[];
  readonly unique?: readonly (readonly string[])[];
  readonly foreignKeys?: readonly ForeignKeyDefinition[];
  readonly checks?: readonly CheckConstraint[];
}
export const invalidDdl = (message: string): never => {
  throw new DeserializeError("invalid_node", message);
};
/** Strict object shape shared by builders and the wire validator. */
export function ddlObject(value: any, keys: readonly string[]): void {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
    Object.keys(value).some((key) => !keys.includes(key))
  )
    invalidDdl("Invalid object or unknown property");
}
export function ddlIdentifier(
  value: unknown,
  qualified = false
): asserts value is string {
  if (
    !isIdentifier(value) ||
    value.includes("*") ||
    (!qualified && value.includes(".")) ||
    (qualified && value.split(".").length > 2) ||
    value.includes("@")
  )
    invalidDdl(
      "Invalid DDL identifier (table names allow schema.name; columns are unqualified)"
    );
}
export function validateColumnType(value: any): asserts value is ColumnType {
  ddlObject(
    value,
    value?.kind === "decimal"
      ? ["kind", "precision", "scale"]
      : value?.kind === "string"
      ? ["kind", "length"]
      : ["kind"]
  );
  if (
    ![
      "boolean",
      "int32",
      "int64",
      "float64",
      "decimal",
      "string",
      "date",
      "timestamp",
      "timestamptz",
      "json",
      "uuid",
    ].includes(value.kind)
  )
    invalidDdl("Unknown column type");
  if (
    value.kind === "string" &&
    value.length !== undefined &&
    (!Number.isSafeInteger(value.length) || value.length < 1)
  )
    invalidDdl("String length must be a positive integer");
  if (
    value.kind === "decimal" &&
    (!Number.isInteger(value.precision) ||
      value.precision < 1 ||
      value.precision > 38 ||
      !Number.isInteger(value.scale) ||
      value.scale < 0 ||
      value.scale > value.precision)
  )
    invalidDdl(
      "Decimal requires 1 <= precision <= 38 and 0 <= scale <= precision"
    );
}
export function validateLiteral(value: any): asserts value is DdlLiteral {
  ddlObject(value, value?.kind === "null" ? ["kind"] : ["kind", "value"]);
  if (value.kind === "null") return;
  if (
    (value.kind === "boolean" && typeof value.value === "boolean") ||
    (value.kind === "string" &&
      typeof value.value === "string" &&
      !value.value.includes("\0")) ||
    (value.kind === "number" &&
      typeof value.value === "number" &&
      Number.isFinite(value.value))
  )
    return;
  invalidDdl(
    "Expected a typed finite literal; expressions and raw SQL are forbidden"
  );
}
export function columnDefinition(
  name: string,
  dataType: ColumnType,
  options: ColumnOptions = {}
): ColumnDefinition {
  ddlIdentifier(name);
  validateColumnType(dataType);
  ddlObject(options, [
    "nullable",
    "primaryKey",
    "autoIncrement",
    "default",
    "collation",
    "generated",
  ]);
  for (const flag of [
    options.nullable,
    options.primaryKey,
    options.autoIncrement,
  ])
    if (flag !== undefined && typeof flag !== "boolean")
      invalidDdl("Column flags must be booleans");
  if (options.default !== undefined) validateLiteral(options.default);
  if (options.collation !== undefined) {
    if (!["caseInsensitive", "caseSensitive"].includes(options.collation))
      invalidDdl("Collation must be caseInsensitive or caseSensitive");
    if (dataType.kind !== "string")
      invalidDdl("Collation requires a string column");
  }
  // Not every database checks this, and PostgreSQL does so only on insert.
  if (
    dataType.kind === "string" &&
    dataType.length !== undefined &&
    options.default?.kind === "string" &&
    Array.from(options.default.value).length > dataType.length
  )
    invalidDdl("Default is longer than the string length");
  if (options.primaryKey && options.nullable === true)
    invalidDdl("A primary key cannot be nullable");
  if (
    (options.primaryKey || options.nullable === false) &&
    options.default?.kind === "null"
  )
    invalidDdl("A non-null column cannot default to NULL");
  if (options.autoIncrement) {
    if (!options.primaryKey)
      invalidDdl("autoIncrement requires primaryKey: true on the same column");
    if (dataType.kind !== "int32" && dataType.kind !== "int64")
      invalidDdl("autoIncrement requires an int32 or int64 column");
    if (options.default !== undefined)
      invalidDdl("An autoIncrement column cannot have a default");
  }
  const generated =
    options.generated === undefined
      ? undefined
      : generatedColumn(options.generated);
  if (generated) {
    if (options.default !== undefined)
      invalidDdl("A generated column cannot have a default");
    if (options.autoIncrement)
      invalidDdl("A generated column cannot be autoIncrement");
  }
  return Object.freeze({
    name,
    dataType: Object.freeze({ ...dataType }),
    options: Object.freeze({
      ...options,
      ...(options.default === undefined
        ? {}
        : { default: Object.freeze({ ...options.default }) }),
      ...(generated === undefined ? {} : { generated }),
    }),
  });
}
export function alteredColumnDefinition(
  name: string,
  dataType: ColumnType,
  options: AlterColumnOptions
): ColumnDefinition {
  ddlObject(options, ["nullable", "autoIncrement", "default", "collation"]);
  // Omitting it would silently remove NOT NULL.
  if (typeof options.nullable !== "boolean")
    invalidDdl("alterColumn requires nullable to be true or false");
  if (options.autoIncrement) {
    if (options.nullable)
      invalidDdl("An autoIncrement column cannot be nullable");
    // The column already is the primary key; apply the remaining rules for one.
    columnDefinition(name, dataType, { ...options, primaryKey: true });
    const { autoIncrement, ...rest } = options;
    const column = columnDefinition(name, dataType, rest);
    return Object.freeze({
      ...column,
      options: Object.freeze({ ...column.options, autoIncrement }),
    });
  }
  return columnDefinition(name, dataType, options);
}
export function indexColumn(
  name: string,
  direction: IndexDirection = "ASC"
): IndexColumn {
  ddlIdentifier(name);
  if (direction !== "ASC" && direction !== "DESC")
    invalidDdl("Index direction must be ASC or DESC");
  return Object.freeze({ name, direction });
}
/** Column names are compared case-insensitively, as in most databases. */
export function hasDuplicateNames(names: readonly string[]): boolean {
  return new Set(names.map((n) => n.toLowerCase())).size !== names.length;
}
export function columnNames(value: unknown): readonly string[] {
  if (!Array.isArray(value) || !value.length)
    invalidDdl("A key requires a non-empty array of column names");
  const names = Array.from(value as unknown[], (name) => {
    ddlIdentifier(name);
    return name;
  });
  if (hasDuplicateNames(names)) invalidDdl("Duplicate column name in key");
  return Object.freeze(names);
}
function foreignKeyOptions(value: any): ForeignKeyOptions {
  const { name, table, onDelete, onUpdate } = value;
  if (name !== undefined) ddlIdentifier(name);
  ddlIdentifier(table, true);
  for (const action of [onDelete, onUpdate])
    if (action !== undefined && !referentialActions.includes(action))
      invalidDdl("Unknown referential action");
  return {
    ...(name === undefined ? {} : { name }),
    table,
    ...(onDelete === undefined ? {} : { onDelete }),
    ...(onUpdate === undefined ? {} : { onUpdate }),
  };
}
export function foreignKeyDefinition(
  columns: readonly string[],
  references: ForeignKeyReference
): ForeignKeyDefinition {
  ddlObject(references, ["name", "table", "columns", "onDelete", "onUpdate"]);
  const names = columnNames(columns);
  const referenced = columnNames(references.columns);
  if (names.length !== referenced.length)
    invalidDdl("A foreign key must reference as many columns as it has");
  return Object.freeze({
    columns: names,
    references: Object.freeze({
      ...foreignKeyOptions(references),
      columns: referenced,
    }),
  });
}
export function columnReference(value: ColumnReference): ColumnReference {
  ddlObject(value, ["name", "table", "column", "onDelete", "onUpdate"]);
  ddlIdentifier(value.column);
  return Object.freeze({ ...foreignKeyOptions(value), column: value.column });
}
/** SET NULL on a non-null column could only ever fail. */
export function requireNullableForSetNull(
  { onDelete, onUpdate }: ForeignKeyOptions,
  nonNull: boolean
): void {
  if (nonNull && [onDelete, onUpdate].includes("SET NULL"))
    invalidDdl("SET NULL requires nullable foreign key columns");
}
/** The database cannot write to a generated column. */
export function requireNoWriteToGenerated(
  { onDelete, onUpdate }: ForeignKeyOptions,
  generated: boolean
): void {
  if (
    generated &&
    ([onDelete, onUpdate].some(
      (a) => a === "SET NULL" || a === "SET DEFAULT"
    ) ||
      onUpdate === "CASCADE")
  )
    invalidDdl("A foreign key action cannot change a generated column");
}
function type(kind: Exclude<ColumnTypeName, "decimal" | "string">): ColumnType {
  return Object.freeze({ kind });
}
export const T = Object.freeze({
  boolean: () => type("boolean"),
  int32: () => type("int32"),
  int64: () => type("int64"),
  float64: () => type("float64"),
  string(options: { length?: number } = {}): ColumnType {
    ddlObject(options, ["length"]);
    const value: ColumnType =
      options.length === undefined
        ? { kind: "string" }
        : { kind: "string", length: options.length };
    validateColumnType(value);
    return Object.freeze(value);
  },
  date: () => type("date"),
  timestamp: () => type("timestamp"),
  timestamptz: () => type("timestamptz"),
  json: () => type("json"),
  uuid: () => type("uuid"),
  decimal(precision: number, scale: number): ColumnType {
    const value: ColumnType = { kind: "decimal", precision, scale };
    validateColumnType(value);
    return Object.freeze(value);
  },
});
function literal(value: DdlLiteral): DdlLiteral {
  validateLiteral(value);
  return Object.freeze(value);
}
/** Only these tagged literals, never expression nodes, are accepted as defaults. */
export const L = Object.freeze({
  null: (): DdlLiteral => literal({ kind: "null" }),
  boolean: (value: boolean): DdlLiteral => literal({ kind: "boolean", value }),
  number: (value: number): DdlLiteral => literal({ kind: "number", value }),
  string: (value: string): DdlLiteral => literal({ kind: "string", value }),
});
