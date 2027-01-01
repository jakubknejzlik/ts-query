export { CreateTableAsSelect } from "./CreateTableAsSelect";
export { CreateViewAsSelect } from "./CreateViewAsSelect";
export { DeleteMutation, InsertMutation, UpdateMutation } from "./Mutation";

export { AWSTimestreamFlavor } from "./flavors/aws-timestream";
export { DefaultFlavor } from "./flavors/default";
export { MariaDBFlavor } from "./flavors/mariadb";
export { MySQLFlavor } from "./flavors/mysql";
export { PostgresFlavor } from "./flavors/postgres";
export { SQLiteFlavor } from "./flavors/sqlite";

// Condition exports
export {
  Cond,
  Condition,
  BinaryCondition,
  LogicalCondition,
  BetweenCondition,
  InCondition,
  NotInCondition,
  ExistsCondition,
  NotExistsCondition,
  NullCondition,
  LikeCondition,
  ColumnComparisonCondition,
  NotCondition,
} from "./Condition";
export type { Operator } from "./Condition";

export { Fn, Function } from "./Function";

// Query exports
export { Q, Query, SelectQuery, Table, Join, UnionType } from "./Query";
export type { JoinType, SelectField, OrderClause, TableSource } from "./Query";

// Interface exports
export {
  MetadataOperationType,
  type ICompilable,
  type IMetadata,
  type IQueryTarget,
  type ISequelizable,
  type ISerializable,
} from "./interfaces";

export { type ISQLFlavor } from "./Flavor";

export type { ExpressionRawValue, ExpressionValue } from "./Expression";

// Target exports
export { SQLTarget } from "./targets";

export { toSQLWithBindings } from "./bindings";
export type { SQLWithBindings } from "./bindings";
export type { ISequelizableOptions, ISerializableOptions } from "./interfaces";

export { DeserializeError } from "./deserialize";
export type { DeserializeOptions, DeserializeErrorCode } from "./deserialize";
export { walk, summarize } from "./visitor";
export type {
  GuardQuery,
  MutationKind,
  QueryVisitor,
  QueryColumn,
  QuerySummary,
} from "./visitor";

export { DuckDBFlavor } from "./flavors/duckdb";
export {
  CreateTable,
  DropTable,
  TruncateTable,
  AlterTable,
  CreateIndex,
  DropIndex,
} from "./DDL";
export type {
  AddColumnOptions,
  CreateColumnOptions,
  AlterTableAction,
  CreateIndexOptions,
  DropIndexOptions,
} from "./DDL";
export {
  ShowSchemas,
  ShowTables,
  DescribeTable,
  ShowColumns,
  ShowPrimaryKey,
  ShowIndexes,
  ShowForeignKeys,
  ShowCollations,
  ShowChecks,
  ShowGeneratedColumns,
  ShowTableOptions,
} from "./Introspection";
export { T, L } from "./ddl-types";
export type {
  ColumnType,
  ColumnTypeName,
  ColumnOptions,
  AlterColumnOptions,
  ColumnCollation,
  ColumnDefinition,
  DdlLiteral,
  IndexColumn,
  IndexDirection,
  TableConstraints,
  ReferentialAction,
  ForeignKeyReference,
  ForeignKeyDefinition,
  ColumnReference,
  CheckConstraint,
  GeneratedColumn,
} from "./ddl-types";
export type { GeneratedColumnStorage } from "./generated-column";
export { flavorCapabilities, UnsupportedOperationError } from "./capabilities";
export type {
  FlavorCapabilities,
  GeneratedColumnCapabilities,
  DdlOperation,
  IntrospectionOperation,
  ColumnOptionName,
  TableConstraintName,
} from "./capabilities";
export { schemaNodeKinds } from "./schema-validation";
export type { SchemaNodeKind } from "./schema-validation";
export { OperationType } from "./interfaces";
