import type { ISQLFlavor } from "./Flavor";
import type { ColumnTypeName } from "./ddl-types";

export type DdlOperation =
  | "create_table"
  | "drop_table"
  | "addColumn"
  | "dropColumn"
  | "renameColumn"
  | "create_index"
  | "drop_index";
export type IntrospectionOperation =
  | "show_schemas"
  | "show_tables"
  | "describe_table"
  | "show_columns"
  | "show_primary_key"
  | "show_indexes";
export type TableConstraintName = "primaryKey" | "unique";
export type ColumnOptionName =
  | "nullable"
  | "primaryKey"
  | "autoIncrement"
  | "default";
export interface FlavorCapabilities {
  readonly dialect: "duckdb" | "postgres" | "sqlite" | "mysql" | "none";
  readonly operations: readonly (DdlOperation | IntrospectionOperation)[];
  readonly types: readonly ColumnTypeName[];
  readonly createColumnOptions: readonly ColumnOptionName[];
  readonly addColumnOptions: readonly ColumnOptionName[];
  readonly primaryKeyTypes: readonly ColumnTypeName[];
  readonly defaultTypes: readonly ColumnTypeName[];
  readonly createIfNotExists: boolean;
  readonly dropIfExists: boolean;
  readonly alterIfExists: boolean;
  readonly notNullAddRequiresDefault: boolean;
  /** Table-level constraints accepted by CREATE TABLE. */
  readonly tableConstraints: readonly TableConstraintName[];
  /** Column types accepted in a table-level unique constraint. */
  readonly uniqueTypes: readonly ColumnTypeName[];
  /** Longest accepted `T.string({ length })`; zero refuses bounded strings. */
  readonly maxStringLength: number;
  /**
   * Longest bounded string accepted in a primary key or unique constraint.
   * Bounded strings follow this limit instead of the key type lists.
   */
  readonly maxStringKeyLength: number;
  readonly uniqueIndex: boolean;
  /** False where the database accepts DESC but discards it. */
  readonly indexDescending: boolean;
  /** CREATE INDEX with a WHERE condition. */
  readonly partialIndex: boolean;
  readonly createIndexIfNotExists: boolean;
  readonly dropIndexIfExists: boolean;
  /** Index names are scoped to a table, so DROP INDEX must name it. */
  readonly dropIndexRequiresTable: boolean;
}
const types: ColumnTypeName[] = [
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
];
const ddl: DdlOperation[] = [
  "create_table",
  "drop_table",
  "addColumn",
  "dropColumn",
  "renameColumn",
  "create_index",
  "drop_index",
];
const introspection: IntrospectionOperation[] = [
  "show_schemas",
  "show_tables",
  "describe_table",
  "show_columns",
  "show_primary_key",
  "show_indexes",
];
const tableIntrospection = introspection.filter(
  (operation) => operation !== "show_schemas"
);
const options: ColumnOptionName[] = [
  "nullable",
  "primaryKey",
  "autoIncrement",
  "default",
];
function capabilities(value: FlavorCapabilities): FlavorCapabilities {
  Object.values(value).forEach((v) => {
    if (Array.isArray(v)) Object.freeze(v);
  });
  return Object.freeze(value);
}
const common = {
  types,
  createColumnOptions: options,
  primaryKeyTypes: types,
  defaultTypes: types,
  createIfNotExists: true,
  dropIfExists: true,
  alterIfExists: true,
  notNullAddRequiresDefault: false,
  tableConstraints: ["primaryKey", "unique"] as TableConstraintName[],
  uniqueTypes: types,
  // PostgreSQL's VARCHAR limit; DuckDB and SQLite do not enforce lengths.
  maxStringLength: 10485760,
  maxStringKeyLength: 10485760,
  uniqueIndex: true,
  indexDescending: true,
  partialIndex: true,
  createIndexIfNotExists: true,
  dropIndexIfExists: true,
  dropIndexRequiresTable: false,
};
export const flavorCapabilities = Object.freeze({
  duckdb: capabilities({
    ...common,
    dialect: "duckdb",
    operations: [...ddl, ...introspection],
    // Only a sequence as a default generates IDs, and defaults are literals.
    createColumnOptions: options.filter((o) => o !== "autoIncrement"),
    addColumnOptions: ["nullable", "default"],
    // DuckDB parses DESC but stores the index without it.
    indexDescending: false,
    partialIndex: false,
  }),
  postgres: capabilities({
    ...common,
    dialect: "postgres",
    operations: [...ddl, ...introspection],
    primaryKeyTypes: types.filter((t) => t !== "json"),
    uniqueTypes: types.filter((t) => t !== "json"),
    addColumnOptions: options,
  }),
  sqlite: capabilities({
    ...common,
    dialect: "sqlite",
    operations: [...ddl, ...tableIntrospection],
    types: ["boolean", "int32", "int64", "float64", "string"],
    primaryKeyTypes: ["boolean", "int32", "int64", "float64", "string"],
    defaultTypes: ["boolean", "int32", "int64", "float64", "string"],
    uniqueTypes: ["boolean", "int32", "int64", "float64", "string"],
    addColumnOptions: ["nullable", "default"],
    alterIfExists: false,
    notNullAddRequiresDefault: true,
  }),
  mysql: capabilities({
    ...common,
    dialect: "mysql",
    operations: [...ddl, ...tableIntrospection],
    types: types.filter((t) => t !== "timestamptz" && t !== "uuid"),
    primaryKeyTypes: [
      "boolean",
      "int32",
      "int64",
      "float64",
      "decimal",
      "date",
      "timestamp",
    ],
    defaultTypes: [
      "boolean",
      "int32",
      "int64",
      "float64",
      "decimal",
      "date",
      "timestamp",
    ],
    uniqueTypes: [
      "boolean",
      "int32",
      "int64",
      "float64",
      "decimal",
      "date",
      "timestamp",
    ],
    addColumnOptions: options,
    alterIfExists: false,
    partialIndex: false,
    createIndexIfNotExists: false,
    dropIndexIfExists: false,
    dropIndexRequiresTable: true,
    // utf8mb4 uses up to 4 bytes per character: 65535 per row, 3072 per key.
    maxStringLength: 16383,
    maxStringKeyLength: 768,
  }),
  awsTimestream: capabilities({
    dialect: "none",
    operations: [],
    types: [],
    createColumnOptions: [],
    addColumnOptions: [],
    primaryKeyTypes: [],
    defaultTypes: [],
    createIfNotExists: false,
    dropIfExists: false,
    alterIfExists: false,
    notNullAddRequiresDefault: false,
    tableConstraints: [],
    uniqueTypes: [],
    maxStringLength: 0,
    maxStringKeyLength: 0,
    uniqueIndex: false,
    indexDescending: false,
    partialIndex: false,
    createIndexIfNotExists: false,
    dropIndexIfExists: false,
    dropIndexRequiresTable: false,
  }),
});
export class UnsupportedOperationError extends Error {
  readonly code = "unsupported_operation";
  constructor(public readonly operation: string, hint?: string) {
    super(
      `Unsupported operation, type or option: ${operation}` +
        (hint ? `. ${hint}` : "")
    );
    this.name = "UnsupportedOperationError";
  }
}

/** @internal Fail closed before rendering any new schema request. */
export function requireCapability(
  flavor: ISQLFlavor,
  operation: string
): FlavorCapabilities {
  if (!flavor.capabilities?.operations.includes(operation as any))
    throw new UnsupportedOperationError(operation);
  return flavor.capabilities;
}
