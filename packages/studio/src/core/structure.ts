import {
  Cond,
  flavorCapabilities,
  L,
  Q,
  T,
  UnsupportedOperationError,
  type AlterTable,
  type ColumnType,
  type ColumnTypeName,
  type Condition,
  type CreateIndex,
  type CreateTable,
  type DdlLiteral,
  type DdlOperation,
  type DeleteMutation,
  type DropIndex,
  type DropTable,
  type FlavorCapabilities,
  type ReferentialAction,
  type TruncateTable,
} from "@jakub.knejzlik/ts-query";
import { parseFilterValue } from "./columns.js";
import { parseCellValue } from "./edit.js";
import { filterCondition } from "./request.js";
import type {
  Dialect,
  StructureQuery,
  StudioColumn,
  StudioFilter,
} from "./types.js";

/** A type as picked in a form. The numbers are the text the user typed. */
export interface TypeDraft {
  kind: ColumnTypeName;
  /** Longest text in characters. Empty means no limit. */
  length: string;
  precision: string;
  scale: string;
}

/** Where a foreign key points. `columns` pairs own columns with the others. */
export interface ReferenceDraft {
  table: string;
  columns: { own: string; other: string }[];
  onDelete: ReferentialAction;
  onUpdate: ReferentialAction;
}

export interface ColumnDraft {
  name: string;
  type: TypeDraft;
  nullable: boolean;
  /** Empty means no default. */
  default: string;
  references: ReferenceDraft | null;
}

export interface IndexDraft {
  name: string;
  columns: { name: string; direction: "ASC" | "DESC" }[];
  unique: boolean;
  /** Indexes only the matching rows. */
  where: StudioFilter | null;
}

export interface ForeignKeyDraft extends ReferenceDraft {
  /** Empty lets the database choose. */
  name: string;
}

export interface TableDraft {
  name: string;
  columns: {
    name: string;
    type: TypeDraft;
    nullable: boolean;
    primaryKey: boolean;
  }[];
  foreignKeys: ReferenceDraft[];
}

export const newType = (kind: ColumnTypeName = "string"): TypeDraft => ({
  kind,
  length: "",
  precision: "10",
  scale: "2",
});

const ALL_TYPES = Object.keys(T) as ColumnTypeName[];
const ALL_ACTIONS: ReferentialAction[] = [
  "NO ACTION",
  "RESTRICT",
  "CASCADE",
  "SET NULL",
  "SET DEFAULT",
];

/** What forms may offer. Without a dialect that is all of ts-query. */
export function structureOptions(dialect: Dialect | undefined) {
  const known: FlavorCapabilities | undefined =
    dialect && flavorCapabilities[dialect];
  const can = (operation: DdlOperation) =>
    !known || known.operations.includes(operation);
  return {
    types: known?.types ?? ALL_TYPES,
    referentialActions: known?.referentialActions ?? ALL_ACTIONS,
    descendingIndex: known?.indexDescending ?? true,
    partialIndex: known?.partialIndex ?? true,
    foreignKeyNames: known?.foreignKeyNames ?? true,
    columnReferences: known?.addColumnReferences ?? true,
    addForeignKey: can("addForeignKey"),
    dropForeignKey: can("dropForeignKey"),
    /** Only where it is known to work: an older ts-query cannot send it. */
    truncate: known?.operations.includes("truncate_table") ?? false,
  };
}
export type StructureOptions = ReturnType<typeof structureOptions>;

/** Names a form accepts: the ones ts-query and every API can take. */
export const isName = (text: string) => /^[a-z_][a-z0-9_]*$/i.test(text);

function wholeNumber(text: string, label: string): number {
  if (!/^\d+$/.test(text.trim())) throw new Error(`${label}: enter a number`);
  return Number(text);
}

function columnType(draft: TypeDraft): ColumnType {
  switch (draft.kind) {
    case "decimal":
      return T.decimal(
        wholeNumber(draft.precision, "Digits"),
        wholeNumber(draft.scale, "Decimals")
      );
    case "string":
      return draft.length.trim() === ""
        ? T.string()
        : T.string({ length: wholeNumber(draft.length, "Longest text") });
    default:
      return T[draft.kind]();
  }
}

/** Types that the rules for typing a value know. */
const VALUE_TYPES: Record<ColumnTypeName, string> = {
  boolean: "boolean",
  int32: "integer",
  int64: "bigint",
  float64: "double",
  decimal: "decimal",
  string: "text",
  date: "date",
  timestamp: "timestamp",
  timestamptz: "timestamptz",
  json: "json",
  uuid: "uuid",
};

function defaultValue(kind: ColumnTypeName, text: string): DdlLiteral {
  const parsed = parseCellValue({ name: "", type: VALUE_TYPES[kind] }, text);
  if (parsed.error !== undefined) throw new Error(`Default: ${parsed.error}`);
  const { value } = parsed;
  if (typeof value === "number") return L.number(value);
  if (typeof value === "boolean") return L.boolean(value);
  return L.string(String(value));
}

/** `NO ACTION` is what databases do anyway, so it is not written. */
const actions = ({ onDelete, onUpdate }: ReferenceDraft) => ({
  ...(onDelete === "NO ACTION" ? {} : { onDelete }),
  ...(onUpdate === "NO ACTION" ? {} : { onUpdate }),
});

function reference(draft: ReferenceDraft) {
  if (!draft.table || draft.columns.some(({ own, other }) => !own || !other))
    throw new Error("Pick the table and the columns of the foreign key");
  return {
    table: draft.table,
    columns: draft.columns.map(({ other }) => other),
    ...actions(draft),
  };
}

export function addColumn(table: string, draft: ColumnDraft): AlterTable {
  const { references } = draft;
  const target = references && reference(references);
  return Q.alterTable(table).addColumn(draft.name, columnType(draft.type), {
    ...(draft.nullable ? {} : { nullable: false }),
    ...(draft.default === ""
      ? {}
      : { default: defaultValue(draft.type.kind, draft.default) }),
    ...(target
      ? {
          references: {
            table: target.table,
            column: target.columns[0]!,
            ...actions(references!),
          },
        }
      : {}),
  });
}

export function createIndex(
  table: string,
  draft: IndexDraft,
  columns: StudioColumn[]
): CreateIndex {
  if (!draft.columns.length) throw new Error("Pick at least one column");
  let query = Q.createIndex(draft.name).on(table);
  for (const { name, direction } of draft.columns)
    query = query.column(name, direction);
  if (draft.unique) query = query.unique();
  const { where } = draft;
  if (!where) return query;
  const column = columns.find(({ name }) => name === where.column);
  const typed = where.value;
  if (typed === undefined) return query.where(filterCondition(where));
  const value = column ? parseFilterValue(column, String(typed)) : null;
  if (value === null)
    throw new Error(`Enter a value that fits ${where.column}`);
  return query.where(filterCondition({ ...where, value }));
}

export const addForeignKey = (
  table: string,
  draft: ForeignKeyDraft
): AlterTable =>
  Q.alterTable(table).addForeignKey(
    draft.columns.map(({ own }) => own),
    { ...(draft.name ? { name: draft.name } : {}), ...reference(draft) }
  );

export function createTable(draft: TableDraft): CreateTable {
  let query = Q.createTable(draft.name);
  const key = draft.columns.filter((column) => column.primaryKey);
  for (const { name, type, nullable, primaryKey } of draft.columns)
    query = query.column(
      name,
      columnType(type),
      primaryKey
        ? key.length === 1
          ? { primaryKey: true }
          : {}
        : nullable
        ? {}
        : { nullable: false }
    );
  if (key.length > 1) query = query.primaryKey(key.map(({ name }) => name));
  for (const foreignKey of draft.foreignKeys)
    query = query.foreignKey(
      foreignKey.columns.map(({ own }) => own),
      reference(foreignKey)
    );
  return query;
}

export const renameColumn = (table: string, name: string, newName: string) =>
  Q.alterTable(table).renameColumn(name, newName);
export const dropColumn = (table: string, name: string) =>
  Q.alterTable(table).dropColumn(name);
export const dropForeignKey = (table: string, name: string) =>
  Q.alterTable(table).dropForeignKey(name);
/** MySQL finds an index only through its table. */
export const dropIndex = (table: string, name: string): DropIndex =>
  Q.dropIndex(name, { on: table });
export const dropTable = (table: string): DropTable => Q.dropTable(table);
/** A `DELETE` gives the same result in every database. */
export const emptyTable = (table: string): DeleteMutation => Q.delete(table);
/** Much faster on large tables, but restarts IDs and skips `ON DELETE`. */
export const truncateTable = (table: string): TruncateTable =>
  Q.truncateTable(table);

const TEXT_NEEDS_LENGTH = "Set the longest text first";
const REASONS: [RegExp, string][] = [
  [
    /^addColumn\.notNullRequiresDefault$/,
    "A column that cannot be NULL needs a default here",
  ],
  [
    /^addColumn\.references\.default$/,
    "A new column with a foreign key cannot have a default here",
  ],
  [/^default\.string$/, `${TEXT_NEEDS_LENGTH}, or leave out the default`],
  [
    /^(primaryKey|unique|foreignKey)\.string$/,
    `${TEXT_NEEDS_LENGTH}: this database needs it for text in a key`,
  ],
  [
    /^(primaryKey|unique|foreignKey)\.string\.length$/,
    "This text is too long to be part of a key",
  ],
];

export type Checked<T extends StructureQuery = StructureQuery> =
  | { query: T; error?: undefined }
  | { query?: undefined; error: string };

/**
 * Builds a statement and says why it cannot work. ts-query knows the limits of
 * a database when the adapter names its dialect.
 */
export function checkStructure<T extends StructureQuery>(
  build: () => T,
  dialect: Dialect | undefined
): Checked<T> {
  try {
    const query = build();
    if (dialect) query.toSQL(Q.flavors[dialect]);
    return { query };
  } catch (error) {
    if (error instanceof UnsupportedOperationError) {
      const { operation } = error;
      const reason = REASONS.find(([pattern]) => pattern.test(operation));
      if (reason) return { error: reason[1] };
    }
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

const quote = (value: unknown) => JSON.stringify(value);

/** Writes an object literal and leaves out what is not set. */
const object = (fields: Record<string, string | undefined>) => {
  const set = Object.entries(fields).filter(([, code]) => code !== undefined);
  return set.length
    ? `{ ${set.map(([name, code]) => `${name}: ${code}`).join(", ")} }`
    : "";
};
const maybe = (value: unknown) =>
  value === undefined ? undefined : quote(value);
const list = (names: readonly string[]) => `[${names.map(quote).join(", ")}]`;
const call = (name: string, ...args: string[]) =>
  `${name}(${args.filter(Boolean).join(", ")})`;

const typeCode = (type: ColumnType) =>
  type.kind === "decimal"
    ? `T.decimal(${type.precision}, ${type.scale})`
    : type.kind === "string" && type.length !== undefined
    ? `T.string({ length: ${type.length} })`
    : `T.${type.kind}()`;

const literalCode = (value: DdlLiteral) =>
  value.kind === "null" ? "L.null()" : `L.${value.kind}(${quote(value.value)})`;

const columnCode = (
  { name, dataType, options }: ReturnType<CreateTable["getColumns"]>[number],
  references?: string
) =>
  [
    quote(name),
    typeCode(dataType),
    object({
      nullable: maybe(options.nullable),
      primaryKey: maybe(options.primaryKey),
      autoIncrement: maybe(options.autoIncrement),
      collation: maybe(options.collation),
      default: options.default && literalCode(options.default),
      references,
    }),
  ] as const;

const foreignKeyCode = ({
  columns,
  references: { name, table, columns: others, onDelete, onUpdate },
}: ReturnType<CreateTable["getForeignKeys"]>[number]) =>
  [
    list(columns),
    object({
      name: maybe(name),
      table: quote(table),
      columns: list(others),
      onDelete: maybe(onDelete),
      onUpdate: maybe(onUpdate),
    }),
  ] as const;

const COMPARISONS: Record<string, string> = {
  "=": "equal",
  "!=": "notEqual",
  ">": "greaterThan",
  ">=": "greaterThanOrEqual",
  "<": "lessThan",
  "<=": "lessThanOrEqual",
} satisfies Record<string, keyof typeof Cond>;

/** Only the single comparisons that the index form can build. */
function conditionCode(condition: Condition): string {
  const node = condition.toJSON() as {
    type: string;
    key: string;
    isNull?: boolean;
    operator: string;
    value: string;
  };
  return node.type === "NullCondition"
    ? call(`Cond.${node.isNull ? "isNull" : "isNotNull"}`, quote(node.key))
    : call(
        `Cond.${COMPARISONS[node.operator]}`,
        quote(node.key),
        node.value.replace(/^!!!/, "")
      );
}

function alterCode(query: AlterTable): string {
  const action = query.getAction()!;
  switch (action.kind) {
    case "addColumn": {
      const { references } = action;
      return call(
        "addColumn",
        ...columnCode(
          action.column,
          references &&
            object({
              table: quote(references.table),
              column: quote(references.column),
              onDelete: maybe(references.onDelete),
              onUpdate: maybe(references.onUpdate),
            })
        )
      );
    }
    case "alterColumn":
      return call("alterColumn", ...columnCode(action.column));
    case "renameColumn":
      return call("renameColumn", quote(action.name), quote(action.newName));
    case "addForeignKey":
      return call("addForeignKey", ...foreignKeyCode(action.foreignKey));
    case "dropColumn":
    case "dropForeignKey":
      return call(action.kind, quote(action.name));
    default:
      throw new Error(`Studio does not build ${action.kind}`);
  }
}

/** The TypeScript that builds the same statement, shown before it is sent. */
export function toCode(query: StructureQuery): string {
  const kind = query.toJSON().type as string;
  const lines: string[] = [];
  if (kind === "create_table") {
    const table = query as CreateTable;
    const key = table.getPrimaryKey();
    lines.push(
      call("Q.createTable", quote(table.getTableName())),
      ...table
        .getColumns()
        .map((column) => call("column", ...columnCode(column)))
    );
    if (key.length > 1) lines.push(call("primaryKey", list(key)));
    for (const foreignKey of table.getForeignKeys())
      lines.push(call("foreignKey", ...foreignKeyCode(foreignKey)));
  } else if (kind === "alter_table") {
    const table = query as AlterTable;
    lines.push(
      call("Q.alterTable", quote(table.getTableName())),
      alterCode(table)
    );
  } else if (kind === "create_index") {
    const index = query as CreateIndex;
    const where = index.getWhere();
    lines.push(
      call("Q.createIndex", quote(index.getIndexName())),
      call("on", quote(index.getTableName())),
      ...index
        .getColumns()
        .map(({ name, direction }) =>
          call("column", quote(name), direction === "DESC" ? quote("DESC") : "")
        )
    );
    if (index.getUnique()) lines.push("unique()");
    if (where) lines.push(call("where", conditionCode(where)));
  } else if (kind === "drop_index") {
    const index = query as DropIndex;
    lines.push(
      call(
        "Q.dropIndex",
        quote(index.getIndexName()),
        object({ on: maybe(index.getTableName()) })
      )
    );
  } else if (kind === "truncate_table") {
    const { tableName } = (query as TruncateTable).toJSON();
    lines.push(call("Q.truncateTable", quote(tableName)));
  } else if (kind === "DeleteMutation") {
    const [table] = (query as DeleteMutation).getTableNames();
    lines.push(call("Q.delete", quote(table)));
  } else {
    lines.push(call("Q.dropTable", quote((query as DropTable).getTableName())));
  }
  return lines.join("\n  .");
}
