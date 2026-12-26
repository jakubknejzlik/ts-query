import { useEffect, useRef, useState } from "react";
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
  const { onDrop, onClose } = props;
  const dialog = useRef<HTMLDialogElement>(null);
  const [typed, setTyped] = useState("");
  const [running, setRunning] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  // The browser keeps the focus inside and gives it back afterwards.
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  const { what, name, text, build } = describe(props);
  const { query, error } = checkStructure<StructureQuery>(build, props.dialect);
  const isTable = props.target.kind === "table";
  const ready = query && !running && (!isTable || typed === name);
  const problem = failure ?? error;

  return (
    <dialog
      ref={dialog}
      className="tsqs-dialog"
      role="alertdialog"
      aria-label={`Drop ${what} ${name}?`}
      onCancel={(event) => {
        event.preventDefault();
        if (!running) onClose();
      }}
    >
      <form
        onSubmit={async (event) => {
          event.preventDefault();
          event.stopPropagation();
          if (!ready) return;
          setRunning(true);
          const failed = await onDrop(query);
          // Without an error the dialog is gone by now.
          if (failed === null) return;
          setRunning(false);
          setFailure(`Not dropped: ${failed}`);
        }}
      >
        <h2>
          Drop {what} {name}?
        </h2>
        <p>{text}</p>
        {isTable && (
          <label className="tsqs-field">
            <span>
              Type <strong>{name}</strong> to confirm
            </span>
            <input
              className="tsqs-input"
              value={typed}
              autoComplete="off"
              autoFocus
              onChange={(event) => setTyped(event.target.value)}
            />
          </label>
        )}
        {query && <pre className="tsqs-code">{toCode(query)}</pre>}
        {problem && (
          <p className="tsqs-error" role="alert">
            {problem}
          </p>
        )}
        <div className="tsqs-form-actions">
          <button
            type="button"
            className="tsqs-button"
            disabled={running}
            onClick={onClose}
          >
            Cancel
          </button>
          <button
            type="submit"
            className="tsqs-button tsqs-danger"
            disabled={!ready}
          >
            {running ? "Dropping…" : `Drop ${what}`}
          </button>
        </div>
      </form>
    </dialog>
  );
}
