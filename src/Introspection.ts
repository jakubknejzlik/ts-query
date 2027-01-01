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
    return { type: OperationType.SHOW_TABLES, schema: this.schema! };
  }
  toSQL(flavor: ISQLFlavor = new MySQLFlavor()): string {
    validateSchemaNode(this.toJSON());
    const { dialect } = requireCapability(flavor, "show_tables");
    if (dialect === "mysql" || dialect === "mariadb")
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
        `SELECT ${flavor.escapeValue(
          schema
        )} AS table_schema, name AS table_name, ` +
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
/**
 * PostgreSQL only says USER-DEFINED for an enum. This prints it as DuckDB does.
 * An enum without values, and any other type, keeps its data_type.
 */
const POSTGRES_DATA_TYPE =
  "COALESCE((SELECT 'enum(' || string_agg('''' || replace(e.enumlabel, '''', '''''') || '''', ', ' ORDER BY e.enumsortorder) || ')' " +
  "FROM pg_catalog.pg_enum e JOIN pg_catalog.pg_type t ON t.oid = e.enumtypid JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace " +
  "WHERE columns.data_type = 'USER-DEFINED' AND n.nspname = columns.udt_schema AND t.typname = columns.udt_name), data_type) AS data_type";

/**
 * MariaDB has no JSON type. It stores LONGTEXT with an automatic check named after
 * the column, which a check declared with ts-query never is: that one belongs to
 * the table. This is the condition that finds such checks.
 */
const mariadbJsonCheck = (schema: string, table: string): string =>
  `constraint_schema = ${schema} AND table_name = ${table} AND level = 'Column' AND check_clause = CONCAT('json_valid(\`', REPLACE(constraint_name, '\`', '\`\`'), '\`)')`;
const mariadbIsJson = (schema: string, table: string): string =>
  `column_type = 'longtext' AND column_name IN (SELECT constraint_name FROM information_schema.check_constraints WHERE ${mariadbJsonCheck(
    schema,
    table
  )})`;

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
    if (dialect === "mariadb") {
      // Called once per use, so that every placeholder gets its own binding.
      const own = () =>
        schema === undefined ? "DATABASE()" : flavor.escapeValue(schema);
      const table = () => flavor.escapeValue(name);
      return (
        `SELECT column_name AS column_name, CASE WHEN ${mariadbIsJson(
          own(),
          table()
        )} THEN 'json' ELSE column_type END AS data_type, is_nullable AS is_nullable, ` +
        // MariaDB prints a missing default as NULL, and the text NULL with quotes.
        "NULLIF(column_default, 'NULL') AS column_default, ordinal_position AS ordinal_position, CASE WHEN extra LIKE '%auto_increment%' THEN 'YES' ELSE 'NO' END AS is_auto_increment " +
        `FROM information_schema.columns WHERE table_schema = ${own()} AND table_name = ${table()} ORDER BY ordinal_position`
      );
    }
    if (dialect === "mysql")
      return (
        // column_type keeps what data_type drops: length, unsigned, enum values.
        "SELECT column_name AS column_name, column_type AS data_type, is_nullable AS is_nullable, column_default AS column_default, ordinal_position AS ordinal_position, CASE WHEN extra LIKE '%auto_increment%' THEN 'YES' ELSE 'NO' END AS is_auto_increment FROM information_schema.columns WHERE table_schema = " +
        (schema === undefined ? "DATABASE()" : flavor.escapeValue(schema)) +
        ` AND table_name = ${flavor.escapeValue(
          name
        )} ORDER BY ordinal_position`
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
      `SELECT column_name, ${
        dialect === "postgres" ? POSTGRES_DATA_TYPE : "data_type"
      }, ` +
      "is_nullable, column_default, ordinal_position, CASE WHEN is_identity = 'YES' OR column_default LIKE 'nextval(%' THEN 'YES' ELSE 'NO' END AS is_auto_increment FROM information_schema.columns WHERE table_catalog = current_database() AND table_schema = " +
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
          ` AND table_name = ${flavor.escapeValue(
            name
          )} ORDER BY ordinal_position`
        );
      case "postgres":
        // information_schema.table_constraints hides keys from read-only roles.
        return (
          "SELECT a.attname AS column_name, CAST(k.ord AS integer) AS ordinal_position FROM pg_catalog.pg_constraint c JOIN pg_catalog.pg_class t ON t.oid = c.conrelid JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace CROSS JOIN LATERAL unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord) JOIN pg_catalog.pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum WHERE c.contype = 'p' AND n.nspname = " +
          schemaOr("current_schema()") +
          ` AND t.relname = ${flavor.escapeValue(name)} ORDER BY k.ord`
        );
      case "mysql":
      case "mariadb":
        // Without aliases MySQL 8 returns upper-case result column names.
        return (
          "SELECT column_name AS column_name, ordinal_position AS ordinal_position FROM information_schema.key_column_usage WHERE constraint_name = 'PRIMARY' AND table_schema = " +
          schemaOr("DATABASE()") +
          ` AND table_name = ${flavor.escapeValue(
            name
          )} ORDER BY ordinal_position`
        );
      case "sqlite":
        return (
          `SELECT name AS column_name, pk AS ordinal_position FROM pragma_table_info(${flavor.escapeValue(
            name
          )}` +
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
      case "mariadb": {
        // MySQL has no definition text, so it is assembled from one row per
        // column. The hint prevents GROUP_CONCAT from cutting it at 1024 bytes;
        // MariaDB allows 1 MB by default. It has no indexes on expressions, and
        // calls an invisible index ignored.
        const mariadb = dialect === "mariadb";
        const part =
          "CONCAT('`', REPLACE(column_name, '`', '``'), '`', CASE WHEN sub_part IS NULL OR index_type = 'SPATIAL' THEN '' ELSE CONCAT('(', sub_part, ')') END)";
        return (
          `SELECT ${
            mariadb ? "" : "/*+ SET_VAR(group_concat_max_len = 65535) */ "
          }index_name AS index_name, non_unique = 0 AS is_unique, index_name = 'PRIMARY' AS is_primary, ` +
          "CONCAT('CREATE ', CASE WHEN index_type IN ('FULLTEXT', 'SPATIAL') THEN CONCAT(index_type, ' ') WHEN non_unique = 0 THEN 'UNIQUE ' ELSE '' END, " +
          "'INDEX `', REPLACE(index_name, '`', '``'), '` ON `', REPLACE(table_schema, '`', '``'), '`.`', REPLACE(table_name, '`', '``'), '` (', " +
          `GROUP_CONCAT(${
            mariadb
              ? part
              : `CASE WHEN column_name IS NULL THEN CONCAT('(', expression, ')') ELSE ${part} END`
          }, ` +
          "CASE WHEN collation = 'D' THEN ' DESC' ELSE '' END ORDER BY seq_in_index SEPARATOR ', '), ')', " +
          (mariadb
            ? "CASE WHEN ignored = 'YES' THEN ' IGNORED' ELSE '' END"
            : "CASE WHEN is_visible = 'NO' THEN ' INVISIBLE' ELSE '' END") +
          ") AS definition, NULL AS predicate " +
          `FROM information_schema.statistics WHERE table_schema = ${
            schema === undefined ? "DATABASE()" : flavor.escapeValue(schema)
          } AND table_name = ${flavor.escapeValue(name)} ` +
          `GROUP BY table_schema, table_name, index_name, non_unique, index_type, ${
            mariadb ? "ignored" : "is_visible"
          } ORDER BY index_name`
        );
      }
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
      case "mariadb":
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
/**
 * SQLite keeps a column's collation only in the CREATE TABLE text, so this reads
 * it there: one row per top-level item of the definition, with its words separated
 * by single or repeated spaces. Comments and nested parentheses are left out, and
 * quoted text becomes one "word", so none of them can be mistaken for a COLLATE.
 *
 * With `expressions` it also keeps the text of the parentheses after AS, which only a
 * generated column has at this level. `state` is 1 inside them and 2 after them.
 */
function sqliteDefinitions(
  master: string,
  name: string,
  {
    space = "'_'",
    expressions = false,
  }: {
    /** Replaces whitespace inside quoted text. */
    space?: string;
    expressions?: boolean;
  } = {}
): string {
  const c = "SUBSTR(rest, 1, 1)";
  const pair = "SUBSTR(rest, 1, 2)";
  const comment = `${pair} IN ('--', '/*')`;
  const extra = (sql: string) => (expressions ? sql : "");
  // `quote` is the character that ends the current quoted text or comment.
  return (
    `WITH RECURSIVE scan(rest, quote, depth, position, item${extra(
      ", state, expression"
    )}) AS (` +
    `SELECT sql, '', 0, 0, ''${extra(
      ", 0, ''"
    )} FROM ${master} WHERE type = 'table' AND name = ${name} COLLATE NOCASE AND sql NOT LIKE 'CREATE VIRTUAL%' ` +
    "UNION ALL SELECT " +
    `SUBSTR(rest, CASE WHEN (quote = '' AND ${comment}) OR (quote = '*' AND ${pair} = '*/') THEN 3 ELSE 2 END), ` +
    `CASE WHEN quote = '' THEN CASE WHEN ${pair} = '--' THEN CHAR(10) WHEN ${pair} = '/*' THEN '*' WHEN ${c} IN ('''', '"', '\`') THEN ${c} WHEN ${c} = '[' THEN ']' ELSE '' END ` +
    `WHEN quote = '*' THEN CASE WHEN ${pair} = '*/' THEN '' ELSE quote END WHEN ${c} = quote THEN '' ELSE quote END, ` +
    `CASE WHEN quote <> '' THEN depth WHEN ${c} = '(' THEN depth + 1 WHEN ${c} = ')' THEN depth - 1 ELSE depth END, ` +
    `position + (quote = '' AND depth = 1 AND ${c} = ','), ` +
    `CASE WHEN quote = '' AND (depth = 0 OR (depth = 1 AND ${c} = ',')) THEN '' ` +
    "WHEN depth > 1 OR quote IN ('*', CHAR(10)) THEN item " +
    `WHEN quote = '' AND ${comment} THEN item || ' ' ` +
    `WHEN quote = '' AND ${c} IN ('''', '"', '\`', '[') THEN item || ' "' ` +
    `WHEN quote = ${c} THEN item || '" ' ` +
    `WHEN quote <> '' THEN item || CASE WHEN ${c} <= ' ' THEN ${space} ELSE ${c} END ` +
    `WHEN ${c} <= ' ' OR ${c} = '(' THEN item || ' ' ELSE item || ${c} END ` +
    extra(
      `, CASE WHEN quote <> '' THEN state WHEN depth = 1 AND ${c} = ',' THEN 0 ` +
        `WHEN depth = 1 AND ${c} = '(' AND state = 0 AND UPPER(RTRIM(item)) LIKE '% AS' THEN 1 ` +
        `WHEN depth = 2 AND ${c} = ')' AND state = 1 THEN 2 ELSE state END, ` +
        `CASE WHEN quote = '' AND depth = 1 AND ${c} = ',' THEN '' ` +
        `WHEN state <> 1 OR (quote = '' AND depth = 2 AND ${c} = ')') THEN expression ` +
        `ELSE expression || SUBSTR(rest, 1, CASE WHEN (quote = '' AND ${comment}) OR (quote = '*' AND ${pair} = '*/') THEN 2 ELSE 1 END) END `
    ) +
    `FROM scan WHERE rest <> '' AND NOT (quote = '' AND depth = 1 AND ${c} = ')')), ` +
    `definitions(position, item${extra(
      ", state, expression"
    )}) AS (SELECT position, ' ' || item || ' '${extra(
      ", state, expression"
    )} FROM scan WHERE quote = '' AND depth = 1 AND ${c} IN (',', ')')), ` +
    // The text after COLLATE; NULL when the item has none.
    "collations(position, rest) AS (SELECT position, LTRIM(SUBSTR(item, NULLIF(INSTR(UPPER(item), ' COLLATE '), 0) + 9)) FROM definitions) "
  );
}
/** One row per text column, with the collation it compares by. */
export class ShowCollations extends TableIntrospection {
  clone(): ShowCollations {
    return new ShowCollations(this.getTableName());
  }
  getOperationType(): MetadataOperationType {
    return MetadataOperationType.SHOW_COLLATIONS;
  }
  toJSON() {
    return {
      type: OperationType.SHOW_COLLATIONS,
      tableName: this.getTableName(),
    };
  }
  toSQL(flavor: ISQLFlavor = new MySQLFlavor()): string {
    validateSchemaNode(this.toJSON());
    const { dialect } = requireCapability(flavor, "show_collations");
    const parts = this.getTableName().split(".");
    const name = parts.pop()!;
    const schema = parts.pop();
    switch (dialect) {
      case "postgres":
        // The locale column was renamed in PostgreSQL 15 and 17, and before 16 it
        // keeps the older colStrength spelling. citext reports the
        // default collation, but the type itself ignores case.
        return (
          "SELECT a.attname AS column_name, l.collname AS collation_name, " +
          "(y.typname = 'citext' OR (NOT l.collisdeterministic AND COALESCE(to_jsonb(l)->>'colllocale', to_jsonb(l)->>'colliculocale', to_jsonb(l)->>'collcollate') ~* 'ks-level[12]|colStrength=(primary|secondary)')) AS is_case_insensitive " +
          "FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class t ON t.oid = a.attrelid JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace JOIN pg_catalog.pg_type y ON y.oid = a.atttypid JOIN pg_catalog.pg_collation l ON l.oid = a.attcollation " +
          "WHERE a.attnum > 0 AND NOT a.attisdropped AND t.relkind IN ('r', 'p', 'v', 'm', 'f') AND n.nspname = " +
          (schema === undefined
            ? "current_schema()"
            : flavor.escapeValue(schema)) +
          ` AND t.relname = ${flavor.escapeValue(name)} ORDER BY a.attnum`
        );
      case "mysql":
      case "mariadb": {
        const own = () =>
          schema === undefined ? "DATABASE()" : flavor.escapeValue(schema);
        const table = () => flavor.escapeValue(name);
        // Without aliases MySQL 8 returns upper-case result column names.
        return (
          "SELECT column_name AS column_name, collation_name AS collation_name, RIGHT(collation_name, 3) = '_ci' AS is_case_insensitive FROM information_schema.columns WHERE collation_name IS NOT NULL AND table_schema = " +
          `${own()} AND table_name = ${table()}` +
          (dialect === "mariadb"
            ? ` AND NOT (${mariadbIsJson(own(), table())})`
            : "") +
          " ORDER BY ordinal_position"
        );
      }
      case "sqlite": {
        // Definitions and table_xinfo list columns in the same order. Views and
        // virtual tables have no definitions, so their collation stays NULL.
        const table = flavor.escapeValue(name);
        return (
          sqliteDefinitions(
            flavor.escapeColumn(`${schema ?? "main"}.sqlite_master`),
            table
          ) +
          "SELECT column_name, collation_name, collation_name = 'NOCASE' AS is_case_insensitive FROM (" +
          "SELECT x.cid AS cid, x.name AS column_name, UPPER(x.type) AS type, c.rest IS NOT NULL AS declared, " +
          `CASE WHEN c.position IS NOT NULL THEN COALESCE(UPPER(TRIM(SUBSTR(c.rest, 1, INSTR(c.rest, ' ') - 1), '"')), 'BINARY') END AS collation_name ` +
          `FROM pragma_table_xinfo(${table}, ${flavor.escapeValue(
            schema ?? "main"
          )}) x LEFT JOIN collations c ON c.position = x.cid) ` +
          "WHERE declared OR type LIKE '%CHAR%' OR type LIKE '%CLOB%' OR type LIKE '%TEXT%' ORDER BY cid"
        );
      }
      default:
        throw new UnsupportedOperationError("show_collations");
    }
  }
  static fromJSON(node: any): ShowCollations {
    validateSchemaNode(node);
    if (node.type !== OperationType.SHOW_COLLATIONS)
      invalidDdl("Expected ShowCollations");
    return new ShowCollations(node.tableName);
  }
}
/** One row per check, with its condition as the database stores it. */
export class ShowChecks extends TableIntrospection {
  clone(): ShowChecks {
    return new ShowChecks(this.getTableName());
  }
  getOperationType(): MetadataOperationType {
    return MetadataOperationType.SHOW_CHECKS;
  }
  toJSON() {
    return { type: OperationType.SHOW_CHECKS, tableName: this.getTableName() };
  }
  toSQL(flavor: ISQLFlavor = new MySQLFlavor()): string {
    validateSchemaNode(this.toJSON());
    const { dialect } = requireCapability(flavor, "show_checks");
    const parts = this.getTableName().split(".");
    const name = parts.pop()!;
    const schema = parts.pop();
    const schemaOr = (current: string) =>
      schema === undefined ? current : flavor.escapeValue(schema);
    switch (dialect) {
      case "duckdb":
        return (
          "SELECT constraint_name, expression FROM duckdb_constraints() WHERE constraint_type = 'CHECK' AND database_name = current_database() AND schema_name = " +
          schemaOr("current_schema()") +
          ` AND table_name = ${flavor.escapeValue(
            name
          )} ORDER BY constraint_name, constraint_index`
        );
      case "postgres":
        return (
          "SELECT c.conname AS constraint_name, pg_catalog.pg_get_expr(c.conbin, c.conrelid) AS expression FROM pg_catalog.pg_constraint c JOIN pg_catalog.pg_class t ON t.oid = c.conrelid JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace WHERE c.contype = 'c' AND n.nspname = " +
          schemaOr("current_schema()") +
          ` AND t.relname = ${flavor.escapeValue(name)} ORDER BY c.conname`
        );
      case "mariadb": {
        const own = () => schemaOr("DATABASE()");
        const table = () => flavor.escapeValue(name);
        // The name of a check is unique only in its table. A JSON column has an
        // automatic check, which nobody has declared.
        return (
          "SELECT constraint_name AS constraint_name, check_clause AS expression FROM information_schema.check_constraints " +
          `WHERE constraint_schema = ${own()} AND table_name = ${table()} ` +
          `AND NOT (${mariadbJsonCheck(
            own(),
            table()
          )}) ORDER BY constraint_name`
        );
      }
      case "mysql": {
        // MySQL escapes the stored text once more: 'a' is \'a\'. CHAR() keeps this
        // independent of sql_mode, which decides what a backslash means.
        const char = (code: number) => `CHAR(${code} USING utf8mb4)`;
        const [mark, quote, backslash] = [1, 39, 92].map(char);
        return (
          // Without aliases MySQL 8 returns upper-case result column names.
          "SELECT t.constraint_name AS constraint_name, " +
          `REPLACE(REPLACE(REPLACE(c.check_clause, CONCAT(${backslash}, ${backslash}), ${mark}), CONCAT(${backslash}, ${quote}), ${quote}), ${mark}, ${backslash}) AS expression ` +
          "FROM information_schema.table_constraints t JOIN information_schema.check_constraints c ON c.constraint_schema = t.constraint_schema AND c.constraint_name = t.constraint_name WHERE t.constraint_type = 'CHECK' AND t.table_schema = " +
          schemaOr("DATABASE()") +
          ` AND t.table_name = ${flavor.escapeValue(
            name
          )} ORDER BY t.constraint_name`
        );
      }
      case "sqlite": {
        // SQLite keeps checks only in the CREATE TABLE text. The scan stops at the
        // parenthesis that opens a top-level CHECK and at the one that closes it,
        // so the text between two neighbouring stops is the condition.
        const c = "SUBSTR(rest, 1, 1)";
        const lastWord = (text: string) =>
          `RTRIM(${text}, REPLACE(${text}, ' ', ''))`;
        return (
          sqliteDefinitions(
            flavor.escapeColumn(`${schema ?? "main"}.sqlite_master`),
            flavor.escapeValue(name),
            { space: "CHAR(1)" }
          ) +
          ", stops(start, rest, head, size) AS (" +
          `SELECT depth = 1, rest, RTRIM(' ' || item), LENGTH(rest) - LEAD(LENGTH(rest)) OVER (ORDER BY LENGTH(rest) DESC) - 1 FROM scan WHERE quote = '' AND ((depth = 1 AND ${c} = '(') OR (depth = 2 AND ${c} = ')'))), ` +
          "checks(position, expression, head) AS (" +
          "SELECT LENGTH(rest), TRIM(SUBSTR(rest, 2, size)), RTRIM(SUBSTR(head, 1, LENGTH(head) - 5)) FROM stops WHERE start AND UPPER(head) LIKE '% CHECK'), " +
          // The word before CHECK is its name only when CONSTRAINT precedes it.
          `named(position, expression, head, before) AS (SELECT position, expression, head, ${lastWord(
            "head"
          )} FROM checks) ` +
          "SELECT CASE WHEN UPPER(RTRIM(before)) LIKE '% CONSTRAINT' THEN REPLACE(TRIM(SUBSTR(head, LENGTH(before) + 1), '\"'), CHAR(1), ' ') END AS constraint_name, expression FROM named ORDER BY position DESC"
        );
      }
      default:
        throw new UnsupportedOperationError("show_checks");
    }
  }
  static fromJSON(node: any): ShowChecks {
    validateSchemaNode(node);
    if (node.type !== OperationType.SHOW_CHECKS)
      invalidDdl("Expected ShowChecks");
    return new ShowChecks(node.tableName);
  }
}
/** One row per generated column, with the expression text that the database keeps. */
export class ShowGeneratedColumns extends TableIntrospection {
  clone(): ShowGeneratedColumns {
    return new ShowGeneratedColumns(this.getTableName());
  }
  getOperationType(): MetadataOperationType {
    return MetadataOperationType.SHOW_GENERATED_COLUMNS;
  }
  toJSON() {
    return {
      type: OperationType.SHOW_GENERATED_COLUMNS,
      tableName: this.getTableName(),
    };
  }
  toSQL(flavor: ISQLFlavor = new MySQLFlavor()): string {
    validateSchemaNode(this.toJSON());
    const { dialect } = requireCapability(flavor, "show_generated_columns");
    const parts = this.getTableName().split(".");
    const name = parts.pop()!;
    const schema = parts.pop();
    const schemaOr = (current: string) =>
      schema === undefined ? current : flavor.escapeValue(schema);
    switch (dialect) {
      case "duckdb":
        return (
          "SELECT column_name, 'virtual' AS storage, generation_expression AS expression FROM information_schema.columns WHERE is_generated = 'ALWAYS' AND table_catalog = current_database() AND table_schema = " +
          schemaOr("current_schema()") +
          ` AND table_name = ${flavor.escapeValue(
            name
          )} ORDER BY ordinal_position`
        );
      case "postgres":
        return (
          "SELECT a.attname AS column_name, CASE a.attgenerated WHEN 's' THEN 'stored' ELSE 'virtual' END AS storage, pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS expression " +
          "FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class t ON t.oid = a.attrelid JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum " +
          "WHERE a.attgenerated <> '' AND NOT a.attisdropped AND n.nspname = " +
          schemaOr("current_schema()") +
          ` AND t.relname = ${flavor.escapeValue(name)} ORDER BY a.attnum`
        );
      case "mariadb":
        return (
          "SELECT column_name AS column_name, CASE WHEN extra LIKE '%STORED GENERATED%' THEN 'stored' ELSE 'virtual' END AS storage, generation_expression AS expression FROM information_schema.columns WHERE generation_expression <> '' AND table_schema = " +
          schemaOr("DATABASE()") +
          ` AND table_name = ${flavor.escapeValue(
            name
          )} ORDER BY ordinal_position`
        );
      case "mysql":
        // MySQL reports every UTF-8 byte of the expression as one character, so the
        // characters are turned back into bytes: 00E9 in UTF-16 is the byte E9. Its
        // latin1 cannot do that. Text that is not such bytes stays as it is.
        // It also returns the expression with its quotes and backslashes escaped.
        // Codes, because the meaning of a backslash in a literal depends on sql_mode.
        return (
          "SELECT column_name AS column_name, CASE WHEN extra LIKE '%STORED GENERATED%' THEN 'stored' ELSE 'virtual' END AS storage, " +
          "REPLACE(REPLACE(REPLACE(COALESCE(CASE WHEN HEX(CONVERT(generation_expression USING utf16)) REGEXP '^(00..)*$' THEN CONVERT(UNHEX(REGEXP_REPLACE(HEX(CONVERT(generation_expression USING utf16)), '00(..)', '$1')) USING utf8mb4) END, generation_expression), CONCAT(CHAR(92 USING utf8mb4), CHAR(92 USING utf8mb4)), CHAR(1 USING utf8mb4)), CONCAT(CHAR(92 USING utf8mb4), CHAR(39 USING utf8mb4)), CHAR(39 USING utf8mb4)), CHAR(1 USING utf8mb4), CHAR(92 USING utf8mb4)) AS expression " +
          "FROM information_schema.columns WHERE generation_expression <> '' AND table_schema = " +
          schemaOr("DATABASE()") +
          ` AND table_name = ${flavor.escapeValue(
            name
          )} ORDER BY ordinal_position`
        );
      case "sqlite": {
        // Definitions and table_xinfo list columns in the same order.
        const table = flavor.escapeValue(name);
        return (
          sqliteDefinitions(
            flavor.escapeColumn(`${schema ?? "main"}.sqlite_master`),
            table,
            { expressions: true }
          ) +
          "SELECT x.name AS column_name, CASE x.hidden WHEN 3 THEN 'stored' ELSE 'virtual' END AS storage, " +
          "CASE WHEN d.state = 2 THEN TRIM(d.expression, ' ' || CHAR(9) || CHAR(10) || CHAR(13)) END AS expression " +
          `FROM pragma_table_xinfo(${table}, ${flavor.escapeValue(
            schema ?? "main"
          )}) x LEFT JOIN definitions d ON d.position = x.cid WHERE x.hidden IN (2, 3) ORDER BY x.cid`
        );
      }
      default:
        throw new UnsupportedOperationError("show_generated_columns");
    }
  }
  static fromJSON(node: any): ShowGeneratedColumns {
    validateSchemaNode(node);
    if (node.type !== OperationType.SHOW_GENERATED_COLUMNS)
      invalidDdl("Expected ShowGeneratedColumns");
    return new ShowGeneratedColumns(node.tableName);
  }
}
/** One row with the table's own options; no row when the table does not exist. */
export class ShowTableOptions extends TableIntrospection {
  clone(): ShowTableOptions {
    return new ShowTableOptions(this.getTableName());
  }
  getOperationType(): MetadataOperationType {
    return MetadataOperationType.SHOW_TABLE_OPTIONS;
  }
  toJSON() {
    return {
      type: OperationType.SHOW_TABLE_OPTIONS,
      tableName: this.getTableName(),
    };
  }
  toSQL(flavor: ISQLFlavor = new MySQLFlavor()): string {
    validateSchemaNode(this.toJSON());
    requireCapability(flavor, "show_table_options");
    const parts = this.getTableName().split(".");
    const name = flavor.escapeValue(parts.pop()!);
    const schema = parts.pop() ?? "main";
    return (
      // Given a table instead of an index, index_info answers only for WITHOUT
      // ROWID. Unlike table_list, it does not need SQLite 3.37.
      `SELECT m.name AS table_name, EXISTS (SELECT 1 FROM pragma_index_info(m.name, ${flavor.escapeValue(
        schema
      )})) AS without_rowid ` +
      `FROM ${flavor.escapeColumn(
        `${schema}.sqlite_master`
      )} m WHERE m.type = 'table' AND m.name = ${name} COLLATE NOCASE`
    );
  }
  static fromJSON(node: any): ShowTableOptions {
    validateSchemaNode(node);
    if (node.type !== OperationType.SHOW_TABLE_OPTIONS)
      invalidDdl("Expected ShowTableOptions");
    return new ShowTableOptions(node.tableName);
  }
}
