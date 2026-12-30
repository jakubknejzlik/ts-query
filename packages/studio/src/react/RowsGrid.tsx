import { useEffect, useRef, useState } from "react";
import {
  columnKind,
  formatValue,
  isEditable,
  isSortable,
  rowProblem,
  type StudioColumn,
  type StudioFilter,
  type StudioRow,
  type StudioSort,
} from "../core/index.js";
import { CellEditor, type CellEditorProps } from "./CellEditor.js";
import { Icon } from "./icons.js";
import type { SaveRow } from "./useRowWrites.js";

export interface RowsGridProps {
  /** Every column of the table. */
  columns: StudioColumn[];
  hidden: string[];
  rows: StudioRow[];
  sort: StudioSort | null;
  filters: StudioFilter[];
  busy: boolean;
  openRow: StudioRow | null;
  /** Column to bring into view, set by a click in the table list. */
  focusColumn: string | null;
  onSort: (sort: StudioSort | null) => void;
  onFilter: (column: string) => void;
  onOpenRow: (row: StudioRow) => void;
  /** Absent when the rows cannot be edited. */
  onSave?: SaveRow;
  onLost: CellEditorProps["onLost"];
  /** Keys of the selected rows, see `rowKey`. */
  selected: ReadonlySet<string>;
  onSelect: (keys: string[], selected: boolean) => void;
  /** Absent when the rows cannot be deleted. Then none can be selected. */
  onDelete?: (row: StudioRow) => void;
}

/** The primary key as text, or `null` when it does not identify the row. */
export function rowKey(columns: StudioColumn[], row: StudioRow) {
  const key = columns.filter((column) => column.primaryKey);
  return key.length && !rowProblem(columns, row)
    ? JSON.stringify(key.map((column) => formatValue(row[column.name])))
    : null;
}

/** Long and multi-line values need the room of the form. */
const fitsCell = (column: StudioColumn, value: unknown) =>
  columnKind(column) !== "json" && !/[\r\n]|.{200}/.test(formatValue(value));

const nextSort = (
  column: string,
  sort: StudioSort | null
): StudioSort | null => {
  if (sort?.column !== column) return { column, direction: "asc" };
  return sort.direction === "asc" ? { column, direction: "desc" } : null;
};

const SORT_HINT = {
  none: "Sort ascending",
  asc: "Sort descending",
  desc: "Clear sorting",
};

export function RowsGrid(props: RowsGridProps) {
  const { rows, sort, filters, openRow, focusColumn } = props;
  const columns = props.columns.filter(
    ({ name }) => !props.hidden.includes(name)
  );
  const openKey = openRow && rowKey(props.columns, openRow);
  // A cell that is still saving, or was refused, stays open next to a new one.
  const [editing, setEditing] = useState<{ row: string; column: string }[]>([]);
  const isEditing = (row: string | null, column: string) =>
    editing.some((cell) => cell.row === row && cell.column === column);
  useEffect(() => {
    // Without this a cell would open again when the user comes back to its page.
    const keys = new Set(rows.map((row) => rowKey(props.columns, row)));
    setEditing((cells) => {
      const left = cells.filter(
        (cell) => keys.has(cell.row) && !props.hidden.includes(cell.column)
      );
      return left.length === cells.length ? cells : left;
    });
  }, [rows, props.columns, props.hidden]);
  const { selected, onSelect, onDelete } = props;
  const keys = rows
    .map((row) => rowKey(props.columns, row))
    .filter((key) => key !== null);
  const count = keys.filter((key) => selected.has(key)).length;
  const lastSelected = useRef<string | null>(null);
  /** With Shift, everything from the last clicked row gets the same state. */
  const select = (key: string, on: boolean, range: boolean) => {
    const from = range ? keys.indexOf(lastSelected.current ?? "") : -1;
    const to = keys.indexOf(key);
    onSelect(
      from < 0 ? [key] : keys.slice(Math.min(from, to), Math.max(from, to) + 1),
      on
    );
    lastSelected.current = key;
  };
  const focused = useRef<HTMLTableCellElement>(null);
  useEffect(() => {
    focused.current?.scrollIntoView?.({ block: "nearest", inline: "center" });
  }, [focusColumn]);

  return (
    <table className="tsqs-table" aria-busy={props.busy}>
      <thead>
        <tr>
          {onDelete && (
            <th scope="col" className="tsqs-row-select" aria-label="Selection">
              {keys.length > 0 && (
                <label>
                  <input
                    type="checkbox"
                    aria-label="Select all rows on this page"
                    title="Select all rows on this page"
                    checked={count === keys.length}
                    ref={(input) => {
                      if (input)
                        input.indeterminate = count > 0 && count < keys.length;
                    }}
                    onChange={(event) => onSelect(keys, event.target.checked)}
                  />
                </label>
              )}
            </th>
          )}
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
                <div className="tsqs-head">
                  <button
                    type="button"
                    className="tsqs-head-sort"
                    disabled={!isSortable(column)}
                    title={
                      isSortable(column) ? SORT_HINT[direction] : undefined
                    }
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
                    className="tsqs-button tsqs-ghost tsqs-head-filter"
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
          <th
            scope="col"
            className="tsqs-row-actions"
            aria-label="Row actions"
          />
        </tr>
      </thead>
      <tbody>
        {rows.map((row, index) => {
          const key = rowKey(props.columns, row);
          const open = row === openRow || (key !== null && key === openKey);
          const onSave = key === null ? undefined : props.onSave;
          const action = onSave ? "Edit row" : "Open row";
          return (
            <tr
              key={key ?? index}
              data-open={open || undefined}
              data-selected={(key !== null && selected.has(key)) || undefined}
            >
              {onDelete && (
                <td className="tsqs-row-select">
                  <label>
                    <input
                      type="checkbox"
                      aria-label={`Select row ${index + 1}`}
                      disabled={key === null}
                      checked={key !== null && selected.has(key)}
                      onChange={(event) =>
                        select(
                          key!,
                          event.target.checked,
                          (event.nativeEvent as MouseEvent).shiftKey
                        )
                      }
                    />
                  </label>
                </td>
              )}
              {columns.map((column) => {
                const value = row[column.name];
                const text = formatValue(value);
                if (onSave && isEditing(key, column.name))
                  return (
                    <td key={column.name} data-kind={columnKind(column)}>
                      <CellEditor
                        column={column}
                        row={row}
                        above={index > 1 && index >= rows.length - 2}
                        onSave={onSave}
                        onClose={() =>
                          setEditing((cells) =>
                            cells.filter(
                              (cell) =>
                                cell.row !== key || cell.column !== column.name
                            )
                          )
                        }
                        onLost={props.onLost}
                      />
                    </td>
                  );
                return (
                  <td
                    key={column.name}
                    data-kind={columnKind(column)}
                    data-null={
                      value === null || value === undefined || undefined
                    }
                    // Only a value that is cut off needs to be shown in full.
                    onMouseEnter={({ currentTarget: cell }) => {
                      const shown = cell.firstElementChild!;
                      if (
                        text.length > 300 ||
                        shown.scrollWidth > shown.clientWidth
                      )
                        cell.title = text;
                      else cell.removeAttribute("title");
                    }}
                    onDoubleClick={({ currentTarget }) => {
                      if (
                        onSave &&
                        key !== null &&
                        isEditable(column) &&
                        fitsCell(column, value)
                      )
                        return setEditing((cells) => [
                          ...cells,
                          { row: key, column: column.name },
                        ]);
                      // The focus comes back here when the panel closes.
                      currentTarget.parentElement
                        ?.querySelector<HTMLElement>(".tsqs-row-actions button")
                        ?.focus({ preventScroll: true });
                      props.onOpenRow(row);
                    }}
                  >
                    {/* A cell shows about 40 characters; the row panel has all. */}
                    <span>{text.length > 300 ? text.slice(0, 300) : text}</span>
                  </td>
                );
              })}
              <td className="tsqs-row-actions">
                <div>
                  <button
                    type="button"
                    className="tsqs-button tsqs-ghost"
                    aria-label={`${action} ${index + 1}`}
                    title={action}
                    onClick={() => props.onOpenRow(row)}
                  >
                    <Icon name={onSave ? "edit" : "open"} />
                  </button>
                  {onDelete && (
                    <button
                      type="button"
                      className="tsqs-button tsqs-ghost tsqs-row-delete"
                      aria-label={`Delete row ${index + 1}`}
                      title="Delete row"
                      disabled={key === null}
                      onClick={() => onDelete(row)}
                    >
                      <Icon name="trash" />
                    </button>
                  )}
                </div>
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
