// Load the dependency-free base before bindings enters the existing Query cycle.
import { SchemaNode } from "./SchemaNode";
import { toSQLWithBindings, SQLWithBindings } from "./bindings";
import { ISQLFlavor } from "./Flavor";
import { MySQLFlavor } from "./flavors/mysql";
import { requireCapability } from "./capabilities";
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
