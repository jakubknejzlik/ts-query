import { useId, useState } from "react";
import {
  columnKind,
  columnValues,
  parseCellValue,
  type StudioColumn,
  type StudioRow,
} from "../core/index.js";
import { Icon } from "./icons.js";
import { PanelFooter } from "./PanelFooter.js";
import { ValueField } from "./ValueField.js";

export interface NewRowPanelProps {
  table: string;
  columns: StudioColumn[];
  /** The user asked for something that would lose the values. */
  leaving: boolean;
  onLeave: () => void;
  onStay: () => void;
  onDirtyChange: (dirty: boolean) => void;
  onClose: () => void;
  /** Resolves to what went wrong, or to `null`, after which the panel closes. */
  onAdd: (values: StudioRow) => Promise<string | null>;
}

/** What the database does with a column that is left out. */
function leftOut(column: StudioColumn): string {
  if (column.autoIncrement) return "Assigned by the database";
  if (column.default !== undefined) return `Default: ${column.default}`;
  if (column.nullable) return "NULL";
  return column.nullable === false ? "Required" : "No value";
}

/** Whether the cleared field stands for an empty text, not for no value. */
const keepsEmpty = (column: StudioColumn) =>
  columnKind(column) === "text" &&
  parseCellValue(column, "").error === undefined;

/**
 * The form for a new row. Only the columns that were filled in are sent, so the
 * database adds its defaults. What it needs or refuses is up to the database.
 */
export function NewRowPanel(props: NewRowPanelProps) {
  const { table, columns } = props;
  const id = useId();
  // Filled columns only, as typed. `null` stands for NULL.
  const [draft, setDraft] = useState<Record<string, string | null>>({});
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const put = (column: StudioColumn, text: string | null | undefined) => {
    const { [column.name]: _, ...rest } = draft;
    const next =
      text === undefined || (text === "" && !isListed(column) && !keepsEmpty(column))
        ? rest
        : { ...rest, [column.name]: text };
    setDraft(next);
    setFailure(null);
    props.onStay();
    props.onDirtyChange(Object.keys(next).length > 0);
  };

  const values: StudioRow = {};
  const errors: Record<string, string> = {};
  for (const column of columns) {
    const text = draft[column.name];
    if (text === undefined) continue;
    const parsed =
      text === null ? { value: null } : parseCellValue(column, text);
    if (parsed.error !== undefined) errors[column.name] = parsed.error;
    else values[column.name] = parsed.value;
  }
  const count = Object.keys(draft).length;
  const ready = count > 0 && !Object.keys(errors).length && !saving;

  const add = async () => {
    setSaving(true);
    const error = await props.onAdd(values);
    if (!error) return;
    setSaving(false);
    setFailure(`Not added: ${error}`);
  };

  const field = (column: StudioColumn) => {
    const { name } = column;
    const text = draft[name];
    const kind = columnKind(column);
    const error = errors[name];
    const note = error ?? (text === "" ? "Saved as an empty text" : null);
    // Without a default, leaving the column out is the same as NULL.
    const offersNull = column.nullable && column.default !== undefined;
    const shared = {
      id: `${id}-${name}`,
      className: "tsqs-input",
      "data-kind": kind,
      "data-changed": text !== undefined || undefined,
      "aria-invalid": error ? (true as const) : undefined,
      "aria-describedby": note ? `${id}-${name}-note` : undefined,
      disabled: saving,
      placeholder:
        text === "" ? undefined : text === null ? "NULL" : leftOut(column),
    };
    return (
      <div key={name} className="tsqs-field">
        <div className="tsqs-field-head">
          {column.readOnly ? (
            <strong id={shared.id}>{name}</strong>
          ) : (
            <label htmlFor={shared.id}>{name}</label>
          )}
          <code>{column.type}</code>
          {text === "" && !isListed(column) && (
            <button
              type="button"
              className="tsqs-link"
              aria-label={`Leave out ${name}`}
              disabled={saving}
              onClick={() => put(column, undefined)}
            >
              Leave out
            </button>
          )}
          {!column.readOnly && offersNull && !isListed(column) && (
            <label>
              <input
                type="checkbox"
                aria-label={`${name} is NULL`}
                checked={text === null}
                disabled={saving}
                onChange={() => put(column, text === null ? undefined : null)}
              />
              NULL
            </label>
          )}
        </div>
        {column.readOnly ? (
          <div className="tsqs-value tsqs-muted" aria-labelledby={shared.id}>
            Filled by the database
          </div>
        ) : kind === "json" && !isListed(column) ? (
          <textarea
            {...shared}
            rows={5}
            value={text ?? ""}
            onChange={(event) => put(column, event.target.value)}
          />
        ) : (
          <ValueField
            column={
              kind === "boolean"
                ? { ...column, values: ["true", "false"] }
                : column
            }
            value={text}
            nullable={offersNull}
            unset={{
              label: leftOut(column),
              onPick: () => put(column, undefined),
            }}
            onChange={(next) => put(column, next)}
            field={shared}
          />
        )}
        {note && (
          <small
            id={`${id}-${name}-note`}
            className={error ? "tsqs-error" : "tsqs-muted"}
          >
            {note}
          </small>
        )}
      </div>
    );
  };

  return (
    <aside className="tsqs-panel" aria-label="New row">
      <header>
        <h2>New row in {table}</h2>
        <button
          type="button"
          className="tsqs-button tsqs-ghost tsqs-icon"
          aria-label="Close new row"
          disabled={saving}
          onClick={props.onClose}
        >
          <Icon name="close" />
        </button>
      </header>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          // The panel may stand inside a form of the host application.
          event.stopPropagation();
          if (ready) void add();
        }}
      >
        <div className="tsqs-fields">{columns.map(field)}</div>
        <PanelFooter
          failure={failure}
          status={
            count
              ? `${count} ${count === 1 ? "value" : "values"}`
              : "Fill in at least one value"
          }
          question="Discard the new row?"
          leaving={props.leaving}
          saving={saving}
          disabled={!ready}
          submit="Add row"
          onLeave={props.onLeave}
          onStay={props.onStay}
          onClose={props.onClose}
        />
      </form>
    </aside>
  );
}

/** Whether the value is picked from a list, which has an option for no value. */
const isListed = (column: StudioColumn) =>
  columnKind(column) === "boolean" || !!columnValues(column);
