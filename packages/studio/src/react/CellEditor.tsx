import { useEffect, useRef, useState } from "react";
import {
  columnKind,
  columnValues,
  parseCellValue,
  valueText,
  type StudioColumn,
  type StudioRow,
} from "../core/index.js";
import { ValueField, openPicker } from "./ValueField.js";
import type { SaveRow } from "./useRowWrites.js";

export interface CellEditorProps {
  column: StudioColumn;
  row: StudioRow;
  /** Shows the hint above the cell, for the last rows. */
  above: boolean;
  onSave: SaveRow;
  onClose: () => void;
  /** The cell went away before the typed value could be saved. */
  onLost: (row: StudioRow, set: StudioRow, reason: string) => void;
}

/**
 * Edits one cell. Enter or leaving the cell saves, Escape cancels. A boolean or
 * a value of an enum is picked instead of typed, and the pick saves it.
 */
export function CellEditor(props: CellEditorProps) {
  const { column } = props;
  // The row may load again meanwhile; the change is based on what was shown.
  const [row] = useState(props.row);
  const isListed = !!columnValues(column) && columnKind(column) !== "boolean";
  const wasNull = row[column.name] === null || row[column.name] === undefined;
  // Only a list tells NULL from an empty text.
  const initial =
    isListed && wasNull ? null : valueText(column, row[column.name]);
  const [text, setText] = useState(initial);
  // Arrow keys and letters step through a closed list, which is not a pick yet.
  const stepping = useRef(false);
  const [error, setError] = useState<string | null>(null);
  // Tells a value that was sent and refused from one that does not fit.
  const [refused, setRefused] = useState(false);
  const [saving, setSaving] = useState(false);
  const busy = useRef(false);
  // The text field, or the button of the value to start from.
  const start = useRef<HTMLElement>(null);
  const editor = useRef<HTMLDivElement>(null);
  const mounted = useRef(false);
  const lose = () =>
    props.onLost(
      row,
      { [column.name]: text },
      error ?? "the row is no longer shown."
    );
  const unsaved = useRef<(() => void) | null>(null);
  useEffect(() => {
    unsaved.current = text === initial ? null : lose;
  });

  useEffect(() => {
    mounted.current = true;
    start.current?.focus();
    if (start.current instanceof HTMLInputElement) start.current.select();
    if (start.current instanceof HTMLSelectElement) openPicker(start.current);
    return () => {
      mounted.current = false;
      // While a save is running, its answer decides.
      if (!busy.current) unsaved.current?.();
    };
  }, []);

  const close = () => {
    busy.current = true;
    // Focus would fall back to the page when the input goes away.
    if (editor.current?.contains(document.activeElement))
      editor.current
        .closest("tr")
        ?.querySelector("button")
        ?.focus({ preventScroll: true });
    props.onClose();
  };

  const write = async (value: unknown) => {
    busy.current = true;
    setSaving(true);
    const failed = await props.onSave(row, { [column.name]: value });
    if (!failed) return close();
    if (!mounted.current)
      return props.onLost(row, { [column.name]: value }, failed);
    busy.current = false;
    setSaving(false);
    setError(failed);
    setRefused(true);
  };

  const commit = (value = text) => {
    if (busy.current) return;
    if (value === initial) return close();
    if (value === null) return void write(null);
    const parsed = parseCellValue(column, value);
    if (parsed.error !== undefined) {
      setError(parsed.error);
      setRefused(false);
    } else void write(parsed.value);
  };

  const hint = `${column.name}-hint`;
  if (columnKind(column) === "boolean") {
    const choices = [true, false, ...(column.nullable ? [null] : [])];
    const pick = (value: boolean | null) => {
      if (busy.current) return;
      const picked = value === null ? "" : String(value);
      setText(picked);
      setError(null);
      if (picked === initial) close();
      else void write(value);
    };
    const first = Math.max(
      0,
      choices.findIndex((value) => valueText(column, value) === initial)
    );
    return (
      <div
        ref={editor}
        className="tsqs-cell-editor tsqs-choices"
        role="group"
        aria-label={`Edit ${column.name}`}
        onKeyDown={(event) => {
          if (event.key === "Escape" && !busy.current) close();
          const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
          if (!step) return;
          event.preventDefault();
          const all = [...event.currentTarget.querySelectorAll("button")];
          const at = all.indexOf(event.target as HTMLButtonElement);
          all[(at + step + all.length) % all.length]?.focus();
        }}
        onBlur={(event) => {
          const left = !event.currentTarget.contains(event.relatedTarget);
          // Switching to another window keeps the element active.
          if (left && document.activeElement !== event.target)
            if (!busy.current && !error) close();
        }}
      >
        {choices.map((value, index) => (
          <button
            key={String(value)}
            ref={(button) => {
              if (index === first) start.current = button;
            }}
            type="button"
            aria-pressed={text === valueText(column, value)}
            aria-disabled={saving || undefined}
            // Safari does not focus a pressed button, which would close the cell.
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => pick(value)}
          >
            {value === null ? "NULL" : String(value)}
          </button>
        ))}
        {(error || saving) && (
          <div className="tsqs-cell-hint" data-above={props.above || undefined}>
            <span role="status" className={error ? "tsqs-error" : ""}>
              {error ? `Not saved: ${error}` : "Saving…"}
            </span>
          </div>
        )}
      </div>
    );
  }
  return (
    <div
      ref={editor}
      className="tsqs-cell-editor"
      onPointerDown={() => {
        stepping.current = false;
      }}
      onKeyDown={(event) => {
        // Enter that confirms an input method's suggestion is not a save.
        if (event.key === "Enter" && !event.nativeEvent.isComposing) {
          // The focus moves on, and Enter would press the button it lands on.
          event.preventDefault();
          commit();
        }
        if (event.key === "Escape" && !busy.current) close();
        // A space opens the list.
        stepping.current = event.key !== " ";
      }}
      onBlur={(event) => {
        const left = !event.currentTarget.contains(event.relatedTarget);
        // Switching to another window keeps the element active.
        if (left && document.activeElement !== event.target) commit();
      }}
    >
      <ValueField
        column={column}
        value={text}
        nullable={column.nullable}
        onChange={(next) => {
          setText(next);
          setError(null);
          if (isListed && !stepping.current) commit(next);
        }}
        fieldRef={(field) => {
          start.current = field;
        }}
        field={{
          "aria-label": `Edit ${column.name}`,
          "aria-describedby": hint,
          "aria-invalid": error ? true : undefined,
          readOnly: saving,
        }}
      />
      <div className="tsqs-cell-hint" data-above={props.above || undefined}>
        <span id={hint} role="status" className={error ? "tsqs-error" : ""}>
          {error
            ? `${refused ? "Not saved: " : ""}${error}`
            : saving
            ? "Saving…"
            : "Enter saves, Esc cancels"}
        </span>
        {column.nullable && !isListed && !saving && (
          <button
            type="button"
            className="tsqs-button"
            tabIndex={-1}
            // Keeps the focus in the input, so leaving it does not save first.
            onMouseDown={(event) => event.preventDefault()}
            onClick={() =>
              row[column.name] === null ? close() : void write(null)
            }
          >
            Set NULL
          </button>
        )}
      </div>
    </div>
  );
}
