import { useEffect, useRef } from "react";
import {
  columnKind,
  formatValue,
  isSortable,
  type ViewerColumn,
  type ViewerFilter,
  type ViewerRow,
  type ViewerSort,
} from "../core/index.js";
import { Icon } from "./icons.js";

export interface RowsGridProps {
  columns: ViewerColumn[];
  rows: ViewerRow[];
  sort: ViewerSort | null;
  filters: ViewerFilter[];
  busy: boolean;
  openRow: number | null;
  /** Column to bring into view, set by a click in the table list. */
  focusColumn: string | null;
  onSort: (sort: ViewerSort | null) => void;
  onFilter: (column: string) => void;
  onOpenRow: (index: number) => void;
}

const nextSort = (
  column: string,
  sort: ViewerSort | null
): ViewerSort | null => {
  if (sort?.column !== column) return { column, direction: "asc" };
  return sort.direction === "asc" ? { column, direction: "desc" } : null;
};

const SORT_HINT = {
  none: "Sort ascending",
  asc: "Sort descending",
  desc: "Clear sorting",
};

export function RowsGrid(props: RowsGridProps) {
  const { columns, rows, sort, filters, openRow, focusColumn } = props;
  const focused = useRef<HTMLTableCellElement>(null);
  useEffect(() => {
    focused.current?.scrollIntoView?.({ block: "nearest", inline: "center" });
  }, [focusColumn]);

  return (
    <table className="tsqv-table" aria-busy={props.busy}>
      <thead>
        <tr>
          <th scope="col" aria-label="Row actions" />
          {columns.map((column) => {
            const { name } = column;
            const kind = columnKind(column);
            const direction = sort?.column === name ? sort.direction : "none";
            return (
              <th
                key={name}
                scope="col"
                ref={name === focusColumn ? focused : undefined}
                data-kind={kind}
                data-focused={name === focusColumn || undefined}
                aria-sort={
                  direction === "none"
                    ? undefined
                    : direction === "asc"
                      ? "ascending"
                      : "descending"
                }
              >
                <div className="tsqv-head">
                  <button
                    type="button"
                    className="tsqv-head-sort"
                    disabled={!isSortable(column)}
                    title={isSortable(column) ? SORT_HINT[direction] : undefined}
                    onClick={() => props.onSort(nextSort(name, sort))}
                  >
                    <span>
                      {name}
                      {direction !== "none" && <Icon name={direction} />}
                    </span>
                    <code>{column.type}</code>
                  </button>
                  <button
                    type="button"
                    className="tsqv-button tsqv-ghost tsqv-head-filter"
                    aria-label={`Filter by ${name}`}
                    title={`Filter by ${name}`}
                    data-active={
                      filters.some((filter) => filter.column === name) ||
                      undefined
                    }
                    onClick={() => props.onFilter(name)}
                  >
                    <Icon name="filter" />
                  </button>
                </div>
              </th>
            );
          })}
        </tr>
      </thead>
      <tbody>
        {rows.map((row, index) => (
          <tr key={index} data-open={index === openRow || undefined}>
            <td>
              <button
                type="button"
                className="tsqv-button tsqv-ghost tsqv-row-open"
                aria-label={`Open row ${index + 1}`}
                title="Open row"
                onClick={() => props.onOpenRow(index)}
              >
                <Icon name="open" />
              </button>
            </td>
            {columns.map((column) => {
              const value = row[column.name];
              const text = formatValue(value);
              return (
                <td
                  key={column.name}
                  data-kind={columnKind(column)}
                  data-null={value === null || value === undefined || undefined}
                  title={text}
                  onDoubleClick={() => props.onOpenRow(index)}
                >
                  {/* A cell shows about 40 characters; the row panel has all. */}
                  <span>{text.length > 300 ? text.slice(0, 300) : text}</span>
                </td>
              );
            })}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
