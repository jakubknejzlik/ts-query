// Load the dependency-free base before bindings enters the existing Query cycle.
import { SchemaNode } from "./SchemaNode";
import { toSQLWithBindings, SQLWithBindings } from "./bindings";
import { ISQLFlavor } from "./Flavor";
import { MySQLFlavor } from "./flavors/mysql";
import { UnsupportedOperationError, requireCapability } from "./capabilities";
import { ddlIdentifier, ddlObject, invalidDdl } from "./ddl-types";
import { MetadataOperationType, OperationType } from "./interfaces";
import { validateSchemaNode } from "./schema-validation";

abstract class IntrospectionNode extends SchemaNode {
  toSQLWithBindings(flavor?: ISQLFlavor): SQLWithBindings {
    return toSQLWithBindings(this, flavor);
  }
}
export class ShowSchemas extends IntrospectionNode {
  clone(): ShowSchemas {
    return new ShowSchemas();
  }
  getTableNames(): string[] {
    return [];
  }
  getOperationType(): MetadataOperationType {
    return MetadataOperationType.SHOW_SCHEMAS;
  }
  toJSON() {
    return { type: OperationType.SHOW_SCHEMAS };
  }
  toSQL(flavor: ISQLFlavor = new MySQLFlavor()): string {
    requireCapability(flavor, "show_schemas");
    return "SELECT schema_name FROM information_schema.schemata WHERE catalog_name = current_database() ORDER BY schema_name";
  }
  static fromJSON(node: any): ShowSchemas {
    validateSchemaNode(node);
    if (node.type !== OperationType.SHOW_SCHEMAS)
      invalidDdl("Expected ShowSchemas");
    return new ShowSchemas();
  }
}
export class ShowTables extends IntrospectionNode {
  private readonly schema?: string;
  constructor(options: { schema?: string } = {}) {
    super();
    ddlObject(options, ["schema"]);
    if (options.schema !== undefined) ddlIdentifier(options.schema);
    this.schema = options.schema;
  }
  clone(): ShowTables {
    return new ShowTables({ schema: this.schema });
  }
  getSchema(): string | undefined {
    return this.schema;
  }
  getTableNames(): string[] {
    return [];
  }
  getOperationType(): MetadataOperationType {
    return MetadataOperationType.SHOW_TABLES;
  }
  toJSON() {
    return { type: OperationType.SHOW_TABLES, schema: this.schema };
  }
  toSQL(flavor: ISQLFlavor = new MySQLFlavor()): string {
    validateSchemaNode(this.toJSON());
    const { dialect } = requireCapability(flavor, "show_tables");
    if (dialect === "mysql")
      return (
        // MySQL 8 returns upper-case names unless every column has an alias.
        "SELECT table_schema AS table_schema, table_name AS table_name, table_type AS table_type FROM information_schema.tables WHERE table_schema = " +
        (this.schema === undefined
          ? "DATABASE()"
          : flavor.escapeValue(this.schema)) +
        " ORDER BY table_name"
      );
    if (dialect === "sqlite") {
      const schema = this.schema ?? "main";
      return (
        `SELECT ${flavor.escapeValue(schema)} AS table_schema, name AS table_name, ` +
        "CASE type WHEN 'view' THEN 'VIEW' ELSE 'BASE TABLE' END AS table_type " +
        `FROM ${flavor.escapeColumn(`${schema}.sqlite_master`)} ` +
        "WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite!_%' ESCAPE '!' ORDER BY name"
      );
    }
    return (
      "SELECT table_schema, table_name, table_type FROM information_schema.tables WHERE table_catalog = current_database() AND table_schema = " +
      (this.schema === undefined
        ? "current_schema()"
        : flavor.escapeValue(this.schema)) +
      " ORDER BY table_name"
    );
  }
  static fromJSON(node: any): ShowTables {
    validateSchemaNode(node);
    if (node.type !== OperationType.SHOW_TABLES)
      invalidDdl("Expected ShowTables");
    return new ShowTables({ schema: node.schema });
  }
}
abstract class TableIntrospection extends IntrospectionNode {
  constructor(private readonly tableName: string) {
    super();
    ddlIdentifier(tableName, true);
  }
  getTableName(): string {
    return this.tableName;
  }
  getTableNames(): string[] {
    return [this.tableName];
  }
  toSQL(flavor: ISQLFlavor = new MySQLFlavor()): string {
    validateSchemaNode(this.toJSON());
    const { dialect } = requireCapability(flavor, this.toJSON().type);
    const parts = this.tableName.split(".");
    const name = parts.pop()!;
    const schema = parts.pop();
    if (dialect === "mysql")
      return (
        // column_type keeps what data_type drops: length, unsigned, enum values.
        "SELECT column_name AS column_name, column_type AS data_type, is_nullable AS is_nullable, column_default AS column_default, ordinal_position AS ordinal_position, CASE WHEN extra LIKE '%auto_increment%' THEN 'YES' ELSE 'NO' END AS is_auto_increment FROM information_schema.columns WHERE table_schema = " +
        (schema === undefined ? "DATABASE()" : flavor.escapeValue(schema)) +
        ` AND table_name = ${flavor.escapeValue(name)} ORDER BY ordinal_position`
      );
    if (dialect === "sqlite") {
      // Called once per use, so that every placeholder gets its own binding.
      const source = () =>
        `${flavor.escapeValue(name)}, ${flavor.escapeValue(schema ?? "main")}`;
      return (
        // Only a single INTEGER primary key refuses NULL without NOT NULL.
        // table_xinfo also lists generated columns; hidden = 1 marks the
        // internal columns of virtual tables.
        "SELECT name AS column_name, type AS data_type, " +
        "CASE WHEN `notnull` OR (pk AND MAX(pk) OVER () = 1 AND UPPER(type) = 'INTEGER') THEN 'NO' ELSE 'YES' END AS is_nullable, " +
        "dflt_value AS column_default, cid + 1 AS ordinal_position, " +
        // SQLite assigns the ID only when the key is the rowid itself; every
        // other primary key has its own index.
        `CASE WHEN pk AND NOT EXISTS (SELECT 1 FROM pragma_index_list(${source()}) WHERE origin = 'pk') THEN 'YES' ELSE 'NO' END AS is_auto_increment ` +
        `FROM pragma_table_xinfo(${source()}) ` +
        "WHERE hidden <> 1 ORDER BY cid"
      );
    }
    return (
      // The nextval default covers PostgreSQL serial and DuckDB sequences.
      "SELECT column_name, data_type, is_nullable, column_default, ordinal_position, CASE WHEN is_identity = 'YES' OR column_default LIKE 'nextval(%' THEN 'YES' ELSE 'NO' END AS is_auto_increment FROM information_schema.columns WHERE table_catalog = current_database() AND table_schema = " +
      (schema === undefined ? "current_schema()" : flavor.escapeValue(schema)) +
      ` AND table_name = ${flavor.escapeValue(name)} ORDER BY ordinal_position`
    );
  }
}
export class DescribeTable extends TableIntrospection {
  clone(): DescribeTable {
    return new DescribeTable(this.getTableName());
  }
  getOperationType(): MetadataOperationType {
    return MetadataOperationType.DESCRIBE_TABLE;
  }
  toJSON() {
    return {
      type: OperationType.DESCRIBE_TABLE,
      tableName: this.getTableName(),
    };
  }
  static fromJSON(node: any): DescribeTable {
    validateSchemaNode(node);
    if (node.type !== OperationType.DESCRIBE_TABLE)
      invalidDdl("Expected DescribeTable");
    return new DescribeTable(node.tableName);
  }
}
export class ShowColumns extends TableIntrospection {
  clone(): ShowColumns {
    return new ShowColumns(this.getTableName());
  }
  getOperationType(): MetadataOperationType {
    return MetadataOperationType.SHOW_COLUMNS;
  }
  toJSON() {
    return { type: OperationType.SHOW_COLUMNS, tableName: this.getTableName() };
  }
  static fromJSON(node: any): ShowColumns {
    validateSchemaNode(node);
    if (node.type !== OperationType.SHOW_COLUMNS)
      invalidDdl("Expected ShowColumns");
    return new ShowColumns(node.tableName);
  }
}
/** Lists the key columns in key order; a table without a primary key has no rows. */
export class ShowPrimaryKey extends TableIntrospection {
  clone(): ShowPrimaryKey {
    return new ShowPrimaryKey(this.getTableName());
  }
  getOperationType(): MetadataOperationType {
    return MetadataOperationType.SHOW_PRIMARY_KEY;
  }
  toJSON() {
    return {
      type: OperationType.SHOW_PRIMARY_KEY,
      tableName: this.getTableName(),
    };
  }
  toSQL(flavor: ISQLFlavor = new MySQLFlavor()): string {
    validateSchemaNode(this.toJSON());
    const { dialect } = requireCapability(flavor, "show_primary_key");
    const parts = this.getTableName().split(".");
    const name = parts.pop()!;
    const schema = parts.pop();
    const schemaOr = (current: string) =>
      schema === undefined ? current : flavor.escapeValue(schema);
    switch (dialect) {
      case "duckdb":
        return (
          "SELECT unnest(constraint_column_names) AS column_name, CAST(generate_subscripts(constraint_column_names, 1) AS INTEGER) AS ordinal_position FROM duckdb_constraints() WHERE constraint_type = 'PRIMARY KEY' AND database_name = current_database() AND schema_name = " +
          schemaOr("current_schema()") +
          ` AND table_name = ${flavor.escapeValue(name)} ORDER BY ordinal_position`
        );
      case "postgres":
        // information_schema.table_constraints hides keys from read-only roles.
        return (
          "SELECT a.attname AS column_name, CAST(k.ord AS integer) AS ordinal_position FROM pg_catalog.pg_constraint c JOIN pg_catalog.pg_class t ON t.oid = c.conrelid JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace CROSS JOIN LATERAL unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord) JOIN pg_catalog.pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum WHERE c.contype = 'p' AND n.nspname = " +
          schemaOr("current_schema()") +
          ` AND t.relname = ${flavor.escapeValue(name)} ORDER BY k.ord`
        );
      case "mysql":
        // Without aliases MySQL 8 returns upper-case result column names.
        return (
          "SELECT column_name AS column_name, ordinal_position AS ordinal_position FROM information_schema.key_column_usage WHERE constraint_name = 'PRIMARY' AND table_schema = " +
          schemaOr("DATABASE()") +
          ` AND table_name = ${flavor.escapeValue(name)} ORDER BY ordinal_position`
        );
      case "sqlite":
        return (
          `SELECT name AS column_name, pk AS ordinal_position FROM pragma_table_info(${flavor.escapeValue(name)}` +
          (schema === undefined ? "" : `, ${flavor.escapeValue(schema)}`) +
          ") WHERE pk > 0 ORDER BY pk"
        );
      default:
        throw new UnsupportedOperationError("show_primary_key");
    }
  }
  static fromJSON(node: any): ShowPrimaryKey {
    validateSchemaNode(node);
    if (node.type !== OperationType.SHOW_PRIMARY_KEY)
      invalidDdl("Expected ShowPrimaryKey");
    return new ShowPrimaryKey(node.tableName);
  }
}
/** information_schema has no index view, so each dialect reads its own catalog. */
export class ShowIndexes extends TableIntrospection {
  clone(): ShowIndexes {
    return new ShowIndexes(this.getTableName());
  }
  getOperationType(): MetadataOperationType {
    return MetadataOperationType.SHOW_INDEXES;
  }
  toJSON() {
    return { type: OperationType.SHOW_INDEXES, tableName: this.getTableName() };
  }
  toSQL(flavor: ISQLFlavor = new MySQLFlavor()): string {
    validateSchemaNode(this.toJSON());
    const { dialect } = requireCapability(flavor, "show_indexes");
    const parts = this.getTableName().split(".");
    const name = parts.pop()!;
    const schema = parts.pop();
    const schemaOrCurrent = () =>
      schema === undefined ? "current_schema()" : flavor.escapeValue(schema);
    switch (dialect) {
      case "duckdb":
        return (
          "SELECT index_name, is_unique, is_primary, sql AS definition, CAST(NULL AS VARCHAR) AS predicate FROM duckdb_indexes() WHERE database_name = current_database() AND schema_name = " +
          schemaOrCurrent() +
          ` AND table_name = ${flavor.escapeValue(name)} ORDER BY index_name`
        );
      case "postgres":
        return (
          "SELECT i.relname AS index_name, x.indisunique AS is_unique, x.indisprimary AS is_primary, pg_catalog.pg_get_indexdef(x.indexrelid) AS definition, pg_catalog.pg_get_expr(x.indpred, x.indrelid) AS predicate FROM pg_catalog.pg_index x JOIN pg_catalog.pg_class i ON i.oid = x.indexrelid JOIN pg_catalog.pg_class t ON t.oid = x.indrelid JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace WHERE n.nspname = " +
          schemaOrCurrent() +
          ` AND t.relname = ${flavor.escapeValue(name)} ORDER BY i.relname`
        );
      case "mysql":
        // MySQL has no definition text, so it is assembled from one row per
        // column. The hint prevents GROUP_CONCAT from cutting it at 1024 bytes.
        return (
          "SELECT /*+ SET_VAR(group_concat_max_len = 65535) */ index_name AS index_name, non_unique = 0 AS is_unique, index_name = 'PRIMARY' AS is_primary, " +
          "CONCAT('CREATE ', CASE WHEN index_type IN ('FULLTEXT', 'SPATIAL') THEN CONCAT(index_type, ' ') WHEN non_unique = 0 THEN 'UNIQUE ' ELSE '' END, " +
          "'INDEX `', REPLACE(index_name, '`', '``'), '` ON `', REPLACE(table_schema, '`', '``'), '`.`', REPLACE(table_name, '`', '``'), '` (', " +
          "GROUP_CONCAT(CASE WHEN column_name IS NULL THEN CONCAT('(', expression, ')') ELSE CONCAT('`', REPLACE(column_name, '`', '``'), '`', " +
          "CASE WHEN sub_part IS NULL OR index_type = 'SPATIAL' THEN '' ELSE CONCAT('(', sub_part, ')') END) END, " +
          "CASE WHEN collation = 'D' THEN ' DESC' ELSE '' END ORDER BY seq_in_index SEPARATOR ', '), ')', " +
          "CASE WHEN is_visible = 'NO' THEN ' INVISIBLE' ELSE '' END) AS definition, NULL AS predicate " +
          `FROM information_schema.statistics WHERE table_schema = ${
            schema === undefined ? "DATABASE()" : flavor.escapeValue(schema)
          } AND table_name = ${flavor.escapeValue(name)} ` +
          "GROUP BY table_schema, table_name, index_name, non_unique, index_type, is_visible ORDER BY index_name"
        );
      case "sqlite": {
        // SQLite keeps the condition only inside the CREATE INDEX text. Newlines
        // and tabs become spaces, one for one, just to find where it starts.
        const text =
          "UPPER(REPLACE(REPLACE(REPLACE(m.sql, CHAR(9), ' '), CHAR(10), ' '), CHAR(13), ' '))";
        return (
          "SELECT l.name AS index_name, l.`unique` AS is_unique, l.origin = 'pk' AS is_primary, m.sql AS definition, " +
          `CASE WHEN l.partial THEN TRIM(SUBSTR(m.sql, NULLIF(INSTR(${text}, ' WHERE '), 0) + 7)) END AS predicate ` +
          `FROM pragma_index_list(${flavor.escapeValue(
            name
          )}, ${flavor.escapeValue(schema ?? "main")}) l ` +
          `LEFT JOIN ${flavor.escapeColumn(
            `${schema ?? "main"}.sqlite_master`
          )} m ON m.type = 'index' AND m.name = l.name ORDER BY l.name`
        );
      }
      default:
        throw new UnsupportedOperationError("show_indexes");
    }
  }
  static fromJSON(node: any): ShowIndexes {
    validateSchemaNode(node);
    if (node.type !== OperationType.SHOW_INDEXES)
      invalidDdl("Expected ShowIndexes");
    return new ShowIndexes(node.tableName);
  }
}
/**
 * One row per key column, ordered by foreign key and by position in it. Rows with
 * the same constraint_index belong to one foreign key.
 */
export class ShowForeignKeys extends TableIntrospection {
  clone(): ShowForeignKeys {
    return new ShowForeignKeys(this.getTableName());
  }
  getOperationType(): MetadataOperationType {
    return MetadataOperationType.SHOW_FOREIGN_KEYS;
  }
  toJSON() {
    return {
      type: OperationType.SHOW_FOREIGN_KEYS,
      tableName: this.getTableName(),
    };
  }
  toSQL(flavor: ISQLFlavor = new MySQLFlavor()): string {
    validateSchemaNode(this.toJSON());
    const { dialect } = requireCapability(flavor, "show_foreign_keys");
    const parts = this.getTableName().split(".");
    const name = parts.pop()!;
    const schema = parts.pop();
    const schemaOr = (current: string) =>
      schema === undefined ? current : flavor.escapeValue(schema);
    const order = " ORDER BY constraint_index, ordinal_position";
    switch (dialect) {
      case "duckdb":
        // DuckDB has no other referential action and no cross-schema foreign keys.
        return (
          "SELECT CAST(dense_rank() OVER (ORDER BY constraint_index) AS INTEGER) AS constraint_index, constraint_name, CAST(generate_subscripts(constraint_column_names, 1) AS INTEGER) AS ordinal_position, unnest(constraint_column_names) AS column_name, schema_name AS referenced_table_schema, referenced_table AS referenced_table_name, unnest(referenced_column_names) AS referenced_column_name, 'NO ACTION' AS on_delete, 'NO ACTION' AS on_update FROM duckdb_constraints() WHERE constraint_type = 'FOREIGN KEY' AND database_name = current_database() AND schema_name = " +
          schemaOr("current_schema()") +
          ` AND table_name = ${flavor.escapeValue(name)}` +
          order
        );
      case "postgres": {
        const action = (column: string) =>
          `CASE ${column} WHEN 'a' THEN 'NO ACTION' WHEN 'r' THEN 'RESTRICT' WHEN 'c' THEN 'CASCADE' WHEN 'n' THEN 'SET NULL' WHEN 'd' THEN 'SET DEFAULT' END`;
        return (
          `SELECT CAST(dense_rank() OVER (ORDER BY c.conname) AS integer) AS constraint_index, c.conname AS constraint_name, CAST(k.ord AS integer) AS ordinal_position, a.attname AS column_name, rn.nspname AS referenced_table_schema, r.relname AS referenced_table_name, ra.attname AS referenced_column_name, ${action(
            "c.confdeltype"
          )} AS on_delete, ${action("c.confupdtype")} AS on_update ` +
          "FROM pg_catalog.pg_constraint c JOIN pg_catalog.pg_class t ON t.oid = c.conrelid JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace JOIN pg_catalog.pg_class r ON r.oid = c.confrelid JOIN pg_catalog.pg_namespace rn ON rn.oid = r.relnamespace " +
          "CROSS JOIN LATERAL unnest(c.conkey, c.confkey) WITH ORDINALITY AS k(attnum, refnum, ord) JOIN pg_catalog.pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum JOIN pg_catalog.pg_attribute ra ON ra.attrelid = c.confrelid AND ra.attnum = k.refnum " +
          // A reference to a partitioned table adds one internal copy per partition.
          "WHERE c.contype = 'f' AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint p WHERE p.oid = c.conparentid AND p.conrelid = c.conrelid) AND n.nspname = " +
          schemaOr("current_schema()") +
          ` AND t.relname = ${flavor.escapeValue(name)}` +
          order
        );
      }
      case "mysql":
        // Without aliases MySQL 8 returns upper-case result column names.
        return (
          "SELECT DENSE_RANK() OVER (ORDER BY k.constraint_name) AS constraint_index, k.constraint_name AS constraint_name, k.ordinal_position AS ordinal_position, k.column_name AS column_name, k.referenced_table_schema AS referenced_table_schema, k.referenced_table_name AS referenced_table_name, k.referenced_column_name AS referenced_column_name, r.delete_rule AS on_delete, r.update_rule AS on_update FROM information_schema.key_column_usage k JOIN information_schema.referential_constraints r ON r.constraint_schema = k.constraint_schema AND r.constraint_name = k.constraint_name AND r.table_name = k.table_name WHERE k.referenced_table_name IS NOT NULL AND k.table_schema = " +
          schemaOr("DATABASE()") +
          ` AND k.table_name = ${flavor.escapeValue(name)}` +
          order
        );
      case "sqlite": {
        // SQLite does not report constraint names. A foreign key declared without
        // referenced columns uses the primary key of the referenced table.
        const own = () => flavor.escapeValue(schema ?? "main");
        return (
          `SELECT f.id + 1 AS constraint_index, NULL AS constraint_name, f.seq + 1 AS ordinal_position, f.\`from\` AS column_name, ${own()} AS referenced_table_schema, f.\`table\` AS referenced_table_name, COALESCE(f.\`to\`, (SELECT p.name FROM pragma_table_info(f.\`table\`, ${own()}) p WHERE p.pk = f.seq + 1)) AS referenced_column_name, f.on_delete AS on_delete, f.on_update AS on_update ` +
          `FROM pragma_foreign_key_list(${flavor.escapeValue(
            name
          )}, ${own()}) f` +
          order
        );
      }
      default:
        throw new UnsupportedOperationError("show_foreign_keys");
    }
  }
  static fromJSON(node: any): ShowForeignKeys {
    validateSchemaNode(node);
    if (node.type !== OperationType.SHOW_FOREIGN_KEYS)
      invalidDdl("Expected ShowForeignKeys");
    return new ShowForeignKeys(node.tableName);
  }
}
