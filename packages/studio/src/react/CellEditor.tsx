import { useEffect, useRef, useState } from "react";
import {
  parseCellValue,
  valueText,
  type StudioColumn,
  type StudioRow,
} from "../core/index.js";
import type { SaveRow } from "./useRowWrites.js";

export interface CellEditorProps {
  column: StudioColumn;
  row: StudioRow;
  /** Shows the hint above the cell, for the last rows. */
  above: boolean;
  onSave: SaveRow;
  onClose: () => void;
}

/** Edits one cell. Enter or leaving the cell saves, Escape cancels. */
export function CellEditor(props: CellEditorProps) {
  const { column } = props;
  // The row may load again meanwhile; the change is based on what was shown.
  const [row] = useState(props.row);
  const initial = valueText(column, row[column.name]);
  const [text, setText] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const busy = useRef(false);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);

  const close = () => {
    busy.current = true;
    // Focus would fall back to the page when the input goes away.
    if (document.activeElement === input.current)
      input.current
        ?.closest("tr")
        ?.querySelector("button")
        ?.focus({ preventScroll: true });
    props.onClose();
  };

  const write = async (value: unknown) => {
    busy.current = true;
    setSaving(true);
    const failed = await props.onSave(row, { [column.name]: value });
    if (!failed) return close();
    busy.current = false;
    setSaving(false);
    setError(failed);
  };

  const commit = () => {
    if (busy.current) return;
    if (text === initial) return close();
    const parsed = parseCellValue(column, text);
    if (parsed.error !== undefined) setError(parsed.error);
    else void write(parsed.value);
  };

  const hint = `${column.name}-hint`;
  return (
    <div className="tsqs-cell-editor">
      <input
        ref={input}
        aria-label={`Edit ${column.name}`}
        aria-describedby={hint}
        aria-invalid={error ? true : undefined}
        value={text}
        readOnly={saving}
        onChange={(event) => {
          setText(event.target.value);
          setError(null);
        }}
        onKeyDown={(event) => {
          // Enter that confirms an input method's suggestion is not a save.
          if (event.key === "Enter" && !event.nativeEvent.isComposing) {
            // The focus moves on, and Enter would press the button it lands on.
            event.preventDefault();
            commit();
          }
          if (event.key === "Escape" && !busy.current) close();
        }}
        onBlur={(event) => {
          // Switching to another window keeps the element active.
          if (document.activeElement !== event.target) commit();
        }}
      />
      <div className="tsqs-cell-hint" data-above={props.above || undefined}>
        <span id={hint} role="status" className={error ? "tsqs-error" : ""}>
          {error ?? (saving ? "Saving…" : "Enter saves, Esc cancels")}
        </span>
        {column.nullable && !saving && (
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
