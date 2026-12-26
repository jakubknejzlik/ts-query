// Load the dependency-free base before bindings enters the existing Query cycle.
import { SchemaNode } from "./SchemaNode";
import { toSQLWithBindings, SQLWithBindings } from "./bindings";
import { Cond, Condition } from "./Condition";
import { ISQLFlavor } from "./Flavor";
import { indexConditionSQL } from "./index-condition";
import { MySQLFlavor } from "./flavors/mysql";
import { MetadataOperationType, OperationType } from "./interfaces";
import {
  FlavorCapabilities,
  UnsupportedOperationError,
  requireCapability,
} from "./capabilities";
import {
  ColumnDefinition,
  ColumnOptions,
  ColumnType,
  DdlLiteral,
  IndexColumn,
  IndexDirection,
  TableConstraints,
  columnDefinition,
  columnNames,
  ddlIdentifier,
  ddlObject,
  hasDuplicateNames,
  indexColumn,
  invalidDdl,
} from "./ddl-types";
import {
  booleanFlag,
  validateAction,
  validateSchemaNode,
} from "./schema-validation";

export type AlterTableAction =
  | { readonly kind: "addColumn"; readonly column: ColumnDefinition }
  | { readonly kind: "dropColumn"; readonly name: string }
  | {
      readonly kind: "renameColumn";
      readonly name: string;
      readonly newName: string;
    };

abstract class DdlNode extends SchemaNode {
  toSQLWithBindings(flavor?: ISQLFlavor): SQLWithBindings {
    return toSQLWithBindings(this, flavor);
  }
}
function requireOption(supported: boolean, option: string): void {
  if (!supported) throw new UnsupportedOperationError(option);
}
/** Names have already passed strict validation; escape each component independently. */
function identifierSQL(name: string, caps: FlavorCapabilities): string {
  const quote = ["mysql", "sqlite"].includes(caps.dialect) ? "`" : '"';
  return name
    .split(".")
    .map((part) => `${quote}${part}${quote}`)
    .join(".");
}
function literalSQL(value: DdlLiteral, caps: FlavorCapabilities): string {
  if (value.kind === "null") return "NULL";
  if (value.kind === "boolean") return value.value ? "TRUE" : "FALSE";
  if (value.kind === "number") return String(value.value);
  // MySQL's backslash handling depends on sql_mode. Reject this case rather than
  // change a literal's meaning under NO_BACKSLASH_ESCAPES.
  requireOption(
    caps.dialect !== "mysql" || !value.value.includes("\\"),
    "default.string.backslash"
  );
  // Explicit escape strings keep PostgreSQL defaults independent of its
  // standard_conforming_strings session setting.
  if (caps.dialect === "postgres" && value.value.includes("\\"))
    return `E'${value.value.replace(/\\/g, "\\\\").replace(/'/g, "''")}'`;
  return `'${value.value.replace(/'/g, "''")}'`;
}
function requireKeyType(
  kind: "primaryKey" | "unique",
  dataType: ColumnType,
  caps: FlavorCapabilities
): void {
  if (dataType.kind === "string" && dataType.length !== undefined) {
    requireOption(
      dataType.length <= caps.maxStringKeyLength,
      `${kind}.string.length`
    );
    return;
  }
  const types = kind === "unique" ? caps.uniqueTypes : caps.primaryKeyTypes;
  requireOption(!!types?.includes(dataType.kind), `${kind}.${dataType.kind}`);
}
const typeSQL = {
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
  mysql: {
    boolean: "BOOLEAN",
    int32: "INT",
    int64: "BIGINT",
    float64: "DOUBLE",
    string: "TEXT",
    date: "DATE",
    timestamp: "DATETIME",
    json: "JSON",
  },
};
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
    // An explicit false primaryKey still requests no constraint.
    if (key === "primaryKey" && options.primaryKey === false) continue;
    requireOption(
      supportedOptions.includes(key as any),
      `${adding ? "addColumn" : "create_table"}.${key}`
    );
  }
  const bounded = dataType.kind === "string" && dataType.length !== undefined;
  if (options.primaryKey) requireKeyType("primaryKey", dataType, caps);
  if (options.default !== undefined && !bounded)
    requireOption(
      caps.defaultTypes.includes(dataType.kind),
      `default.${dataType.kind}`
    );
  if (adding && caps.notNullAddRequiresDefault && options.nullable === false)
    requireOption(
      options.default !== undefined && options.default.kind !== "null",
      "addColumn.notNullRequiresDefault"
    );
  let sqlType: string;
  if (dataType.kind === "decimal") {
    // MySQL's scale limit is lower than the portable precision bound.
    requireOption(
      caps.dialect !== "mysql" || dataType.scale <= 30,
      "decimal.scale"
    );
    sqlType = `DECIMAL(${dataType.precision},${dataType.scale})`;
  } else if (dataType.kind === "string" && dataType.length !== undefined) {
    requireOption(dataType.length <= caps.maxStringLength, "string.length");
    sqlType = `VARCHAR(${dataType.length})`;
  } else sqlType = typeSQL[caps.dialect]?.[dataType.kind];
  requireOption(!!sqlType, `type.${dataType.kind}`);
  return (
    `${identifierSQL(name, caps)} ${sqlType}` +
    (options.nullable === false || options.primaryKey || inPrimaryKey
      ? " NOT NULL"
      : options.nullable === true
      ? " NULL"
      : "") +
    (options.primaryKey ? " PRIMARY KEY" : "") +
    (options.default !== undefined
      ? ` DEFAULT ${literalSQL(options.default, caps)}`
      : "")
  );
}

export class CreateTable extends DdlNode {
  private readonly columns: readonly ColumnDefinition[];
  private readonly flag: boolean;
  private readonly constraints: TableConstraints;
  constructor(
    private readonly tableName: string,
    options: { ifNotExists?: boolean } = {},
    columns: readonly ColumnDefinition[] = [],
    constraints: TableConstraints = {}
  ) {
    super();
    ddlIdentifier(tableName, true);
    ddlObject(options, ["ifNotExists"]);
    this.flag = options.ifNotExists === undefined ? false : options.ifNotExists;
    booleanFlag(this.flag);
    this.columns = Object.freeze(
      columns.map((c) => columnDefinition(c.name, c.dataType, c.options))
    );
    ddlObject(constraints, ["primaryKey", "unique"]);
    this.constraints = Object.freeze({
      ...(constraints.primaryKey === undefined
        ? {}
        : { primaryKey: columnNames(constraints.primaryKey) }),
      ...(constraints.unique === undefined
        ? {}
        : { unique: Object.freeze(constraints.unique.map(columnNames)) }),
    });
  }
  private with(changes: {
    ifNotExists?: boolean;
    columns?: readonly ColumnDefinition[];
    constraints?: TableConstraints;
  }): CreateTable {
    return new CreateTable(
      this.tableName,
      { ifNotExists: changes.ifNotExists ?? this.flag },
      changes.columns ?? this.columns,
      { ...this.constraints, ...changes.constraints }
    );
  }
  column(
    name: string,
    dataType: ColumnType,
    options: ColumnOptions = {}
  ): CreateTable {
    const result = this.with({
      columns: [...this.columns, columnDefinition(name, dataType, options)],
    });
    validateSchemaNode(result.toJSON());
    return result;
  }
  /** Table-level primary key; its columns must already be defined. */
  primaryKey(columns: readonly string[]): CreateTable {
    if (this.constraints.primaryKey)
      invalidDdl("CREATE TABLE accepts one primary key");
    const result = this.with({
      constraints: { primaryKey: columnNames(columns) },
    });
    validateSchemaNode(result.toJSON());
    return result;
  }
  /** Adds a unique constraint; its columns must already be defined. */
  unique(columns: readonly string[]): CreateTable {
    const result = this.with({
      constraints: {
        unique: [...this.getUniqueConstraints(), columnNames(columns)],
      },
    });
    validateSchemaNode(result.toJSON());
    return result;
  }
  ifNotExists(value = true): CreateTable {
    booleanFlag(value);
    return this.with({ ifNotExists: value });
  }
  clone(): CreateTable {
    return this.with({});
  }
  getTableName(): string {
    return this.tableName;
  }
  getTableNames(): string[] {
    return [this.tableName];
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
  getIfNotExists(): boolean {
    return this.flag;
  }
  getOperationType(): MetadataOperationType {
    return MetadataOperationType.CREATE_TABLE;
  }
  toJSON() {
    return {
      type: OperationType.CREATE_TABLE,
      tableName: this.tableName,
      columns: this.columns,
      ifNotExists: this.flag,
      // Absent when unused, so existing payloads keep their exact bytes.
      ...this.constraints,
    };
  }
  private constraintSQL(
    kind: "primaryKey" | "unique",
    names: readonly string[],
    caps: FlavorCapabilities
  ): string {
    requireOption(
      !!caps.tableConstraints?.includes(kind),
      `create_table.${kind}`
    );
    for (const { name, dataType } of this.columns)
      if (names.includes(name)) requireKeyType(kind, dataType, caps);
    return `${kind === "unique" ? "UNIQUE" : "PRIMARY KEY"} (${names
      .map((name) => identifierSQL(name, caps))
      .join(", ")})`;
  }
  toSQL(flavor: ISQLFlavor = new MySQLFlavor()): string {
    validateSchemaNode(this.toJSON());
    const caps = requireCapability(flavor, "create_table");
    if (this.flag)
      requireOption(caps.createIfNotExists, "CreateTable.ifNotExists");
    const { primaryKey, unique = [] } = this.constraints;
    // NOT NULL is explicit because SQLite allows NULL in table-level keys.
    const parts = this.columns.map((c) =>
      columnSQL(c, flavor, caps, false, primaryKey?.includes(c.name))
    );
    if (primaryKey)
      parts.push(this.constraintSQL("primaryKey", primaryKey, caps));
    for (const names of unique)
      parts.push(this.constraintSQL("unique", names, caps));
    return `CREATE TABLE ${this.flag ? "IF NOT EXISTS " : ""}${identifierSQL(
      this.tableName,
      caps
    )} (${parts.join(", ")})`;
  }
  static fromJSON(node: any): CreateTable {
    validateSchemaNode(node);
    if (node.type !== OperationType.CREATE_TABLE)
      invalidDdl("Expected CreateTable");
    return new CreateTable(
      node.tableName,
      { ifNotExists: node.ifNotExists },
      node.columns,
      { primaryKey: node.primaryKey, unique: node.unique }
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
export class AlterTable extends DdlNode {
  private readonly flag: boolean;
  private readonly action?: AlterTableAction;
  constructor(
    private readonly tableName: string,
    options: { ifExists?: boolean } = {},
    action?: AlterTableAction
  ) {
    super();
    ddlIdentifier(tableName, true);
    ddlObject(options, ["ifExists"]);
    this.flag = options.ifExists === undefined ? false : options.ifExists;
    booleanFlag(this.flag);
    if (action !== undefined) {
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
    options: ColumnOptions = {}
  ): AlterTable {
    return this.withAction({
      kind: "addColumn",
      column: columnDefinition(name, dataType, options),
    });
  }
  dropColumn(name: string): AlterTable {
    return this.withAction({ kind: "dropColumn", name });
  }
  renameColumn(name: string, newName: string): AlterTable {
    return this.withAction({ kind: "renameColumn", name, newName });
  }
  ifExists(value = true): AlterTable {
    return new AlterTable(this.tableName, { ifExists: value }, this.action);
  }
  clone(): AlterTable {
    return new AlterTable(this.tableName, { ifExists: this.flag }, this.action);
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
  getAction(): AlterTableAction | undefined {
    return this.action;
  }
  getOperationType(): MetadataOperationType {
    return MetadataOperationType.ALTER_TABLE;
  }
  toJSON() {
    return {
      type: OperationType.ALTER_TABLE,
      tableName: this.tableName,
      ifExists: this.flag,
      action: this.action,
    };
  }
  toSQL(flavor: ISQLFlavor = new MySQLFlavor()): string {
    validateSchemaNode(this.toJSON());
    const action = this.action!;
    const caps = requireCapability(flavor, action.kind);
    if (this.flag) requireOption(caps.alterIfExists, "AlterTable.ifExists");
    const prefix = `ALTER TABLE ${this.flag ? "IF EXISTS " : ""}${identifierSQL(
      this.tableName,
      caps
    )} `;
    if (action.kind === "addColumn")
      return (
        prefix + `ADD COLUMN ${columnSQL(action.column, flavor, caps, true)}`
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
  static fromJSON(node: any): AlterTable {
    validateSchemaNode(node);
    if (node.type !== OperationType.ALTER_TABLE)
      invalidDdl("Expected AlterTable");
    return new AlterTable(
      node.tableName,
      { ifExists: node.ifExists },
      node.action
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
/** Conditions are mutable, so the node keeps its own validated wire form. */
function indexConditionJSON(condition: Condition): object {
  if (!(condition instanceof Condition))
    invalidDdl("where expects a condition made with Cond");
  let json: any;
  try {
    json = JSON.parse(JSON.stringify(condition.toJSON()));
  } catch (error) {
    invalidDdl(`Invalid index condition: ${(error as Error).message}`);
  }
  indexConditionSQL(json);
  return json;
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
      this.condition = indexConditionJSON(options.where);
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
      tableName: this.tableName,
      columns: this.columns,
      unique: this.uniqueFlag,
      ifNotExists: this.flag,
      ...(this.condition && { where: this.condition }),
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
        ? ` WHERE ${indexConditionSQL(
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
      tableName: this.tableName,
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
