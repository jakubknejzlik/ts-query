import {
  columnKind,
  formatValue,
  type ViewerColumn,
  type ViewerRow,
} from "../core/index.js";
import { Icon } from "./icons.js";

export interface RowPanelProps {
  table: string;
  columns: ViewerColumn[];
  row: ViewerRow;
  onClose: () => void;
}

function fullValue(column: ViewerColumn, value: unknown): string {
  if (value === null || value === undefined || columnKind(column) !== "json")
    return formatValue(value);
  try {
    const parsed: unknown = typeof value === "string" ? JSON.parse(value) : value;
    return JSON.stringify(parsed, null, 2);
  } catch {
    return formatValue(value);
  }
}

export function RowPanel({ table, columns, row, onClose }: RowPanelProps) {
  const key = columns.filter((column) => column.primaryKey);
  const title = key.length
    ? key.map((column) => formatValue(row[column.name])).join(", ")
    : "row";
  return (
    <aside className="tsqv-panel" aria-label="Row">
      <header>
        <h2>
          {table} {title}
        </h2>
        <button
          type="button"
          className="tsqv-button tsqv-ghost tsqv-icon"
          aria-label="Close row"
          onClick={onClose}
        >
          <Icon name="close" />
        </button>
      </header>
      <dl>
        {columns.map((column) => {
          const value = row[column.name];
          return (
            <div key={column.name}>
              <dt>
                {column.name} <code>{column.type}</code>
              </dt>
              <dd
                data-kind={columnKind(column)}
                data-null={value === null || value === undefined || undefined}
              >
                {fullValue(column, value)}
              </dd>
            </div>
          );
        })}
      </dl>
    </aside>
  );
}
