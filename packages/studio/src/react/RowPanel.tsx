import { useId, useState } from "react";
import {
  columnKind,
  formatValue,
  isEditable,
  parseCellValue,
  valueText,
  type StudioColumn,
  type StudioRow,
} from "../core/index.js";
import { Icon } from "./icons.js";
import type { SaveRow } from "./useRowWrites.js";

export interface RowPanelProps {
  table: string;
  columns: StudioColumn[];
  row: StudioRow;
  /** The user asked for something that would lose the changes. */
  leaving: boolean;
  onLeave: () => void;
  onStay: () => void;
  onDirtyChange: (dirty: boolean) => void;
  onClose: () => void;
  onSaved: () => void;
  /** Absent when the row cannot be edited. */
  onSave?: SaveRow;
}

/** Changed fields only, as typed. `null` stands for NULL. */
type Draft = Record<string, string | null>;

const isNull = (value: unknown) => value === null || value === undefined;

/** Empty text to start from when a field stops being NULL. */
const startText = (column: StudioColumn) =>
  ({ boolean: "true", json: "{}" }[columnKind(column) as string] ?? "");

export function RowPanel(props: RowPanelProps) {
  const { table, columns, row, onSave } = props;
  const id = useId();
  const [draft, setDraft] = useState<Draft>({});
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const key = columns.filter((column) => column.primaryKey);
  const title = key.length
    ? key.map((column) => formatValue(row[column.name])).join(", ")
    : "row";

  const put = (column: StudioColumn, text: string | null) => {
    const { [column.name]: _, ...rest } = draft;
    const value = row[column.name];
    const same = isNull(value)
      ? text === null
      : text === editorText(column, value);
    const next = same ? rest : { ...rest, [column.name]: text };
    setDraft(next);
    setFailure(null);
    props.onStay();
    props.onDirtyChange(Object.keys(next).length > 0);
  };

  const set: StudioRow = {};
  const errors: Record<string, string> = {};
  for (const column of columns) {
    const text = draft[column.name];
    if (text === undefined) continue;
    if (text === null) {
      set[column.name] = null;
      continue;
    }
    const parsed = parseCellValue(
      column,
      restoreBreaks(text, row[column.name])
    );
    if (parsed.error !== undefined) errors[column.name] = parsed.error;
    else set[column.name] = parsed.value;
  }
  const count = Object.keys(draft).length;
  const changes = `${count} ${count === 1 ? "change" : "changes"}`;

  const save = async () => {
    setSaving(true);
    const error = await onSave!(row, set);
    if (!error) return props.onSaved();
    setSaving(false);
    setFailure(error);
  };

  const field = (column: StudioColumn) => {
    const { name } = column;
    const value = row[name];
    const text =
      name in draft ? draft[name]! : isNull(value) ? null : undefined;
    const empty = text === null;
    const editable = onSave && isEditable(column);
    const error = errors[name];
    const note = !onSave
      ? null
      : column.primaryKey
      ? "Primary key, cannot be changed"
      : !editable
      ? "Cannot be edited here"
      : error ??
        (name in draft
          ? `Was: ${isNull(value) ? "NULL" : editorText(column, value)}`
          : null);
    const shared = {
      id: `${id}-${name}`,
      className: "tsqs-input",
      "data-kind": columnKind(column),
      "data-changed": name in draft || undefined,
      "aria-invalid": error ? (true as const) : undefined,
      "aria-describedby": note ? `${id}-${name}-note` : undefined,
      disabled: saving,
      value: text ?? (empty ? "" : editorText(column, value)),
      placeholder: empty ? "NULL" : undefined,
      onChange: (event: { target: { value: string } }) =>
        put(column, event.target.value),
    };
    return (
      <div key={name} className="tsqs-field">
        <div className="tsqs-field-head">
          {editable ? (
            <label htmlFor={shared.id}>{name}</label>
          ) : (
            <strong id={shared.id}>{name}</strong>
          )}
          <code>{column.type}</code>
          {editable && column.nullable && (
            <label>
              <input
                type="checkbox"
                aria-label={`${name} is NULL`}
                checked={empty}
                disabled={saving}
                onChange={() =>
                  put(
                    column,
                    !empty
                      ? null
                      : isNull(value)
                      ? startText(column)
                      : editorText(column, value)
                  )
                }
              />
              NULL
            </label>
          )}
        </div>
        {!editable ? (
          <div
            className="tsqs-value"
            aria-labelledby={shared.id}
            data-kind={columnKind(column)}
            data-null={isNull(value) || undefined}
          >
            {isNull(value) ? "NULL" : valueText(column, value)}
          </div>
        ) : columnKind(column) === "boolean" ? (
          <select {...shared} disabled={saving || empty}>
            {empty && <option value="">NULL</option>}
            <option>true</option>
            <option>false</option>
          </select>
        ) : isLong(column, value) ? (
          <textarea {...shared} rows={5} />
        ) : (
          <input {...shared} />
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
    <aside className="tsqs-panel" aria-label="Row">
      <header>
        <h2>
          {table} {title}
        </h2>
        <button
          type="button"
          className="tsqs-button tsqs-ghost tsqs-icon"
          aria-label="Close row"
          disabled={saving}
          onClick={props.onClose}
        >
          <Icon name="close" />
        </button>
      </header>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (count > 0 && !Object.keys(errors).length && !saving) void save();
        }}
      >
        <div className="tsqs-fields">{columns.map(field)}</div>
        {onSave && (
          <footer>
            {failure && (
              <p className="tsqs-error" role="alert">
                {failure}
              </p>
            )}
            <span className="tsqs-muted" role="status">
              {props.leaving
                ? `Discard ${changes}?`
                : count
                ? changes
                : "No changes"}
            </span>
            {props.leaving ? (
              <>
                <button
                  key="stay"
                  type="button"
                  className="tsqs-button"
                  autoFocus
                  onClick={props.onStay}
                >
                  Keep editing
                </button>
                <button
                  key="discard"
                  type="button"
                  className="tsqs-button tsqs-error"
                  onClick={props.onLeave}
                >
                  Discard
                </button>
              </>
            ) : (
              <>
                <button
                  key="cancel"
                  type="button"
                  className="tsqs-button"
                  disabled={saving}
                  onClick={props.onClose}
                >
                  Cancel
                </button>
                <button
                  key="save"
                  type="submit"
                  className="tsqs-button tsqs-primary"
                  disabled={!count || saving || Object.keys(errors).length > 0}
                >
                  {saving ? "Saving…" : "Save row"}
                </button>
              </>
            )}
          </footer>
        )}
      </form>
    </aside>
  );
}

/** A textarea gives every line break back as `\n`. */
const editorText = (column: StudioColumn, value: unknown) =>
  valueText(column, value).replace(/\r\n?/g, "\n");

const restoreBreaks = (text: string, before: unknown) =>
  typeof before === "string" && before.includes("\r\n")
    ? text.replace(/\n/g, "\r\n")
    : text;

const isLong = (column: StudioColumn, value: unknown) =>
  columnKind(column) === "json" ||
  (typeof value === "string" && /[\r\n]|.{60}/.test(value));
