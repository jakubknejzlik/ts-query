import { useEffect, useId, useState } from "react";
import {
  columnKind,
  columnValues,
  formatValue,
  isEditable,
  parseCellValue,
  valueText,
  type StudioColumn,
  type StudioRow,
} from "../core/index.js";
import { Icon } from "./icons.js";
import { PanelFooter } from "./PanelFooter.js";
import { ValueField } from "./ValueField.js";
import type { SaveRow } from "./useRowWrites.js";

export interface RowPanelProps {
  table: string;
  columns: StudioColumn[];
  /** Changes when the row was read again after a conflict. */
  row: StudioRow;
  /** The user asked for something that would lose the changes. */
  leaving: boolean;
  onLeave: () => void;
  onStay: () => void;
  onDirtyChange: (dirty: boolean) => void;
  onClose: () => void;
  /** Absent when the row cannot be edited. The panel is closed after a save. */
  onSave?: SaveRow;
  /** Absent when the row cannot be deleted. */
  onDelete?: () => void;
  /** Why the row cannot be edited, when the others can. */
  problem?: string | null;
}

/** Changed fields only, as typed. `null` stands for NULL. */
type Draft = Record<string, string | null>;

const isNull = (value: unknown) => value === null || value === undefined;

/** Empty text to start from when a field stops being NULL. */
const startText = (column: StudioColumn) =>
  columnKind(column) === "json" ? "{}" : "";

export function RowPanel(props: RowPanelProps) {
  const { table, columns, row, onSave } = props;
  const id = useId();
  const [typed, setTyped] = useState<Draft>({});
  // The row that the last save was based on.
  const [refused, setRefused] = useState<StudioRow | null>(null);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const key = columns.filter((column) => column.primaryKey);
  const title = key.length
    ? key.map((column) => formatValue(row[column.name])).join(", ")
    : "row";

  const isStored = (column: StudioColumn, text: string | null) => {
    const value = row[column.name];
    return isNull(value) ? text === null : text === editorText(column, value);
  };
  // Somebody else may have stored the same value meanwhile.
  const draft: Draft = {};
  for (const column of columns) {
    const text = typed[column.name];
    if (text !== undefined && !isStored(column, text)) draft[column.name] = text;
  }

  const put = (column: StudioColumn, text: string | null) => {
    const { [column.name]: _, ...rest } = draft;
    const next = isStored(column, text)
      ? rest
      : { ...rest, [column.name]: text };
    setTyped(next);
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
  const { onDirtyChange } = props;
  useEffect(() => {
    if (count === 0) onDirtyChange(false);
    // Only a new row can take changes away here; `put` reports the others.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [row]);
  const changes = `${count} ${count === 1 ? "change" : "changes"}`;

  const save = async () => {
    setSaving(true);
    const error = await onSave!(row, set);
    if (!error) return;
    setSaving(false);
    setRefused(row);
    setFailure(`Not saved: ${error}`);
  };

  const field = (column: StudioColumn) => {
    const { name } = column;
    const value = row[name];
    const text =
      name in draft ? draft[name]! : isNull(value) ? null : undefined;
    const empty = text === null;
    const editable = onSave && isEditable(column);
    const error = errors[name];
    const overtaken =
      name in draft &&
      refused !== null &&
      formatValue(refused[name]) !== formatValue(value);
    const stored = isNull(value) ? "NULL" : editorText(column, value);
    const note = !onSave
      ? null
      : column.primaryKey
      ? "Primary key, cannot be changed"
      : !editable
      ? "Cannot be edited here"
      : error ??
        (overtaken
          ? `Changed meanwhile to: ${stored}`
          : name in draft
          ? `Was: ${stored}`
          : null);
    const isBoolean = columnKind(column) === "boolean";
    // A list offers NULL itself.
    const isChoice = isBoolean || !!columnValues(column);
    const shared = {
      id: `${id}-${name}`,
      className: "tsqs-input",
      "data-kind": columnKind(column),
      "data-changed": name in draft || undefined,
      "aria-invalid": error ? (true as const) : undefined,
      "aria-describedby": note ? `${id}-${name}-note` : undefined,
      disabled: saving,
      placeholder: empty ? "NULL" : undefined,
    };
    const shown = text === undefined ? editorText(column, value) : text;
    return (
      <div key={name} className="tsqs-field">
        <div className="tsqs-field-head">
          {editable ? (
            <label htmlFor={shared.id}>{name}</label>
          ) : (
            <strong id={shared.id}>{name}</strong>
          )}
          <code>{column.type}</code>
          {editable && column.nullable && !isChoice && (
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
        ) : isBoolean ? (
          <select
            {...shared}
            value={shown ?? ""}
            onChange={(event) => put(column, event.target.value || null)}
          >
            {(column.nullable || isNull(value)) && (
              <option value="">NULL</option>
            )}
            <option>true</option>
            <option>false</option>
            {/* A tinyint(1) of MySQL can hold another number. */}
            {!isNull(value) && typeof value !== "boolean" && (
              <option>{editorText(column, value)}</option>
            )}
          </select>
        ) : isLong(column, value) && !isChoice ? (
          <textarea
            {...shared}
            rows={5}
            value={shown ?? ""}
            onChange={(event) => put(column, event.target.value)}
          />
        ) : (
          <ValueField
            column={column}
            value={shown}
            nullable={column.nullable}
            onChange={(next) => put(column, next)}
            field={shared}
          />
        )}
        {note && (
          <small
            id={`${id}-${name}-note`}
            className={error || overtaken ? "tsqs-error" : "tsqs-muted"}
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
        {props.onDelete && (
          <button
            type="button"
            className="tsqs-button tsqs-ghost tsqs-icon"
            aria-label="Delete row"
            title="Delete row"
            disabled={saving}
            onClick={props.onDelete}
          >
            <Icon name="trash" />
          </button>
        )}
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
        <div className="tsqs-fields">
          {props.problem && (
            <p className="tsqs-problem" role="note">
              This row is read-only: {props.problem}
            </p>
          )}
          {columns.map(field)}
        </div>
        {onSave && (
          <PanelFooter
            failure={failure}
            status={count ? changes : "No changes"}
            question={`Discard ${changes}?`}
            leaving={props.leaving}
            saving={saving}
            disabled={!count || Object.keys(errors).length > 0}
            submit="Save row"
            onLeave={props.onLeave}
            onStay={props.onStay}
            onClose={props.onClose}
          />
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
