import { Q } from "@jakub.knejzlik/ts-query";
import { render, type Migration, type Statement } from "../migration.js";
import { now, type LedgerRow, type NewLedgerRow, type SchemaItem, type Target } from "../target.js";
import type { DuckDBLike } from "./duckdb.js";
import { NAME, SPACE, text, tokens, unquote } from "./sqlite-common.js";

export interface IcebergOptions {
  /** The Iceberg format of new tables. Only version 3 has default values. Left to the catalog if omitted. */
  formatVersion?: 2 | 3;
}

/** S3 Tables does not accept a name that starts with an underscore, so it is not `_migrations` as elsewhere. */
const LEDGER = "ts_query_migrations";
/** A table property with the last migration of the table, written in the same commit as its change. */
const MARKER = "ts-query.migration";
const ATTEMPTS = 10;

type Kind = "create" | "change" | "drop";
interface Change {
  kind: Kind;
  /** As in SQL, quoted. */
  table: string;
  /** `IF EXISTS` or `IF NOT EXISTS` */
  optional: boolean;
}

const STATEMENT = new RegExp(
  `^${SPACE}*(?:(CREATE)${SPACE}+TABLE|(DROP)${SPACE}+TABLE|ALTER${SPACE}+TABLE|INSERT${SPACE}+INTO|UPDATE|DELETE${SPACE}+FROM|TRUNCATE(?:${SPACE}+TABLE)?)` +
    String.raw`(?![\w$])(${SPACE}+IF(?:${SPACE}+NOT)?${SPACE}+EXISTS(?![\w$]))?${SPACE}*(${NAME})(?:${SPACE}*\.${SPACE}*(${NAME}))?(${SPACE}*\.)?`,
  "i"
);
const ALTER_COLUMN = new RegExp(
  String.raw`${SPACE}ALTER${SPACE}+(?:COLUMN${SPACE}+)?(${NAME})${SPACE}+(?:(SET|DROP)${SPACE}+NOT${SPACE}+NULL|(?:SET${SPACE}+DATA${SPACE}+)?TYPE${SPACE}+([^;]+?))[\s;]*$`,
  "i"
);

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

function parse(sql: string): Change {
  const [, create, drop, optional, first, second, third] = STATEMENT.exec(sql) ?? [];
  const start = sql.trim().slice(0, 60);
  if (!first)
    throw new Error(
      `A migration on Iceberg can only create, alter or drop a table, or insert, update, delete or truncate its rows. It cannot run: ${start}`
    );
  if (third) throw new Error(`Write the table without the catalog, as "namespace.table" or "table": ${start}`);
  const table = [first, second].filter((name) => name !== undefined).map((name) => quote(unquote(name))).join(".");
  return { kind: create ? "create" : drop ? "drop" : "change", table, optional: !!optional };
}

/** A commit changes one table, and creating or dropping it is a commit of its own. */
function changeOf(statements: readonly string[]): Change {
  const changes = statements.map(parse);
  const [first, ...others] = changes as [Change, ...Change[]];
  const other = others.find(({ table }) => table.toLowerCase() !== first.table.toLowerCase());
  if (other)
    throw new Error(
      `Iceberg cannot change two tables at once. Put the changes of ${first.table} and ${other.table} into separate migrations`
    );
  if (others.length && changes.some(({ kind }) => kind !== "change"))
    throw new Error(`On Iceberg, creating or dropping ${first.table} must be the only statement of its migration`);
  return { ...first, optional: changes.every(({ optional }) => optional) };
}

function columnProblem({ name, dataType, options }: any, version?: number): string | undefined {
  if (options.primaryKey) return `column "${name}" is a primary key, which Iceberg does not have. Leave out \`primaryKey\``;
  if (options.generated) return `column "${name}" is generated, which Iceberg does not support`;
  if (options.collation) return `column "${name}" has a collation, which Iceberg does not support`;
  if (dataType.kind === "json") return `column "${name}" is JSON, which Iceberg does not support. Use \`T.string()\``;
  if (version !== 3 && options.default && options.default.kind !== "null")
    return `column "${name}" has a default, which only Iceberg format 3 supports. Use \`iceberg(connection, { formatVersion: 3 })\``;
  return undefined;
}

/** What DuckDB would refuse with an unclear message, or only after something has been written. */
function problem(statement: Statement, formatVersion?: number): string | undefined {
  if (typeof statement === "string") return undefined;
  const node: any = JSON.parse(JSON.stringify(statement));
  if (node.type === "create_table") {
    if (node.primaryKey?.length) return "Iceberg does not have primary keys. Leave out `primaryKey`";
    if (node.unique?.length) return "Iceberg does not have unique constraints. Leave out `unique`";
    if (node.foreignKeys?.length) return "Iceberg does not have foreign keys. Leave out `foreignKey`";
    if (node.checks?.length) return "Iceberg does not have CHECK constraints. Leave out `check`";
    for (const column of node.columns) {
      const found = columnProblem(column, formatVersion ?? 2);
      if (found) return found;
    }
  }
  if (node.type === "create_index" || node.type === "drop_index") return "Iceberg does not have indexes";
  const { kind, column } = node.action ?? {};
  if (kind === "addColumn" || kind === "alterColumn") {
    // An existing table may have either format, so only the database knows whether it accepts a default.
    const found = columnProblem(column, 3);
    if (found) return found;
  }
  if (kind === "addColumn" && column.options.nullable === false)
    return `column "${column.name}" is NOT NULL, and Iceberg cannot add such a column to an existing table. Use \`nullable: true\``;
  return undefined;
}

/** Where a word is in the statement, outside of brackets, names, strings and comments. */
function findWord(sql: string, word: string): number {
  let depth = 0;
  let position = 0;
  let current = "";
  for (const token of [...tokens(sql), " "]) {
    if (/^\w$/.test(token)) current += token;
    else {
      if (depth === 0 && current.toLowerCase() === word) return position - word.length;
      current = "";
      if (token === "(") depth++;
      if (token === ")") depth--;
    }
    position += token.length;
  }
  return -1;
}

/** Adds the properties to `CREATE TABLE`, so that they are in the request that creates it. */
function withProperties(sql: string, properties: Record<string, string>): string {
  const added = Object.entries(properties).map(([key, value]) => `${text(key)} = ${text(value)}`).join(", ");
  const statement = sql.trim().replace(/;$/, "");
  const existing = findWord(statement, "with");
  if (existing === -1) return `${statement}\nWITH (${added})`;
  const bracket = statement.indexOf("(", existing) + 1;
  return `${statement.slice(0, bracket)}${added}, ${statement.slice(bracket)}`;
}

const isMissing = (error: unknown) => error instanceof Error && /Table with name .* does not exist/.test(error.message);
/** Another writer was faster. The transaction can run again on top of its commit. */
const isConflict = (error: unknown) =>
  error instanceof Error && /conflict|CommitFailed|requirement failed|changed incompatibly/i.test(error.message);

/** DuckDB repeats a plain insert by itself, but only a few times. */
async function retry(run: () => Promise<void>): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      if (attempt === ATTEMPTS || !isConflict(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100 * Math.min(attempt, 5) * (1 + Math.random())));
    }
  }
}

/** Iceberg writes the types of nested columns with IDs, which depend on the order of changes. */
const typeText = (type: unknown): string =>
  typeof type === "string" ? type : JSON.stringify(type, (key, value) => (/(^|-)id$/.test(key) ? undefined : value));

function fieldNames(type: any, names = new Map<string, string>(), prefix = ""): Map<string, string> {
  for (const { id, name, type: inner } of type?.fields ?? []) {
    names.set(String(id), prefix + name);
    fieldNames(inner, names, `${prefix}${name}.`);
  }
  return names;
}

function tableItems(metadata: any): string[] {
  const current = (list: any[], id: string, value: unknown) => list?.find((item) => String(item[id]) === String(value));
  const schema = current(metadata.schemas, "schema-id", metadata["current-schema-id"]);
  const names = fieldNames(schema);
  const transforms = (fields: any[] = []) =>
    fields.map((f) => [f.transform, names.get(String(f["source-id"])), f.direction, f["null-order"]].filter(Boolean).join(" "));
  const partitions = transforms(current(metadata["partition-specs"], "spec-id", metadata["default-spec-id"])?.fields);
  const sorting = transforms(current(metadata["sort-orders"], "order-id", metadata["default-sort-order-id"])?.fields);
  return [
    `format ${metadata["format-version"]}`,
    ...schema.fields.map((field: any) => {
      const value = field["write-default"] ?? undefined;
      return `${quote(field.name)} ${typeText(field.type)}${field.required ? " NOT NULL" : ""}${value === undefined ? "" : ` DEFAULT ${JSON.stringify(value)}`}`;
    }),
    ...(partitions.length ? [`PARTITIONED BY (${partitions.join(", ")})`] : []),
    ...(sorting.length ? [`SORTED BY (${sorting.join(", ")})`] : []),
  ];
}

/**
 * Apache Iceberg tables in a REST catalog, such as Amazon S3 Tables, attached to DuckDB. Needs a
 * connection that nothing else uses during the run, after `USE catalog.namespace`.
 *
 * Experimental: not verified on a real S3 table bucket.
 *
 * Iceberg cannot commit a table together with the ledger. The ledger therefore gets a row before the
 * change and another one after it, and the change itself leaves a marker in the table. When a run
 * ends in between, the marker tells the next run whether the change happened.
 */
export function iceberg(db: DuckDBLike, { formatVersion }: IcebergOptions = {}): Target {
  const read = async (sql: string) => (await db.runAndReadAll(sql)).getRowObjectsJson();

  const assertCatalog = async () => {
    const [database] = await read(
      "SELECT database_name AS name, type FROM duckdb_databases() WHERE database_name = current_database()"
    );
    if (database?.type !== "iceberg")
      throw new Error(
        `Expected an Iceberg catalog, but "${database?.name}" is ${database?.type ?? "unknown"}. Run USE catalog.namespace on the connection first`
      );
  };

  /** The last migration of the table, or undefined when there is no such table. */
  const markerOf = async (table: string): Promise<string | undefined> => {
    try {
      const rows = await read(`SELECT value FROM iceberg_table_properties(${table}) WHERE key = ${text(MARKER)}`);
      return String(rows[0]?.value ?? "");
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
  };

  const record = async (rows: readonly NewLedgerRow[], appliedAt: string | null, change?: Change) => {
    const values = rows.map(({ name, checksum }) =>
      [name, checksum, appliedAt, change?.kind, change?.table].map((value) => (value == null ? "NULL" : text(value))).join(", ")
    );
    const sql = `INSERT INTO ${LEDGER} (name, checksum, applied_at, change, table_name) VALUES ${values.map((row) => `(${row})`).join(", ")}`;
    await retry(async () => void (await db.run(sql)));
  };

  const markerFor = ({ name, checksum }: NewLedgerRow) => `${name} ${checksum}`;

  const readLedger = async () => {
    const rows = (await read(
      `SELECT name, checksum, applied_at, change, table_name FROM ${LEDGER} ORDER BY name, applied_at`
    )) as unknown as (LedgerRow & { change: Kind; table_name: string })[];
    // Two runs can finish the same migration, so it may have more rows. The first one counts.
    const applied = new Map<string, LedgerRow>();
    for (const { name, checksum, applied_at } of rows)
      if (applied_at !== null && !applied.has(name)) applied.set(name, { name, checksum, applied_at });
    // What started and did not finish. The change happened if the table says so, otherwise it can run again.
    for (const row of rows) {
      const { name, checksum, change: kind, table_name: table } = row;
      if (applied.has(name)) continue;
      const marker = await markerOf(table);
      if (kind === "drop" ? marker !== undefined : marker !== markerFor(row)) continue;
      const applied_at = now();
      await record([row], applied_at, { kind, table, optional: false });
      applied.set(name, { name, checksum, applied_at });
    }
    return [...applied.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
  };

  /** `alterColumn` describes the whole column, but Iceberg refuses even a change to what is already there. */
  const isNeeded = async (table: string, statement: string): Promise<boolean> => {
    const [, name, not, type] = ALTER_COLUMN.exec(statement) ?? [];
    if (!name) return true;
    const column = (await read(`DESCRIBE ${table}`)).find(
      (row) => String(row.column_name).toLowerCase() === unquote(name).toLowerCase()
    );
    if (!column) return true;
    if (type) {
      const [canonical] = await read(`SELECT typeof(CAST(NULL AS ${type})) AS type`).catch(() => []);
      return canonical?.type !== column.column_type;
    }
    const nullable = column.null === "YES";
    if (not!.toUpperCase() === "DROP") return !nullable;
    if (nullable)
      throw new Error(`Iceberg cannot make column ${quote(unquote(name))} of ${table} NOT NULL. Use \`nullable: true\``);
    return false;
  };

  /** Throws when another run has already applied this migration, `migrate` then reads the ledger again. */
  const assertPending = async (row: NewLedgerRow, marker: string | undefined) => {
    // The ledger is read after the table: a later migration of the table is not committed before this one is recorded.
    const rows = await read(
      `SELECT 1 FROM ${LEDGER} WHERE name = ${text(row.name)} AND applied_at IS NOT NULL LIMIT 1`
    );
    if (rows.length || marker === markerFor(row)) throw new Error("Another run has already applied this migration");
  };

  const transaction = (row: NewLedgerRow, { table }: Change, statements: readonly string[]) =>
    retry(async () => {
      await db.run("BEGIN");
      try {
        await assertPending(row, await markerOf(table));
        for (const statement of statements) if (await isNeeded(table, statement)) await db.run(statement);
        // Besides recording the change, it makes the commit fail if anyone else has changed the table since it was read.
        await db.run(`CALL set_iceberg_table_properties(${table}, {${text(MARKER)}: ${text(markerFor(row))}})`);
        await db.run("COMMIT");
      } catch (error) {
        // A failed COMMIT has already ended the transaction.
        await db.run("ROLLBACK").catch(() => {});
        throw error;
      }
    });

  return {
    flavor: Q.flavors.duckdb,
    async createLedger() {
      await assertCatalog();
      try {
        await db.run(
          `CREATE TABLE IF NOT EXISTS ${LEDGER} (name VARCHAR NOT NULL, checksum VARCHAR NOT NULL, applied_at VARCHAR, change VARCHAR, table_name VARCHAR)`
        );
      } catch (error) {
        // Another run may have created it in the meantime.
        await read(`SELECT name FROM ${LEDGER} LIMIT 1`).catch(() => {
          throw error;
        });
      }
    },
    readLedger,
    // There is no lock. A commit fails when the table has changed, and the run then finds out why.
    async exclusively(run) {
      await assertCatalog();
      return run();
    },
    prepare(migration: Migration) {
      migration.statements.forEach((statement, index) => {
        const found = problem(statement, formatVersion);
        if (found) throw new Error(`Migration ${migration.key}, statement ${index + 1}: ${found}`);
      });
      const sql = render(migration, Q.flavors.duckdb);
      try {
        const { kind } = changeOf(sql);
        if (kind === "create" && findWord(sql[0]!, "as") !== -1)
          throw new Error("CREATE TABLE ... AS does not work on every catalog. Create the table and insert the rows in the next migration");
      } catch (error) {
        throw new Error(`Migration ${migration.key}: ${(error as Error).message}`, { cause: error });
      }
      return async () => sql;
    },
    async apply(rows, statements) {
      const [row] = rows;
      if (!row) return;
      if (!statements.length) return record(rows, now());
      const change = changeOf(statements);
      const { kind, table, optional } = change;
      const exists = (await markerOf(table)) !== undefined;
      // Without the table there would be nothing to tell later whether the change happened.
      if (!exists && !optional && kind !== "create") throw new Error(`Table ${table} does not exist`);
      if (exists ? kind === "create" && optional : kind !== "create" && optional) return record(rows, now(), change);

      await record(rows, null, change);
      if (kind === "change") await transaction(row, change, statements);
      else {
        await assertPending(row, await markerOf(table));
        const [statement] = statements as [string];
        await db.run(
          kind === "drop"
            ? statement
            : withProperties(statement, {
                [MARKER]: markerFor(row),
                ...(formatVersion && { "format-version": String(formatVersion) }),
              })
        );
      }
      await record(rows, now(), change);
    },
    async readSchema() {
      const tables = await read(
        `SELECT table_name AS name FROM duckdb_tables()
         WHERE database_name = current_database() AND schema_name = current_schema() AND table_name <> '${LEDGER}' ORDER BY 1`
      );
      const items: SchemaItem[] = [];
      for (const { name } of tables) {
        const table = String(name);
        const [row] = await read(`SELECT metadata::JSON::VARCHAR AS metadata FROM iceberg_load_table_response(${quote(table)})`);
        for (const item of tableItems(JSON.parse(String(row!.metadata))).sort()) items.push({ table, kind: "definition", item });
      }
      return items;
    },
  };
}
