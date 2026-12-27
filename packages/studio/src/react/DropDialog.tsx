import {
  checkStructure,
  dropColumn,
  dropForeignKey,
  dropIndex,
  dropTable,
  toCode,
  type Dialect,
  type StructureQuery,
} from "../core/index.js";
import { ConfirmDialog } from "./ConfirmDialog.js";

export type DropTarget =
  | { kind: "table" }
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

function describe({ target, table, rowCount }: DropDialogProps) {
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
  return (
    <ConfirmDialog
      title={`Drop ${what} ${name}?`}
      text={text}
      action={`Drop ${what}`}
      running="Dropping…"
      failed="Not dropped"
      typeToConfirm={props.target.kind === "table" ? name : undefined}
      code={query && toCode(query)}
      problem={error}
      onConfirm={query && (() => props.onDrop(query))}
      onClose={props.onClose}
    />
  );
}
