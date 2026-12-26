import { useId, useState } from "react";
import {
  columnKind,
  filterOperators,
  needsValue,
  parseFilterValue,
  type FilterOperator,
  type ViewerColumn,
  type ViewerFilter,
} from "../core/index.js";
import { operatorLabel } from "./labels.js";

export interface FilterFormProps {
  columns: ViewerColumn[];
  /** The filter to change, or the column to start a new filter on. */
  initial: Partial<ViewerFilter> & { column: string };
  onApply: (filter: ViewerFilter) => void;
  onCancel: () => void;
}

const HINTS: Record<string, string> = {
  number: "Number",
  date: "2026-12-31",
  datetime: "2026-12-31 14:30",
};

export function FilterForm(props: FilterFormProps) {
  const { columns, initial, onApply, onCancel } = props;
  const id = useId();
  const [name, setName] = useState(initial.column);
  const column = columns.find((item) => item.name === name) ?? columns[0]!;
  const operators = filterOperators(column);
  const [operator, setOperator] = useState<FilterOperator>(
    initial.operator ?? operators[0]!
  );
  const [input, setInput] = useState(String(initial.value ?? ""));
  const wantsValue = needsValue(operator);
  const value = wantsValue ? parseFilterValue(column, input) : undefined;
  const wrong = value === null && input.trim() !== "";
  const kind = columnKind(column);

  return (
    <form
      className="tsqv-form"
      aria-label="Filter"
      onSubmit={(event) => {
        event.preventDefault();
        // The form may stand inside a form of the host application.
        event.stopPropagation();
        if (value === null) return;
        onApply({
          column: column.name,
          operator,
          ...(value === undefined ? {} : { value }),
        });
      }}
    >
      <label>
        Column
        <select
          className="tsqv-input"
          value={column.name}
          onChange={(event) => {
            const next = columns.find(
              (item) => item.name === event.target.value
            )!;
            setName(next.name);
            setOperator(filterOperators(next)[0]!);
            setInput("");
          }}
        >
          {columns.map((item) => (
            <option key={item.name}>{item.name}</option>
          ))}
        </select>
      </label>
      <label>
        Condition
        <select
          className="tsqv-input"
          value={operator}
          onChange={(event) =>
            setOperator(event.target.value as FilterOperator)
          }
        >
          {operators.map((item) => (
            <option key={item} value={item}>
              {operatorLabel(column, item)}
            </option>
          ))}
        </select>
      </label>
      {wantsValue && (
        <label>
          Value
          <input
            className="tsqv-input"
            value={input}
            placeholder={HINTS[kind] ?? "Text"}
            inputMode={kind === "number" ? "decimal" : undefined}
            aria-invalid={wrong || undefined}
            aria-describedby={wrong ? `${id}-error` : undefined}
            onChange={(event) => setInput(event.target.value)}
          />
          {wrong && (
            <span id={`${id}-error`} className="tsqv-error">
              {kind === "number" ? "Enter a number" : `Use ${HINTS[kind]}`}
            </span>
          )}
        </label>
      )}
      <div className="tsqv-form-actions">
        <button
          type="button"
          className="tsqv-button tsqv-ghost"
          onClick={onCancel}
        >
          Cancel
        </button>
        <button
          type="submit"
          className="tsqv-button tsqv-primary"
          disabled={value === null}
        >
          Apply filter
        </button>
      </div>
    </form>
  );
}
