import {
  checkStructure,
  dropColumn,
  dropForeignKey,
  dropIndex,
  dropTable,
  emptyTable,
  structureOptions,
  toCode,
  type Dialect,
  type StructureQuery,
} from "../core/index.js";
import { ConfirmDialog } from "./ConfirmDialog.js";

export type DropTarget =
  | { kind: "table" }
  /** All rows. The table stays. */
  | { kind: "rows" }
  | { kind: "column"; name: string; indexes: string[] }
  | { kind: "index"; name: string }
  | { kind: "foreignKey"; name: string };

export interface DropDialogProps {
  target: DropTarget;
  table: string;
  rowCount?: number;
  dialect?: Dialect;
  /** Resolves to what went wrong, or `null`. */
  onDrop: (query: StructureQuery) => Promise<string | null>;
  onClose: () => void;
}

function describe({ target, table, rowCount, dialect }: DropDialogProps) {
  const rows =
    rowCount === undefined
      ? "all its rows"
      : `its ${rowCount.toLocaleString("en-US")} ${
          rowCount === 1 ? "row" : "rows"
        }`;
  switch (target.kind) {
    case "table":
      return {
        what: "table",
        name: table,
        text: `This deletes the table with ${rows} and indexes. It cannot be undone.`,
        build: () => dropTable(table),
      };
    case "rows": {
      const options = structureOptions(dialect);
      return {
        what: "table",
        name: table,
        text: `This deletes ${rows}. Its columns and indexes stay.${
          options.truncate
            ? ""
            : " Foreign keys can delete rows of other tables with them."
        } It cannot be undone.`,
        build: () => emptyTable(table, options),
      };
    }
    case "column":
      return {
        what: "column",
        name: target.name,
        text: `This deletes its values in every row${
          target.indexes.length
            ? ` and may remove the index ${target.indexes.join(", ")}`
            : ""
        }. It cannot be undone.`,
        build: () => dropColumn(table, target.name),
      };
    case "index":
      return {
        what: "index",
        name: target.name,
        text: "No rows are deleted. Queries that use the index can become slower.",
        build: () => dropIndex(table, target.name),
      };
    case "foreignKey":
      return {
        what: "foreign key",
        name: target.name,
        text: "No rows are deleted. The database stops checking that the referenced rows exist.",
        build: () => dropForeignKey(table, target.name),
      };
  }
}

export function DropDialog(props: DropDialogProps) {
  const { what, name, text, build } = describe(props);
  const { query, error } = checkStructure<StructureQuery>(build, props.dialect);
  const { kind } = props.target;
  const [verb, running, failed] =
    kind === "rows"
      ? ["Empty", "Emptying…", "Not emptied"]
      : ["Drop", "Dropping…", "Not dropped"];
  return (
    <ConfirmDialog
      title={`${verb} ${what} ${name}?`}
      text={text}
      action={`${verb} ${what}`}
      running={running}
      failed={failed}
      typeToConfirm={kind === "table" || kind === "rows" ? name : undefined}
      code={query && toCode(query)}
      problem={error}
      onConfirm={query && (() => props.onDrop(query))}
      onClose={props.onClose}
    />
  );
}
