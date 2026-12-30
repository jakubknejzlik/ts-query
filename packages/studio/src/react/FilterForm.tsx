import { useId, useState } from "react";
import {
  columnKind,
  columnValues,
  filterOperators,
  needsValue,
  parseFilterValue,
  type FilterOperator,
  type StudioColumn,
  type StudioFilter,
} from "../core/index.js";
import { operatorLabel } from "./labels.js";
import { ValueField } from "./ValueField.js";

export interface FilterFormProps {
  columns: StudioColumn[];
  /** The filter to change, or the column to start a new filter on. */
  initial: Partial<StudioFilter> & { column: string };
  onApply: (filter: StudioFilter) => void;
  onCancel: () => void;
}

/** Whether the value is picked from the list of an enum. */
const isListed = (column: StudioColumn, operator: FilterOperator) =>
  !!columnValues(column) && operator !== "contains" && operator !== "startsWith";

/** The value to start from: a list always has one selected. */
const startValue = (column: StudioColumn, operator: FilterOperator) =>
  isListed(column, operator) ? columnValues(column)![0]! : "";

const HINTS: Record<string, string> = {
  number: "Number",
  date: "2026-12-31",
  datetime: "2026-12-31 14:30",
  time: "14:30",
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
  const [input, setInput] = useState(
    String(initial.value ?? startValue(column, operator))
  );
  const wantsValue = needsValue(operator);
  const value = wantsValue ? parseFilterValue(column, input) : undefined;
  const wrong = value === null && input.trim() !== "";
  const kind = columnKind(column);

  return (
    <form
      className="tsqs-form"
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
          className="tsqs-input"
          value={column.name}
          onChange={(event) => {
            const next = columns.find(
              (item) => item.name === event.target.value
            )!;
            setName(next.name);
            const first = filterOperators(next)[0]!;
            setOperator(first);
            setInput(startValue(next, first));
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
          className="tsqs-input"
          value={operator}
          onChange={(event) => {
            const next = event.target.value as FilterOperator;
            setOperator(next);
            // A part of a text is not one of the values.
            if (isListed(column, next) && !columnValues(column)!.includes(input))
              setInput(startValue(column, next));
          }}
        >
          {operators.map((item) => (
            <option key={item} value={item}>
              {operatorLabel(column, item)}
            </option>
          ))}
        </select>
      </label>
      {wantsValue && (
        <div className="tsqs-form-value">
          <label htmlFor={`${id}-value`}>Value</label>
          <ValueField
            // Another column starts with its own list.
            key={column.name}
            column={isListed(column, operator) ? column : { ...column, values: [] }}
            value={input}
            onChange={(next) => setInput(next ?? "")}
            field={{
              id: `${id}-value`,
              className: "tsqs-input",
              placeholder: HINTS[kind] ?? "Text",
              "aria-invalid": wrong || undefined,
              "aria-describedby": wrong ? `${id}-error` : undefined,
            }}
          />
          {wrong && (
            <span id={`${id}-error`} className="tsqs-error">
              {kind === "number" ? "Enter a number" : `Use ${HINTS[kind]}`}
            </span>
          )}
        </div>
      )}
      <div className="tsqs-form-actions">
        <button
          type="button"
          className="tsqs-button tsqs-ghost"
          onClick={onCancel}
        >
          Cancel
        </button>
        <button
          type="submit"
          className="tsqs-button tsqs-primary"
          disabled={value === null}
        >
          Apply filter
        </button>
      </div>
    </form>
  );
}
