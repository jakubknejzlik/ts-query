// Load the dependency-free base before bindings enters the existing Query cycle.
import { SchemaNode } from "./SchemaNode";
import { toSQLWithBindings, SQLWithBindings } from "./bindings";
import { Cond, Condition } from "./Condition";
import { ISQLFlavor } from "./Flavor";
import { CheckDefinition, ddlConditionSQL } from "./ddl-condition";
import { generatedColumnReferences } from "./generated-column";
import { generatedColumnSQL } from "./generated-column-sql";
import { MySQLFlavor } from "./flavors/mysql";
import { MetadataOperationType, OperationType } from "./interfaces";
import {
  FlavorCapabilities,
  UnsupportedOperationError,
  requireCapability,
  isMySQLFamily,
} from "./capabilities";
import {
  AlterColumnOptions,
  CheckConstraint,
  ColumnDefinition,
  ColumnOptions,
  ColumnReference,
  ColumnType,
  DdlLiteral,
  ForeignKeyDefinition,
  ForeignKeyReference,
  IndexColumn,
  IndexDirection,
  TableConstraints,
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
} from "./ddl-types";
import {
  booleanFlag,
  validateAction,
  validateSchemaNode,
} from "./schema-validation";

/** Builders and getters use a live condition, nodes keep its wire form. */
type AlterAction<Check> =
  | {
      readonly kind: "addColumn";
      readonly column: ColumnDefinition;
      readonly references?: ColumnReference;
      readonly check?: Check;
    }
  | { readonly kind: "alterColumn"; readonly column: ColumnDefinition }
  | { readonly kind: "dropColumn"; readonly name: string }
  | {
      readonly kind: "renameColumn";
      readonly name: string;
      readonly newName: string;
    }
  | {
      readonly kind: "addForeignKey";
      readonly foreignKey: ForeignKeyDefinition;
    }
  | { readonly kind: "dropForeignKey"; readonly name: string }
  | { readonly kind: "addCheck"; readonly check: Check }
  | { readonly kind: "dropCheck"; readonly name: string };
export type AlterTableAction = AlterAction<CheckConstraint>;
function convertCheck<From, To>(
  action: AlterAction<From>,
  convert: (check: From) => To
): AlterAction<To> {
  const { check } = (action ?? {}) as { check?: From };
  return check === undefined
    ? (action as AlterAction<any>)
    : ({ ...action, check: convert(check) } as AlterAction<any>);
}
export interface CreateColumnOptions extends ColumnOptions {
  /** Adds a check to the table, the same as calling `check`. */
  check?: CheckConstraint;
}
export interface AddColumnOptions extends CreateColumnOptions {
  /** Declares a foreign key on the new column. */
  references?: ColumnReference;
}

abstract class DdlNode extends SchemaNode {
  toSQLWithBindings(flavor?: ISQLFlavor): SQLWithBindings {
    return toSQLWithBindings(this, flavor);
  }
  /**
   * The statements to run in this order, in one transaction. It is the single
   * statement of `toSQL`, except where a database needs more for one change.
   */
  toSQLStatements(flavor?: ISQLFlavor): string[] {
    return [this.toSQL(flavor)];
  }
}
function requireOption(
  supported: boolean,
  option: string,
  hint?: string
): void {
  if (!supported) throw new UnsupportedOperationError(option, hint);
}
/** Names have already passed strict validation; escape each component independently. */
function identifierSQL(name: string, caps: FlavorCapabilities): string {
  const quote = caps.dialect === "sqlite" || isMySQLFamily(caps) ? "`" : '"';
  return name
    .split(".")
    .map((part) => `${quote}${part}${quote}`)
    .join(".");
}
function literalSQL(
  value: DdlLiteral,
  caps: FlavorCapabilities,
  usage = "default"
): string {
  if (value.kind === "null") return "NULL";
  if (value.kind === "boolean") return value.value ? "TRUE" : "FALSE";
  if (value.kind === "number") return String(value.value);
  // MySQL's backslash handling depends on sql_mode. Reject this case rather than
  // change a literal's meaning under NO_BACKSLASH_ESCAPES.
  requireOption(
    !isMySQLFamily(caps) || !value.value.includes("\\"),
    `${usage}.string.backslash`
  );
  // Explicit escape strings keep PostgreSQL defaults independent of its
  // standard_conforming_strings session setting.
  if (caps.dialect === "postgres" && value.value.includes("\\"))
    return `E'${value.value.replace(/\\/g, "\\\\").replace(/'/g, "''")}'`;
  return `'${value.value.replace(/'/g, "''")}'`;
}
function requireKeyType(
  kind: "primaryKey" | "unique" | "foreignKey",
  { dataType, options }: ColumnDefinition,
  caps: FlavorCapabilities
): void {
  if (options.generated)
    requireOption(
      !!caps.generatedColumns?.[kind].includes(options.generated.storage),
      `${kind}.generated.${options.generated.storage}`
    );
  if (options.collation === "caseInsensitive")
    requireOption(
      caps.caseInsensitiveKeys,
      `${kind}.caseInsensitive`,
      "This database compares keys case-sensitively, whatever the collation"
    );
  if (dataType.kind === "string" && dataType.length !== undefined) {
    requireOption(
      dataType.length <= caps.maxStringKeyLength,
      `${kind}.string.length`
    );
    return;
  }
  // A foreign key references a unique key, so it needs a type usable in one.
  const types = kind === "primaryKey" ? caps.primaryKeyTypes : caps.uniqueTypes;
  requireOption(!!types?.includes(dataType.kind), `${kind}.${dataType.kind}`);
}
/** Flavors without schema support use the dialect "none", which has no entry. */
type PerDialect<T> = Partial<Record<FlavorCapabilities["dialect"], T>>;
const mysqlTypeSQL = {
  boolean: "BOOLEAN",
  int32: "INT",
  int64: "BIGINT",
  float64: "DOUBLE",
  string: "TEXT",
  date: "DATE",
  timestamp: "DATETIME",
  json: "JSON",
};
const typeSQL: PerDialect<
  Partial<Record<ColumnDefinition["dataType"]["kind"], string>>
> = {
  duckdb: {
    boolean: "BOOLEAN",
    int32: "INTEGER",
    int64: "BIGINT",
    float64: "DOUBLE",
    string: "VARCHAR",
    date: "DATE",
    timestamp: "TIMESTAMP",
    timestamptz: "TIMESTAMPTZ",
    json: "JSON",
    uuid: "UUID",
  },
  postgres: {
    boolean: "BOOLEAN",
    int32: "INTEGER",
    int64: "BIGINT",
    float64: "DOUBLE PRECISION",
    string: "TEXT",
    date: "DATE",
    timestamp: "TIMESTAMP",
    timestamptz: "TIMESTAMPTZ",
    json: "JSON",
    uuid: "UUID",
  },
  sqlite: {
    boolean: "BOOLEAN",
    int32: "INTEGER",
    int64: "INTEGER",
    float64: "REAL",
    string: "TEXT",
  },
  mysql: mysqlTypeSQL,
  mariadb: mysqlTypeSQL,
};
const collationSQL: PerDialect<
  Record<NonNullable<ColumnOptions["collation"]>, string>
> = {
  duckdb: { caseInsensitive: "NOCASE", caseSensitive: "C" },
  // PostgreSQL has no built-in case-insensitive collation. This name comes from
  // its documentation; the database must create it once.
  postgres: {
    caseInsensitive: '"case_insensitive"',
    caseSensitive: '"default"',
  },
  // NOCASE folds only A-Z.
  sqlite: { caseInsensitive: "NOCASE", caseSensitive: "BINARY" },
  // Unlike the server default, as_ci does not ignore accents.
  mysql: {
    caseInsensitive: "utf8mb4_0900_as_ci",
    caseSensitive: "utf8mb4_0900_bin",
  },
  // The names above exist only in newer versions, these since 10.10. NOPAD keeps
  // a space at the end significant, as the collations above do.
  mariadb: {
    caseInsensitive: "utf8mb4_uca1400_nopad_as_ci",
    caseSensitive: "utf8mb4_nopad_bin",
  },
};
const autoIncrementSQL: PerDialect<string> = {
  // BY DEFAULT accepts explicit IDs, as the other databases do.
  postgres: " GENERATED BY DEFAULT AS IDENTITY",
  sqlite: " AUTOINCREMENT",
  mysql: " AUTO_INCREMENT",
  mariadb: " AUTO_INCREMENT",
};
/** The type with its collation. */
function columnTypeSQL(
  { dataType, options }: ColumnDefinition,
  caps: FlavorCapabilities
): string {
  let sqlType: string;
  if (dataType.kind === "decimal") {
    // MySQL's scale limit is lower than the portable precision bound.
    requireOption(
      !isMySQLFamily(caps) || dataType.scale <= 30,
      "decimal.scale"
    );
    sqlType = `DECIMAL(${dataType.precision},${dataType.scale})`;
  } else if (dataType.kind === "string" && dataType.length !== undefined) {
    requireOption(dataType.length <= caps.maxStringLength, "string.length");
    sqlType = `VARCHAR(${dataType.length})`;
  } else sqlType = typeSQL[caps.dialect]?.[dataType.kind] as string;
  requireOption(!!sqlType, `type.${dataType.kind}`);
  if (options.collation !== undefined) {
    const collation = collationSQL[caps.dialect]?.[options.collation];
    requireOption(!!collation, `collation.${options.collation}`);
    sqlType += ` COLLATE ${collation}`;
  }
  return sqlType;
}
function generatedSQL(
  { options }: ColumnDefinition,
  flavor: ISQLFlavor,
  caps: FlavorCapabilities,
  adding: boolean
): string {
  const { as, storage } = options.generated!;
  requireOption(
    !!caps.generatedColumns?.[adding ? "addColumn" : "createTable"].includes(
      storage
    ),
    `${adding ? "addColumn" : "create_table"}.generated.${storage}`,
    adding && caps.dialect === "sqlite"
      ? "SQLite can add a stored column only to an empty table; use virtual"
      : undefined
  );
  for (const key of ["nullable", "collation"] as const)
    requireOption(
      caps.generatedColumns.options || options[key] === undefined,
      `generated.${key}`
    );
  requireOption(
    caps.generatedColumns.notNull || options.nullable !== false,
    "generated.notNull",
    "MariaDB has no NOT NULL for generated columns; use a check with Cond.isNotNull"
  );
  // The column definition keeps the expression in its serialized form.
  const sql = generatedColumnSQL(
    as as string,
    flavor,
    (name) => identifierSQL(name, caps),
    (value) => literalSQL(value, caps)
  );
  return ` GENERATED ALWAYS AS (${sql}) ${storage.toUpperCase()}`;
}
function columnSQL(
  column: ColumnDefinition,
  flavor: ISQLFlavor,
  caps: FlavorCapabilities,
  adding: boolean,
  inPrimaryKey = false
): string {
  const { name, dataType, options } = column;
  requireOption(caps.types.includes(dataType.kind), `type.${dataType.kind}`);
  const supportedOptions = adding
    ? caps.addColumnOptions
    : caps.createColumnOptions;
  for (const key of Object.keys(options)) {
    // An explicit false still requests no constraint.
    if (key === "primaryKey" && options.primaryKey === false) continue;
    if (key === "autoIncrement" && options.autoIncrement === false) continue;
    requireOption(
      supportedOptions.includes(key as any),
      `${adding ? "addColumn" : "create_table"}.${key}`,
      key === "autoIncrement" && caps.dialect === "duckdb"
        ? "DuckDB has no auto-increment columns; insert the IDs explicitly"
        : undefined
    );
  }
  const bounded = dataType.kind === "string" && dataType.length !== undefined;
  if (options.primaryKey) requireKeyType("primaryKey", column, caps);
  if (options.default !== undefined && !bounded)
    requireOption(
      caps.defaultTypes.includes(dataType.kind),
      `default.${dataType.kind}`
    );
  if (
    adding &&
    caps.notNullAddRequiresDefault &&
    options.nullable === false &&
    !options.generated
  )
    requireOption(
      options.default !== undefined && options.default.kind !== "null",
      "addColumn.notNullRequiresDefault"
    );
  return (
    `${identifierSQL(name, caps)} ${columnTypeSQL(column, caps)}` +
    (options.generated ? generatedSQL(column, flavor, caps, adding) : "") +
    (options.nullable === false || options.primaryKey || inPrimaryKey
      ? " NOT NULL"
      : options.nullable === true &&
        // MariaDB refuses the keyword too, and the meaning is the same without it.
        !(options.generated && caps.dialect === "mariadb")
      ? " NULL"
      : "") +
    (options.autoIncrement && caps.dialect !== "sqlite"
      ? autoIncrementSQL[caps.dialect]
      : "") +
    (options.primaryKey ? " PRIMARY KEY" : "") +
    // SQLite accepts the keyword only right after PRIMARY KEY.
    (options.autoIncrement && caps.dialect === "sqlite"
      ? autoIncrementSQL.sqlite
      : "") +
    (options.default !== undefined
      ? ` DEFAULT ${literalSQL(options.default, caps)}`
      : "")
  );
}
/** The subcommands of PostgreSQL and DuckDB that together replace a column definition. */
function alterColumnSQL(
  column: ColumnDefinition,
  caps: FlavorCapabilities
): string[] {
  const { nullable, autoIncrement, default: value } = column.options;
  const { kind } = column.dataType;
  requireOption(caps.types.includes(kind), `type.${kind}`);
  requireOption(
    !autoIncrement || caps.dialect !== "duckdb",
    "alterColumn.autoIncrement",
    "DuckDB has no auto-increment columns; insert the IDs explicitly"
  );
  return [
    // The old default might not convert to the new type. An identity column has
    // none and refuses the command, so autoIncrement cannot be lost silently.
    ...(autoIncrement ? [] : ["DROP DEFAULT"]),
    `TYPE ${columnTypeSQL(column, caps)}`,
    `${nullable ? "DROP" : "SET"} NOT NULL`,
    // Fails unless the column already is an identity column.
    ...(autoIncrement ? ["SET GENERATED BY DEFAULT"] : []),
    ...(value === undefined ? [] : [`SET DEFAULT ${literalSQL(value, caps)}`]),
  ].map(
    (change) => `ALTER COLUMN ${identifierSQL(column.name, caps)} ${change}`
  );
}
/** Distinct table names, the altered or created table first. */
function withReferencedTables(
  tableName: string,
  references: readonly { readonly table: string }[]
): string[] {
  return Array.from(new Set([tableName, ...references.map((r) => r.table)]));
}
function referencedTableSQL(
  tableName: string,
  referenced: string,
  caps: FlavorCapabilities
): string {
  const { schema, name } = splitTableName(referenced);
  if (caps.dialect !== "sqlite" || schema === undefined)
    return identifierSQL(referenced, caps);
  // SQLite cannot qualify the referenced table; it is always in the same schema.
  const own = splitTableName(tableName).schema ?? "main";
  requireOption(
    own.toLowerCase() === schema.toLowerCase(),
    "foreignKey.schema",
    "SQLite foreign keys cannot reference a table in another schema"
  );
  return identifierSQL(name, caps);
}
function foreignKeySQL(
  tableName: string,
  { columns, references }: ForeignKeyDefinition,
  caps: FlavorCapabilities,
  inline = false
): string {
  const { name, table, onDelete, onUpdate } = references;
  if (name !== undefined)
    requireOption(caps.foreignKeyNames, "foreignKey.name");
  for (const [option, action] of [
    ["onDelete", onDelete],
    ["onUpdate", onUpdate],
  ] as const)
    if (action !== undefined)
      requireOption(
        !!caps.referentialActions?.includes(action),
        `foreignKey.${option}.${action}`
      );
  const list = (names: readonly string[]) =>
    names.map((n) => identifierSQL(n, caps)).join(", ");
  return (
    (name === undefined ? "" : `CONSTRAINT ${identifierSQL(name, caps)} `) +
    (inline ? "" : `FOREIGN KEY (${list(columns)}) `) +
    `REFERENCES ${referencedTableSQL(tableName, table, caps)} (${list(
      references.columns
    )})` +
    (onDelete === undefined ? "" : ` ON DELETE ${onDelete}`) +
    (onUpdate === undefined ? "" : ` ON UPDATE ${onUpdate}`)
  );
}
/** Conditions are mutable, so nodes keep their own validated wire form. */
function conditionJSON(condition: Condition, usage: string): object {
  if (!(condition instanceof Condition))
    invalidDdl(`${usage} expects a condition made with Cond`);
  let json: any;
  try {
    json = JSON.parse(JSON.stringify(condition.toJSON()));
  } catch (error) {
    invalidDdl(`Invalid ${usage} condition: ${(error as Error).message}`);
  }
  ddlConditionSQL(json);
  return json;
}
function checkJSON(check: CheckConstraint): CheckDefinition {
  ddlObject(check, ["name", "condition"]);
  if (check.name !== undefined) ddlIdentifier(check.name);
  return Object.freeze({
    ...(check.name === undefined ? {} : { name: check.name }),
    condition: conditionJSON(check.condition, "check"),
  });
}
function checkFromJSON({
  condition,
  ...rest
}: CheckDefinition): CheckConstraint {
  return Object.freeze({ ...rest, condition: Condition.fromJSON(condition) });
}
function checkSQL(
  { name, condition }: CheckDefinition,
  caps: FlavorCapabilities
): string {
  if (name !== undefined)
    requireOption(
      caps.checkNames,
      "check.name",
      "DuckDB discards the name of a check"
    );
  return (
    (name === undefined ? "" : `CONSTRAINT ${identifierSQL(name, caps)} `) +
    `CHECK (${ddlConditionSQL(
      condition,
      (column) => identifierSQL(column, caps),
      (value) => literalSQL(value, caps, "check")
    )})`
  );
}

export class CreateTable extends DdlNode {
  private readonly columns: readonly ColumnDefinition[];
  private readonly flag: boolean;
  private readonly withoutRowidFlag: boolean;
  private readonly constraints: Omit<TableConstraints, "checks">;
  private readonly checks?: readonly CheckDefinition[];
  constructor(
    private readonly tableName: string,
    options: { ifNotExists?: boolean; withoutRowid?: boolean } = {},
    columns: readonly ColumnDefinition[] = [],
    constraints: TableConstraints = {}
  ) {
    super();
    ddlIdentifier(tableName, true);
    ddlObject(options, ["ifNotExists", "withoutRowid"]);
    this.withoutRowidFlag =
      options.withoutRowid === undefined ? false : options.withoutRowid;
    booleanFlag(this.withoutRowidFlag);
    this.flag = options.ifNotExists === undefined ? false : options.ifNotExists;
    booleanFlag(this.flag);
    this.columns = Object.freeze(
      columns.map((c) => columnDefinition(c.name, c.dataType, c.options))
    );
    ddlObject(constraints, ["primaryKey", "unique", "foreignKeys", "checks"]);
    this.constraints = Object.freeze({
      ...(constraints.primaryKey === undefined
        ? {}
        : { primaryKey: columnNames(constraints.primaryKey) }),
      ...(constraints.unique === undefined
        ? {}
        : { unique: Object.freeze(constraints.unique.map(columnNames)) }),
      ...(constraints.foreignKeys === undefined
        ? {}
        : {
            foreignKeys: Object.freeze(
              constraints.foreignKeys.map((key) =>
                foreignKeyDefinition(key.columns, key.references)
              )
            ),
          }),
    });
    if (constraints.checks !== undefined)
      this.checks = Object.freeze(constraints.checks.map(checkJSON));
  }
  private with(changes: {
    ifNotExists?: boolean;
    withoutRowid?: boolean;
    columns?: readonly ColumnDefinition[];
    constraints?: TableConstraints;
  }): CreateTable {
    return new CreateTable(
      this.tableName,
      {
        ifNotExists: changes.ifNotExists ?? this.flag,
        withoutRowid: changes.withoutRowid ?? this.withoutRowidFlag,
      },
      changes.columns ?? this.columns,
      {
        ...this.constraints,
        checks: this.checks?.map(checkFromJSON),
        ...changes.constraints,
      }
    );
  }
  /** WITHOUT ROWID needs the primary key, which might follow; toSQL checks it. */
  private validated(): CreateTable {
    const { withoutRowid, ...node } = this.toJSON();
    validateSchemaNode(node);
    return this;
  }
  column(
    name: string,
    dataType: ColumnType,
    options: CreateColumnOptions = {}
  ): CreateTable {
    ddlObject(options, [
      "nullable",
      "primaryKey",
      "autoIncrement",
      "default",
      "collation",
      "generated",
      "check",
    ]);
    const { check, ...columnOptions } = options;
    const result = this.with({
      columns: [
        ...this.columns,
        columnDefinition(name, dataType, columnOptions),
      ],
      ...(check !== undefined && {
        constraints: { checks: [...this.getChecks(), check] },
      }),
    });
    return result.validated();
  }
  /** Table-level primary key; its columns must already be defined. */
  primaryKey(columns: readonly string[]): CreateTable {
    if (this.constraints.primaryKey)
      invalidDdl("CREATE TABLE accepts one primary key");
    const result = this.with({
      constraints: { primaryKey: columnNames(columns) },
    });
    return result.validated();
  }
  /** Adds a unique constraint; its columns must already be defined. */
  unique(columns: readonly string[]): CreateTable {
    const result = this.with({
      constraints: {
        unique: [...this.getUniqueConstraints(), columnNames(columns)],
      },
    });
    return result.validated();
  }
  /** Adds a foreign key; its own columns must already be defined. */
  foreignKey(
    columns: readonly string[],
    references: ForeignKeyReference
  ): CreateTable {
    const result = this.with({
      constraints: {
        foreignKeys: [
          ...this.getForeignKeys(),
          foreignKeyDefinition(columns, references),
        ],
      },
    });
    return result.validated();
  }
  /** Refuses rows that break the condition; its columns must already be defined. */
  check(condition: Condition, options: { name?: string } = {}): CreateTable {
    ddlObject(options, ["name"]);
    const result = this.with({
      constraints: { checks: [...this.getChecks(), { ...options, condition }] },
    });
    return result.validated();
  }
  ifNotExists(value = true): CreateTable {
    booleanFlag(value);
    return this.with({ ifNotExists: value });
  }
  /** SQLite only: keeps the rows directly under the primary key. */
  withoutRowid(value = true): CreateTable {
    booleanFlag(value);
    return this.with({ withoutRowid: value });
  }
  clone(): CreateTable {
    return this.with({});
  }
  getTableName(): string {
    return this.tableName;
  }
  /** The created table, followed by the tables its foreign keys reference. */
  getTableNames(): string[] {
    return withReferencedTables(
      this.tableName,
      this.getForeignKeys().map((key) => key.references)
    );
  }
  getColumns(): readonly ColumnDefinition[] {
    return this.columns;
  }
  /** Primary key columns, whether declared on the table or on a column. */
  getPrimaryKey(): readonly string[] {
    return (
      this.constraints.primaryKey ??
      this.columns.filter((c) => c.options.primaryKey).map((c) => c.name)
    );
  }
  getUniqueConstraints(): readonly (readonly string[])[] {
    return this.constraints.unique ?? [];
  }
  getForeignKeys(): readonly ForeignKeyDefinition[] {
    return this.constraints.foreignKeys ?? [];
  }
  /** All checks, including those declared with a column. */
  getChecks(): readonly CheckConstraint[] {
    return (this.checks ?? []).map(checkFromJSON);
  }
  getIfNotExists(): boolean {
    return this.flag;
  }
  getWithoutRowid(): boolean {
    return this.withoutRowidFlag;
  }
  getOperationType(): MetadataOperationType {
    return MetadataOperationType.CREATE_TABLE;
  }
  toJSON(): {
    type: OperationType.CREATE_TABLE;
    tableName: string;
    columns: readonly ColumnDefinition[];
    ifNotExists: boolean;
    withoutRowid?: true;
    checks?: readonly CheckDefinition[];
  } & Omit<TableConstraints, "checks"> {
    return {
      type: OperationType.CREATE_TABLE,
      tableName: this.tableName,
      columns: this.columns,
      ifNotExists: this.flag,
      // Absent when unused, so existing payloads keep their exact bytes.
      ...this.constraints,
      ...(this.checks && { checks: this.checks }),
      ...(this.withoutRowidFlag ? { withoutRowid: true as const } : {}),
    };
  }
  private requireConstraint(
    kind: "primaryKey" | "unique" | "foreignKey",
    names: readonly string[],
    caps: FlavorCapabilities
  ): void {
    requireOption(
      !!caps.tableConstraints?.includes(kind),
      `create_table.${kind}`
    );
    for (const column of this.columns)
      if (names.includes(column.name)) requireKeyType(kind, column, caps);
  }
  private constraintSQL(
    kind: "primaryKey" | "unique",
    names: readonly string[],
    caps: FlavorCapabilities
  ): string {
    this.requireConstraint(kind, names, caps);
    return `${kind === "unique" ? "UNIQUE" : "PRIMARY KEY"} (${names
      .map((name) => identifierSQL(name, caps))
      .join(", ")})`;
  }
  toSQL(flavor: ISQLFlavor = new MySQLFlavor()): string {
    validateSchemaNode(this.toJSON());
    const caps = requireCapability(flavor, "create_table");
    if (this.flag)
      requireOption(caps.createIfNotExists, "CreateTable.ifNotExists");
    if (this.withoutRowidFlag)
      requireOption(
        caps.withoutRowid,
        "create_table.withoutRowid",
        "Only SQLite has WITHOUT ROWID tables"
      );
    if (isMySQLFamily(caps)) {
      const automatic = this.columns.find((c) => c.options.autoIncrement);
      for (const { options } of this.columns)
        requireOption(
          !automatic ||
            !options.generated ||
            !generatedColumnReferences(options.generated.as as string).includes(
              automatic.name
            ),
          "generated.autoIncrement",
          "MySQL cannot compute a generated column from an automatic ID"
        );
    }
    const { primaryKey, unique = [] } = this.constraints;
    // NOT NULL is explicit because SQLite allows NULL in table-level keys.
    const parts = this.columns.map((c) =>
      columnSQL(c, flavor, caps, false, primaryKey?.includes(c.name))
    );
    if (primaryKey)
      parts.push(this.constraintSQL("primaryKey", primaryKey, caps));
    for (const names of unique)
      parts.push(this.constraintSQL("unique", names, caps));
    for (const key of this.getForeignKeys()) {
      this.requireConstraint("foreignKey", key.columns, caps);
      parts.push(foreignKeySQL(this.tableName, key, caps));
    }
    if (this.checks)
      requireOption(
        !!caps.tableConstraints?.includes("check"),
        "create_table.check"
      );
    for (const check of this.checks ?? []) parts.push(checkSQL(check, caps));
    return `CREATE TABLE ${this.flag ? "IF NOT EXISTS " : ""}${identifierSQL(
      this.tableName,
      caps
    )} (${parts.join(", ")})${this.withoutRowidFlag ? " WITHOUT ROWID" : ""}`;
  }
  static fromJSON(node: any): CreateTable {
    validateSchemaNode(node);
    if (node.type !== OperationType.CREATE_TABLE)
      invalidDdl("Expected CreateTable");
    return new CreateTable(
      node.tableName,
      { ifNotExists: node.ifNotExists, withoutRowid: node.withoutRowid },
      node.columns,
      {
        primaryKey: node.primaryKey,
        unique: node.unique,
        foreignKeys: node.foreignKeys,
        checks: node.checks?.map(checkFromJSON),
      }
    );
  }
}
export class DropTable extends DdlNode {
  private readonly flag: boolean;
  constructor(
    private readonly tableName: string,
    options: { ifExists?: boolean } = {}
  ) {
    super();
    ddlIdentifier(tableName, true);
    ddlObject(options, ["ifExists"]);
    this.flag = options.ifExists === undefined ? false : options.ifExists;
    booleanFlag(this.flag);
  }
  ifExists(value = true): DropTable {
    return new DropTable(this.tableName, { ifExists: value });
  }
  clone(): DropTable {
    return new DropTable(this.tableName, { ifExists: this.flag });
  }
  getTableName(): string {
    return this.tableName;
  }
  getTableNames(): string[] {
    return [this.tableName];
  }
  getIfExists(): boolean {
    return this.flag;
  }
  getOperationType(): MetadataOperationType {
    return MetadataOperationType.DROP_TABLE;
  }
  toJSON() {
    return {
      type: OperationType.DROP_TABLE,
      tableName: this.tableName,
      ifExists: this.flag,
    };
  }
  toSQL(flavor: ISQLFlavor = new MySQLFlavor()): string {
    validateSchemaNode(this.toJSON());
    const caps = requireCapability(flavor, "drop_table");
    if (this.flag) requireOption(caps.dropIfExists, "DropTable.ifExists");
    return `DROP TABLE ${this.flag ? "IF EXISTS " : ""}${identifierSQL(
      this.tableName,
      caps
    )}`;
  }
  static fromJSON(node: any): DropTable {
    validateSchemaNode(node);
    if (node.type !== OperationType.DROP_TABLE)
      invalidDdl("Expected DropTable");
    return new DropTable(node.tableName, { ifExists: node.ifExists });
  }
}
/** Deletes all rows and restarts automatic IDs. */
export class TruncateTable extends DdlNode {
  constructor(private readonly tableName: string) {
    super();
    ddlIdentifier(tableName, true);
  }
  clone(): TruncateTable {
    return new TruncateTable(this.tableName);
  }
  getTableName(): string {
    return this.tableName;
  }
  getTableNames(): string[] {
    return [this.tableName];
  }
  getOperationType(): MetadataOperationType {
    return MetadataOperationType.TRUNCATE_TABLE;
  }
  toJSON() {
    return { type: OperationType.TRUNCATE_TABLE, tableName: this.tableName };
  }
  toSQL(flavor: ISQLFlavor = new MySQLFlavor()): string {
    validateSchemaNode(this.toJSON());
    requireOption(
      flavor.capabilities?.dialect !== "sqlite",
      "truncate_table",
      "SQLite has no TRUNCATE; Q.delete(table) deletes all rows, but AUTOINCREMENT IDs continue"
    );
    const caps = requireCapability(flavor, "truncate_table");
    return (
      `TRUNCATE TABLE ${identifierSQL(this.tableName, caps)}` +
      // MySQL always restarts the IDs, PostgreSQL only when asked.
      (caps.dialect === "postgres" ? " RESTART IDENTITY" : "")
    );
  }
  static fromJSON(node: any): TruncateTable {
    validateSchemaNode(node);
    if (node.type !== OperationType.TRUNCATE_TABLE)
      invalidDdl("Expected TruncateTable");
    return new TruncateTable(node.tableName);
  }
}
export class AlterTable extends DdlNode {
  private readonly flag: boolean;
  private readonly action?: AlterAction<CheckDefinition>;
  constructor(
    private readonly tableName: string,
    options: { ifExists?: boolean } = {},
    input?: AlterTableAction
  ) {
    super();
    ddlIdentifier(tableName, true);
    ddlObject(options, ["ifExists"]);
    this.flag = options.ifExists === undefined ? false : options.ifExists;
    booleanFlag(this.flag);
    if (input !== undefined) {
      const action = convertCheck(input, checkJSON);
      validateAction(action);
      this.action = Object.freeze(
        action.kind === "addColumn"
          ? {
              kind: action.kind,
              column: columnDefinition(
                action.column.name,
                action.column.dataType,
                action.column.options
              ),
              ...(action.references === undefined
                ? {}
                : { references: columnReference(action.references) }),
              ...(action.check === undefined ? {} : { check: action.check }),
            }
          : action.kind === "alterColumn"
          ? {
              kind: action.kind,
              column: alteredColumnDefinition(
                action.column.name,
                action.column.dataType,
                action.column.options as AlterColumnOptions
              ),
            }
          : action.kind === "addForeignKey"
          ? {
              kind: action.kind,
              foreignKey: foreignKeyDefinition(
                action.foreignKey.columns,
                action.foreignKey.references
              ),
            }
          : { ...action }
      );
    }
  }
  private withAction(action: AlterTableAction): AlterTable {
    if (this.action)
      invalidDdl(
        "ALTER TABLE accepts one action; create another node for the next action"
      );
    return new AlterTable(this.tableName, { ifExists: this.flag }, action);
  }
  addColumn(
    name: string,
    dataType: ColumnType,
    options: AddColumnOptions = {}
  ): AlterTable {
    ddlObject(options, [
      "nullable",
      "primaryKey",
      "autoIncrement",
      "default",
      "collation",
      "generated",
      "references",
      "check",
    ]);
    const { references, check, ...columnOptions } = options;
    return this.withAction({
      kind: "addColumn",
      column: columnDefinition(name, dataType, columnOptions),
      ...(references === undefined ? {} : { references }),
      ...(check === undefined ? {} : { check }),
    });
  }
  /**
   * Replaces the definition of an existing column. Pass all of it: an omitted
   * default, collation or autoIncrement is removed. Keys and indexes stay.
   */
  alterColumn(
    name: string,
    dataType: ColumnType,
    options: AlterColumnOptions
  ): AlterTable {
    return this.withAction({
      kind: "alterColumn",
      column: alteredColumnDefinition(name, dataType, options),
    });
  }
  /** Adds a foreign key on existing columns. */
  addForeignKey(
    columns: readonly string[],
    references: ForeignKeyReference
  ): AlterTable {
    return this.withAction({
      kind: "addForeignKey",
      foreignKey: foreignKeyDefinition(columns, references),
    });
  }
  /**
   * Drops a foreign key by its constraint name. PostgreSQL has no syntax
   * limited to foreign keys, so there the name can match any constraint.
   */
  dropForeignKey(name: string): AlterTable {
    return this.withAction({ kind: "dropForeignKey", name });
  }
  /** Adds a check; existing rows must already meet it. */
  addCheck(condition: Condition, options: { name?: string } = {}): AlterTable {
    ddlObject(options, ["name"]);
    return this.withAction({
      kind: "addCheck",
      check: { ...options, condition },
    });
  }
  /**
   * Drops a check by its constraint name. PostgreSQL and MariaDB have no syntax
   * limited to checks, so there the name can match any constraint.
   */
  dropCheck(name: string): AlterTable {
    return this.withAction({ kind: "dropCheck", name });
  }
  dropColumn(name: string): AlterTable {
    return this.withAction({ kind: "dropColumn", name });
  }
  renameColumn(name: string, newName: string): AlterTable {
    return this.withAction({ kind: "renameColumn", name, newName });
  }
  ifExists(value = true): AlterTable {
    return new AlterTable(
      this.tableName,
      { ifExists: value },
      this.getAction()
    );
  }
  clone(): AlterTable {
    return new AlterTable(
      this.tableName,
      { ifExists: this.flag },
      this.getAction()
    );
  }
  getTableName(): string {
    return this.tableName;
  }
  /** The altered table, followed by the table a new foreign key references. */
  getTableNames(): string[] {
    const { action } = this;
    const references =
      action?.kind === "addColumn"
        ? action.references
        : action?.kind === "addForeignKey"
        ? action.foreignKey.references
        : undefined;
    return withReferencedTables(this.tableName, references ? [references] : []);
  }
  getIfExists(): boolean {
    return this.flag;
  }
  getAction(): AlterTableAction | undefined {
    const { action } = this;
    return action && convertCheck(action, checkFromJSON);
  }
  getOperationType(): MetadataOperationType {
    return MetadataOperationType.ALTER_TABLE;
  }
  // The `!` in toJSON methods keep the published types as they were before strict mode.
  toJSON() {
    return {
      type: OperationType.ALTER_TABLE,
      tableName: this.tableName,
      ifExists: this.flag,
      action: this.action!,
    };
  }
  toSQL(flavor: ISQLFlavor = new MySQLFlavor()): string {
    validateSchemaNode(this.toJSON());
    const action = this.action!;
    if (
      flavor.capabilities?.dialect === "sqlite" &&
      (action.kind === "addForeignKey" || action.kind === "dropForeignKey")
    )
      requireOption(
        false,
        action.kind,
        action.kind === "addForeignKey"
          ? "SQLite can add a foreign key only with a new column (addColumn with references) or in createTable; for an existing column, rebuild the table"
          : "SQLite cannot drop a foreign key; rebuild the table without it"
      );
    if (action.kind === "addCheck" || action.kind === "dropCheck")
      requireOption(
        !["sqlite", "duckdb"].includes(flavor.capabilities?.dialect ?? ""),
        action.kind,
        flavor.capabilities?.dialect === "sqlite"
          ? "Rebuild the table, or declare the check with a new column (addColumn with check)"
          : "DuckDB supports checks only in createTable"
      );
    if (action.kind === "alterColumn")
      requireOption(
        !["sqlite", "duckdb"].includes(flavor.capabilities?.dialect ?? ""),
        action.kind,
        flavor.capabilities?.dialect === "sqlite"
          ? "SQLite cannot change an existing column; rebuild the table"
          : "DuckDB cannot replace a column definition in one statement; run toSQLStatements() in one transaction"
      );
    const caps = requireCapability(flavor, action.kind);
    const prefix = this.prefixSQL(caps);
    if (action.kind === "addColumn")
      return (
        prefix +
        `ADD COLUMN ${columnSQL(action.column, flavor, caps, true)}` +
        (action.references
          ? this.addedReferenceSQL(action.column, action.references, caps)
          : "") +
        (action.check ? this.addedCheckSQL(action.check, caps) : "")
      );
    if (action.kind === "addCheck")
      return prefix + `ADD ${checkSQL(action.check, caps)}`;
    if (action.kind === "alterColumn")
      return (
        prefix +
        (isMySQLFamily(caps)
          ? `MODIFY COLUMN ${columnSQL(action.column, flavor, caps, false)}`
          : alterColumnSQL(action.column, caps).join(", "))
      );
    if (action.kind === "addForeignKey")
      return (
        prefix + `ADD ${foreignKeySQL(this.tableName, action.foreignKey, caps)}`
      );
    if (action.kind === "dropForeignKey" || action.kind === "dropCheck")
      return (
        prefix +
        `DROP ${
          !isMySQLFamily(caps)
            ? "CONSTRAINT"
            : action.kind === "dropForeignKey"
            ? "FOREIGN KEY"
            : caps.dialect === "mariadb"
            ? "CONSTRAINT"
            : "CHECK"
        } ${identifierSQL(action.name, caps)}`
      );
    if (action.kind === "dropColumn")
      return prefix + `DROP COLUMN ${identifierSQL(action.name, caps)}`;
    return (
      prefix +
      `RENAME COLUMN ${identifierSQL(action.name, caps)} TO ${identifierSQL(
        action.newName,
        caps
      )}`
    );
  }
  /** DuckDB accepts one change per statement, so there `alterColumn` has several. */
  toSQLStatements(flavor: ISQLFlavor = new MySQLFlavor()): string[] {
    const { action } = this;
    const caps = flavor.capabilities;
    if (action?.kind !== "alterColumn" || caps?.dialect !== "duckdb")
      return super.toSQLStatements(flavor);
    validateSchemaNode(this.toJSON());
    const prefix = this.prefixSQL(caps);
    return alterColumnSQL(action.column, caps).map((change) => prefix + change);
  }
  private prefixSQL(caps: FlavorCapabilities): string {
    if (this.flag) requireOption(caps.alterIfExists, "AlterTable.ifExists");
    return `ALTER TABLE ${this.flag ? "IF EXISTS " : ""}${identifierSQL(
      this.tableName,
      caps
    )} `;
  }
  private addedReferenceSQL(
    column: ColumnDefinition,
    { column: referenced, ...options }: ColumnReference,
    caps: FlavorCapabilities
  ): string {
    requireOption(caps.addColumnReferences, "addColumn.references");
    requireKeyType("foreignKey", column, caps);
    const value = column.options.default;
    // SQLite refuses this only once the table has rows.
    requireOption(
      caps.dialect !== "sqlite" || !value || value.kind === "null",
      "addColumn.references.default",
      "SQLite requires a new column with a foreign key to default to NULL"
    );
    const key = foreignKeyDefinition([column.name], {
      ...options,
      columns: [referenced],
    });
    // MySQL silently ignores a foreign key declared inside the column.
    const separate = isMySQLFamily(caps);
    return (
      (separate ? ", ADD " : " ") +
      foreignKeySQL(this.tableName, key, caps, !separate)
    );
  }
  private addedCheckSQL(
    check: CheckDefinition,
    caps: FlavorCapabilities
  ): string {
    requireOption(caps.addColumnCheck, "addColumn.check");
    // Inside the column, MySQL lets a check use only that column.
    return (isMySQLFamily(caps) ? ", ADD " : " ") + checkSQL(check, caps);
  }
  static fromJSON(node: any): AlterTable {
    validateSchemaNode(node);
    if (node.type !== OperationType.ALTER_TABLE)
      invalidDdl("Expected AlterTable");
    return new AlterTable(
      node.tableName,
      { ifExists: node.ifExists },
      convertCheck(node.action, checkFromJSON)
    );
  }
}

/** Split a validated table name; index names share the table's schema. */
function splitTableName(tableName: string): { schema?: string; name: string } {
  const parts = tableName.split(".");
  return parts.length === 2
    ? { schema: parts[0], name: parts[1] }
    : { name: parts[0] };
}
function qualifiedIndexSQL(
  indexName: string,
  tableName: string | undefined,
  caps: FlavorCapabilities
): string {
  const schema =
    tableName === undefined ? undefined : splitTableName(tableName).schema;
  return identifierSQL(schema ? `${schema}.${indexName}` : indexName, caps);
}
export interface CreateIndexOptions {
  on?: string;
  unique?: boolean;
  ifNotExists?: boolean;
  /** Indexes only matching rows; plain columns and literals only. */
  where?: Condition;
}
export class CreateIndex extends DdlNode {
  private readonly tableName?: string;
  private readonly columns: readonly IndexColumn[];
  private readonly uniqueFlag: boolean;
  private readonly condition?: object;
  private readonly flag: boolean;
  constructor(
    private readonly indexName: string,
    options: CreateIndexOptions = {},
    columns: readonly IndexColumn[] = []
  ) {
    super();
    ddlIdentifier(indexName);
    ddlObject(options, ["on", "unique", "ifNotExists", "where"]);
    if (options.on !== undefined) ddlIdentifier(options.on, true);
    this.tableName = options.on;
    this.uniqueFlag = options.unique === undefined ? false : options.unique;
    booleanFlag(this.uniqueFlag);
    this.flag = options.ifNotExists === undefined ? false : options.ifNotExists;
    booleanFlag(this.flag);
    this.columns = Object.freeze(
      columns.map((c) => indexColumn(c.name, c.direction))
    );
    if (hasDuplicateNames(this.columns.map((c) => c.name)))
      invalidDdl("Duplicate index column name");
    if (options.where !== undefined)
      this.condition = conditionJSON(options.where, "where");
  }
  private with(
    options: CreateIndexOptions,
    columns: readonly IndexColumn[] = this.columns
  ): CreateIndex {
    return new CreateIndex(
      this.indexName,
      {
        on: this.tableName,
        unique: this.uniqueFlag,
        ifNotExists: this.flag,
        where: this.getWhere(),
        ...options,
      },
      columns
    );
  }
  on(tableName: string): CreateIndex {
    ddlIdentifier(tableName, true);
    return this.with({ on: tableName });
  }
  column(name: string, direction: IndexDirection = "ASC"): CreateIndex {
    return this.with({}, [...this.columns, indexColumn(name, direction)]);
  }
  unique(value = true): CreateIndex {
    return this.with({ unique: value });
  }
  /** Makes a partial index; repeated calls combine with AND, as in queries. */
  where(condition: Condition): CreateIndex {
    if (!(condition instanceof Condition))
      invalidDdl("where expects a condition made with Cond");
    const current = this.getWhere();
    return this.with({
      where: current ? Cond.and([current, condition])! : condition,
    });
  }
  ifNotExists(value = true): CreateIndex {
    return this.with({ ifNotExists: value });
  }
  clone(): CreateIndex {
    return this.with({});
  }
  getIndexName(): string {
    return this.indexName;
  }
  getTableName(): string | undefined {
    return this.tableName;
  }
  getTableNames(): string[] {
    return this.tableName === undefined ? [] : [this.tableName];
  }
  getColumns(): readonly IndexColumn[] {
    return this.columns;
  }
  getWhere(): Condition | undefined {
    return this.condition && Condition.fromJSON(this.condition);
  }
  getUnique(): boolean {
    return this.uniqueFlag;
  }
  getIfNotExists(): boolean {
    return this.flag;
  }
  getOperationType(): MetadataOperationType {
    return MetadataOperationType.CREATE_INDEX;
  }
  toJSON() {
    return {
      type: OperationType.CREATE_INDEX,
      indexName: this.indexName,
      tableName: this.tableName!,
      columns: this.columns,
      unique: this.uniqueFlag,
      ifNotExists: this.flag,
      ...(this.condition && { where: this.condition })!,
    };
  }
  toSQL(flavor: ISQLFlavor = new MySQLFlavor()): string {
    validateSchemaNode(this.toJSON());
    const caps = requireCapability(flavor, "create_index");
    if (this.uniqueFlag) requireOption(caps.uniqueIndex, "CreateIndex.unique");
    if (this.flag)
      requireOption(caps.createIndexIfNotExists, "CreateIndex.ifNotExists");
    if (this.columns.some((c) => c.direction === "DESC"))
      requireOption(caps.indexDescending, "CreateIndex.descending");
    if (this.condition) requireOption(caps.partialIndex, "CreateIndex.where");
    const tableName = this.tableName!;
    // SQLite qualifies the index name; the others qualify the table name.
    const sqlite = caps.dialect === "sqlite";
    const index = sqlite
      ? qualifiedIndexSQL(this.indexName, tableName, caps)
      : identifierSQL(this.indexName, caps);
    const table = identifierSQL(
      sqlite ? splitTableName(tableName).name : tableName,
      caps
    );
    return `CREATE ${this.uniqueFlag ? "UNIQUE " : ""}INDEX ${
      this.flag ? "IF NOT EXISTS " : ""
    }${index} ON ${table} (${this.columns
      .map(
        (c) =>
          identifierSQL(c.name, caps) + (c.direction === "DESC" ? " DESC" : "")
      )
      .join(", ")})${
      this.condition
        ? ` WHERE ${ddlConditionSQL(
            this.condition,
            (name) => identifierSQL(name, caps),
            (value) => literalSQL(value, caps)
          )}`
        : ""
    }`;
  }
  static fromJSON(node: any): CreateIndex {
    validateSchemaNode(node);
    if (node.type !== OperationType.CREATE_INDEX)
      invalidDdl("Expected CreateIndex");
    return new CreateIndex(
      node.indexName,
      {
        on: node.tableName,
        unique: node.unique,
        ifNotExists: node.ifNotExists,
        where:
          node.where === undefined ? undefined : Condition.fromJSON(node.where),
      },
      node.columns
    );
  }
}
export interface DropIndexOptions {
  on?: string;
  ifExists?: boolean;
}
export class DropIndex extends DdlNode {
  private readonly tableName?: string;
  private readonly flag: boolean;
  constructor(
    private readonly indexName: string,
    options: DropIndexOptions = {}
  ) {
    super();
    ddlIdentifier(indexName);
    ddlObject(options, ["on", "ifExists"]);
    if (options.on !== undefined) ddlIdentifier(options.on, true);
    this.tableName = options.on;
    this.flag = options.ifExists === undefined ? false : options.ifExists;
    booleanFlag(this.flag);
  }
  on(tableName: string): DropIndex {
    ddlIdentifier(tableName, true);
    return new DropIndex(this.indexName, {
      on: tableName,
      ifExists: this.flag,
    });
  }
  ifExists(value = true): DropIndex {
    return new DropIndex(this.indexName, {
      on: this.tableName,
      ifExists: value,
    });
  }
  clone(): DropIndex {
    return new DropIndex(this.indexName, {
      on: this.tableName,
      ifExists: this.flag,
    });
  }
  getIndexName(): string {
    return this.indexName;
  }
  getTableName(): string | undefined {
    return this.tableName;
  }
  /** Empty without `on`; only MySQL verifies that the index is on this table. */
  getTableNames(): string[] {
    return this.tableName === undefined ? [] : [this.tableName];
  }
  getIfExists(): boolean {
    return this.flag;
  }
  getOperationType(): MetadataOperationType {
    return MetadataOperationType.DROP_INDEX;
  }
  toJSON() {
    return {
      type: OperationType.DROP_INDEX,
      indexName: this.indexName,
      tableName: this.tableName!,
      ifExists: this.flag,
    };
  }
  toSQL(flavor: ISQLFlavor = new MySQLFlavor()): string {
    validateSchemaNode(this.toJSON());
    const caps = requireCapability(flavor, "drop_index");
    if (this.flag) requireOption(caps.dropIndexIfExists, "DropIndex.ifExists");
    if (caps.dropIndexRequiresTable) {
      requireOption(this.tableName !== undefined, "DropIndex.tableRequired");
      // MySQL's DROP INDEX `PRIMARY` removes the primary key, not an index.
      requireOption(
        this.indexName.toUpperCase() !== "PRIMARY",
        "DropIndex.primaryKey"
      );
      return `DROP INDEX ${identifierSQL(
        this.indexName,
        caps
      )} ON ${identifierSQL(this.tableName!, caps)}`;
    }
    return `DROP INDEX ${this.flag ? "IF EXISTS " : ""}${qualifiedIndexSQL(
      this.indexName,
      this.tableName,
      caps
    )}`;
  }
  static fromJSON(node: any): DropIndex {
    validateSchemaNode(node);
    if (node.type !== OperationType.DROP_INDEX)
      invalidDdl("Expected DropIndex");
    return new DropIndex(node.indexName, {
      on: node.tableName,
      ifExists: node.ifExists,
    });
  }
}
