import { useMemo, useState } from "react";
import type { ViewerColumn, ViewerTable } from "../core/index.js";
import { Icon } from "./icons.js";

export interface TableTreeProps {
  tables: ViewerTable[];
  /** Columns loaded so far, by table. */
  columns: Record<string, ViewerColumn[] | undefined>;
  failed: Record<string, boolean | undefined>;
  current: string | null;
  onExpand: (table: string) => void;
  onOpen: (table: string, column?: string) => void;
}

export function TableTree(props: TableTreeProps) {
  const { tables, columns, failed, current, onExpand, onOpen } = props;
  const [filter, setFilter] = useState("");
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const query = filter.trim().toLowerCase();

  const visible = useMemo(
    () =>
      tables.flatMap((table) => {
        const all = columns[table.name];
        if (!query || table.name.toLowerCase().includes(query))
          return [{ table, shown: all, matched: false }];
        const hits = all?.filter((column) =>
          column.name.toLowerCase().includes(query)
        );
        return hits?.length ? [{ table, shown: hits, matched: true }] : [];
      }),
    [tables, columns, query]
  );

  const toggle = (name: string, open: boolean) => {
    if (!open) onExpand(name);
    setExpanded((state) => ({ ...state, [name]: !open }));
  };

  return (
    <nav className="tsqv-tree" aria-label="Tables">
      <div className="tsqv-tree-head">
        <div className="tsqv-tree-title">
          <strong>Tables</strong>
          <span className="tsqv-muted">
            {query ? `${visible.length} of ${tables.length}` : tables.length}
          </span>
        </div>
        <label className="tsqv-search">
          <Icon name="search" />
          <input
            className="tsqv-input"
            aria-label="Filter tables and columns"
            placeholder="Filter tables and columns"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
          />
        </label>
      </div>
      <div className="tsqv-tree-body">
        {visible.map(({ table, shown, matched }) => {
          const { name, rowCount } = table;
          // A match in the columns opens the table, unless it was closed since.
          const open = expanded[name] ?? matched;
          const list = expanded[name] ? columns[name] : shown;
          return (
            <div key={name}>
              <div
                className="tsqv-tree-row"
                data-current={name === current || undefined}
              >
                <button
                  type="button"
                  className="tsqv-button tsqv-ghost tsqv-tree-toggle"
                  aria-expanded={open}
                  aria-label={`${open ? "Hide" : "Show"} columns of ${name}`}
                  onClick={() => toggle(name, open)}
                >
                  <Icon name={open ? "down" : "right"} />
                </button>
                <button
                  type="button"
                  className="tsqv-tree-name"
                  aria-current={name === current || undefined}
                  title={name}
                  onClick={() => onOpen(name)}
                >
                  <span>{name}</span>
                  {rowCount !== undefined && (
                    <small className="tsqv-muted">
                      {rowCount.toLocaleString("en-US")}
                    </small>
                  )}
                </button>
              </div>
              {open && (
                <div className="tsqv-tree-columns">
                  {list?.map((column) => (
                    <button
                      type="button"
                      key={column.name}
                      className="tsqv-button tsqv-ghost tsqv-tree-column"
                      title={describe(column)}
                      onClick={() => onOpen(name, column.name)}
                    >
                      <span>{column.name}</span>
                      {column.primaryKey && <Icon name="key" />}
                      <code>{column.type}</code>
                    </button>
                  ))}
                  {!list && (
                    <p className="tsqv-muted">
                      {failed[name] ? "Columns could not be loaded" : "Loading…"}
                    </p>
                  )}
                </div>
              )}
            </div>
          );
        })}
        {visible.length === 0 && (
          <div className="tsqv-tree-empty">
            {query ? (
              <>
                <p>No table or column matches “{filter.trim()}”.</p>
                <button
                  type="button"
                  className="tsqv-button"
                  onClick={() => setFilter("")}
                >
                  Clear filter
                </button>
              </>
            ) : (
              <p>There are no tables here yet.</p>
            )}
          </div>
        )}
      </div>
    </nav>
  );
}

const describe = (column: ViewerColumn) =>
  [
    column.name,
    column.type,
    column.primaryKey && "primary key",
    column.nullable && "can be NULL",
  ]
    .filter(Boolean)
    .join(", ");
