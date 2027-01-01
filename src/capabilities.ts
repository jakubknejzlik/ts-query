import type { ISQLFlavor } from "./Flavor";
import type { GeneratedColumnStorage } from "./generated-column";
import type { ColumnTypeName, ReferentialAction } from "./ddl-types";

export type DdlOperation =
  | "create_table"
  | "drop_table"
  | "truncate_table"
  | "addColumn"
  | "dropColumn"
  | "renameColumn"
  | "alterColumn"
  | "create_index"
  | "drop_index"
  | "addForeignKey"
  | "dropForeignKey"
  | "addCheck"
  | "dropCheck";
export type IntrospectionOperation =
  | "show_schemas"
  | "show_tables"
  | "describe_table"
  | "show_columns"
  | "show_primary_key"
  | "show_indexes"
  | "show_foreign_keys"
  | "show_collations"
  | "show_checks"
  | "show_generated_columns"
  | "show_table_options";
export type TableConstraintName =
  | "primaryKey"
  | "unique"
  | "foreignKey"
  | "check";
export type ColumnOptionName =
  | "nullable"
  | "primaryKey"
  | "autoIncrement"
  | "default"
  | "collation"
  | "generated";
/** Storage modes of a generated column that each use accepts. */
export interface GeneratedColumnCapabilities {
  readonly createTable: readonly GeneratedColumnStorage[];
  readonly addColumn: readonly GeneratedColumnStorage[];
  readonly primaryKey: readonly GeneratedColumnStorage[];
  readonly unique: readonly GeneratedColumnStorage[];
  readonly foreignKey: readonly GeneratedColumnStorage[];
  /** Accepts `nullable` and `collation`. */
  readonly options: boolean;
  /** Accepts `nullable: false`. */
  readonly notNull: boolean;
}
export interface FlavorCapabilities {
  readonly dialect:
    | "duckdb"
    | "postgres"
    | "sqlite"
    | "mysql"
    | "mariadb"
    | "none";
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
  /** ON DELETE / ON UPDATE actions the database accepts and performs. */
  readonly referentialActions: readonly ReferentialAction[];
  /** False where the database accepts a foreign key name but discards it. */
  readonly foreignKeyNames: boolean;
  /** ADD COLUMN can declare a foreign key on the new column. */
  readonly addColumnReferences: boolean;
  /** False where a key accepts values that its collation considers equal. */
  readonly caseInsensitiveKeys: boolean;
  /** False where the database accepts a check name but discards it. */
  readonly checkNames: boolean;
  /** ADD COLUMN can declare a check. */
  readonly addColumnCheck: boolean;
  /** PostgreSQL has virtual columns only since version 18. */
  readonly generatedColumns: GeneratedColumnCapabilities;
  readonly withoutRowid: boolean;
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
  "truncate_table",
  "addColumn",
  "dropColumn",
  "renameColumn",
  "alterColumn",
  "create_index",
  "drop_index",
  "addForeignKey",
  "dropForeignKey",
  "addCheck",
  "dropCheck",
];
/** DuckDB and SQLite cannot redefine a column or change constraints. */
const limitedAlterDdl = ddl.filter(
  (operation) =>
    ![
      "alterColumn",
      "addForeignKey",
      "dropForeignKey",
      "addCheck",
      "dropCheck",
    ].includes(operation)
);
const introspection: IntrospectionOperation[] = [
  "show_schemas",
  "show_tables",
  "describe_table",
  "show_columns",
  "show_primary_key",
  "show_indexes",
  "show_foreign_keys",
  "show_checks",
  "show_generated_columns",
];
const tableIntrospection = introspection.filter(
  (operation) => operation !== "show_schemas"
);
const options: ColumnOptionName[] = [
  "nullable",
  "primaryKey",
  "autoIncrement",
  "default",
  "collation",
  "generated",
];
function capabilities(value: FlavorCapabilities): FlavorCapabilities {
  Object.values(value.generatedColumns).forEach((v) => Object.freeze(v));
  Object.values(value).forEach((v) => {
    if (typeof v === "object") Object.freeze(v);
  });
  return Object.freeze(value);
}
const anyStorage: GeneratedColumnStorage[] = ["virtual", "stored"];
const common = {
  types,
  createColumnOptions: options,
  primaryKeyTypes: types,
  defaultTypes: types,
  createIfNotExists: true,
  dropIfExists: true,
  alterIfExists: true,
  notNullAddRequiresDefault: false,
  tableConstraints: [
    "primaryKey",
    "unique",
    "foreignKey",
    "check",
  ] as TableConstraintName[],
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
  referentialActions: [
    "NO ACTION",
    "RESTRICT",
    "CASCADE",
    "SET NULL",
    "SET DEFAULT",
  ] as ReferentialAction[],
  foreignKeyNames: true,
  addColumnReferences: true,
  caseInsensitiveKeys: true,
  checkNames: true,
  addColumnCheck: true,
  withoutRowid: false,
};
const mysql: FlavorCapabilities = {
  ...common,
  dialect: "mysql",
  operations: [...ddl, ...tableIntrospection, "show_collations"],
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
  // InnoDB stores SET DEFAULT but then acts as NO ACTION.
  referentialActions: ["NO ACTION", "RESTRICT", "CASCADE", "SET NULL"],
  generatedColumns: {
    createTable: anyStorage,
    addColumn: anyStorage,
    primaryKey: ["stored"],
    unique: anyStorage,
    foreignKey: ["stored"],
    options: true,
    notNull: true,
  },
};
export const flavorCapabilities = Object.freeze({
  duckdb: capabilities({
    ...common,
    dialect: "duckdb",
    operations: [...limitedAlterDdl, ...introspection],
    // Only a sequence as a default generates IDs, and defaults are literals.
    createColumnOptions: options.filter((o) => o !== "autoIncrement"),
    addColumnOptions: ["nullable", "default", "collation"],
    // DuckDB parses DESC but stores the index without it.
    indexDescending: false,
    referentialActions: ["NO ACTION", "RESTRICT"],
    foreignKeyNames: false,
    addColumnReferences: false,
    caseInsensitiveKeys: false,
    checkNames: false,
    addColumnCheck: false,
    partialIndex: false,
    generatedColumns: {
      createTable: ["virtual"],
      addColumn: [],
      primaryKey: [],
      unique: [],
      foreignKey: [],
      options: false,
      notNull: false,
    },
  }),
  postgres: capabilities({
    ...common,
    dialect: "postgres",
    operations: [...ddl, ...introspection, "show_collations"],
    primaryKeyTypes: types.filter((t) => t !== "json"),
    uniqueTypes: types.filter((t) => t !== "json"),
    addColumnOptions: options,
    generatedColumns: {
      createTable: anyStorage,
      addColumn: anyStorage,
      primaryKey: ["stored"],
      unique: ["stored"],
      foreignKey: ["stored"],
      options: true,
      notNull: true,
    },
  }),
  sqlite: capabilities({
    ...common,
    dialect: "sqlite",
    operations: [
      ...limitedAlterDdl.filter((operation) => operation !== "truncate_table"),
      ...tableIntrospection,
      "show_collations",
      "show_table_options",
    ],
    types: ["boolean", "int32", "int64", "float64", "string"],
    primaryKeyTypes: ["boolean", "int32", "int64", "float64", "string"],
    defaultTypes: ["boolean", "int32", "int64", "float64", "string"],
    uniqueTypes: ["boolean", "int32", "int64", "float64", "string"],
    addColumnOptions: ["nullable", "default", "collation", "generated"],
    alterIfExists: false,
    notNullAddRequiresDefault: true,
    generatedColumns: {
      createTable: anyStorage,
      // Accepted for a stored column only while the table is empty.
      addColumn: ["virtual"],
      primaryKey: [],
      unique: anyStorage,
      foreignKey: anyStorage,
      options: true,
      notNull: true,
    },
    withoutRowid: true,
  }),
  mysql: capabilities(mysql),
  mariadb: capabilities({
    ...mysql,
    dialect: "mariadb",
    generatedColumns: {
      ...mysql.generatedColumns,
      primaryKey: [],
      notNull: false,
    },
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
    referentialActions: [],
    foreignKeyNames: false,
    addColumnReferences: false,
    caseInsensitiveKeys: false,
    checkNames: false,
    addColumnCheck: false,
    generatedColumns: {
      createTable: [],
      addColumn: [],
      primaryKey: [],
      unique: [],
      foreignKey: [],
      options: false,
      notNull: false,
    },
    withoutRowid: false,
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

/** @internal MariaDB shares most of its syntax with MySQL. */
export const isMySQLFamily = ({ dialect }: FlavorCapabilities): boolean =>
  dialect === "mysql" || dialect === "mariadb";
