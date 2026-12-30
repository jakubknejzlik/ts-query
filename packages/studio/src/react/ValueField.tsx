import {
  useState,
  type InputHTMLAttributes,
  type RefCallback,
  type SyntheticEvent,
} from "react";
import {
  columnKind,
  columnValues,
  isWhole,
  pickedDate,
  pickedTime,
  pickerValue,
  type StudioColumn,
} from "../core/index.js";
import { Icon } from "./icons.js";

type FieldAttributes = Omit<
  InputHTMLAttributes<HTMLInputElement>,
  "value" | "onChange" | "children"
> & { "data-kind"?: string; "data-changed"?: boolean };

export interface ValueFieldProps {
  column: StudioColumn;
  /** The value as text. `null` stands for NULL, `undefined` for no value. */
  value: string | null | undefined;
  /** Gets `null` only from a list, where NULL is one of the options. */
  onChange: (value: string | null) => void;
  /** Whether a list offers NULL. */
  nullable?: boolean;
  /** What a list shows as its first option, which leaves the value out. */
  unset?: { label: string; onPick: () => void };
  /** For the text field or the list, not for the controls next to it. */
  field: FieldAttributes;
  fieldRef?: RefCallback<HTMLElement>;
}

// An option cannot tell NULL from an empty text, so values get a prefix.
const optionOf = (value: string | null | undefined) =>
  value === undefined ? "unset" : value === null ? "" : `=${value}`;

/**
 * The field that suits the type of a column: a list for an enum, the numeric
 * keyboard for numbers, and a picker next to dates and times. Everything but a list
 * stays a text field, so that no digit is rounded and any exact value fits.
 */
export function ValueField(props: ValueFieldProps) {
  const { column, value, onChange, field, fieldRef } = props;
  // A value that is not in the list must not change by just being shown.
  const [initial] = useState(value);
  const values = columnValues(column);
  const kind = columnKind(column);

  if (values) {
    const { placeholder: _, readOnly, ...rest } = field;
    const extra = [initial, value].filter((item) => typeof item === "string");
    return (
      <select
        {...(rest as object)}
        ref={fieldRef}
        value={optionOf(value)}
        onChange={({ target }) => {
          // A list has no `readOnly` of its own.
          if (readOnly) return;
          if (target.value === "unset") props.unset?.onPick();
          else onChange(target.value ? target.value.slice(1) : null);
        }}
      >
        {props.unset && <option value="unset">{props.unset.label}</option>}
        {(props.nullable || value === null) && <option value="">NULL</option>}
        {[...new Set([...values, ...extra])].map((item) => (
          <option key={item} value={optionOf(item)}>
            {item === "" ? "(empty)" : item}
          </option>
        ))}
      </select>
    );
  }

  const text = value ?? "";
  if (kind === "number")
    return (
      <span className="tsqs-value-field">
        <input
          {...field}
          ref={fieldRef}
          inputMode={isWhole(column) ? "numeric" : "decimal"}
          value={text}
          onChange={({ target, nativeEvent }) => {
            const { data, inputType } = nativeEvent as InputEvent;
            const caret = target.selectionStart;
            // The numeric keyboard of many languages has no decimal point.
            if (inputType === "insertText" && data === "," && caret) {
              target.setRangeText(".", caret - 1, caret, "end");
            }
            onChange(target.value);
          }}
        />
        {!/unsigned|^u\w*int/i.test(column.type) && (
          // The numeric keyboard of a phone has no minus.
          <button
            type="button"
            className="tsqs-sign"
            tabIndex={-1}
            aria-label={`Change the sign of ${column.name}`}
            disabled={field.disabled || field.readOnly}
            onMouseDown={keepFocus}
            onClick={() =>
              onChange(
                text.startsWith("-") ? text.slice(1) : `-${text.replace("+", "")}`
              )
            }
          >
            ±
          </button>
        )}
      </span>
    );

  if (kind === "date" || kind === "datetime" || kind === "time")
    return (
      <span className="tsqs-value-field">
        <input
          {...field}
          ref={fieldRef}
          value={text}
          onChange={(event) => onChange(event.target.value)}
        />
        <span className="tsqs-date">
          <Icon name={kind === "time" ? "clock" : "calendar"} />
          {/* Invisible above the icon: a tap opens the picker of the phone. */}
          <input
            type={kind === "datetime" ? "datetime-local" : kind}
            // The text field does the same with the keyboard.
            tabIndex={-1}
            aria-label={`Pick a ${kind === "time" ? "time" : "date"} for ${
              column.name
            }`}
            disabled={field.disabled || field.readOnly}
            value={pickerValue(column, text)}
            onClick={(event) => openPicker(event.currentTarget)}
            onChange={({ target }) => {
              if (!target.value) return;
              const pick = kind === "time" ? pickedTime : pickedDate;
              onChange(pick(text, target.value));
            }}
          />
        </span>
      </span>
    );

  return (
    <input
      {...field}
      ref={fieldRef}
      value={text}
      onChange={(event) => onChange(event.target.value)}
    />
  );
}

/** Keeps the focus where it is, so that leaving a cell does not save it. */
const keepFocus = (event: SyntheticEvent) => event.preventDefault();

/** Opens the native list or calendar where the browser can. */
export function openPicker(element: HTMLInputElement | HTMLSelectElement) {
  try {
    element.showPicker?.();
  } catch {
    // The browser wants a click first; the control then opens by itself.
  }
}
