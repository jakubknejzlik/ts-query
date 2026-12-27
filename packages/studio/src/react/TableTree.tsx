import { useMemo, useState } from "react";
import type { StudioColumn, StudioTable } from "../core/index.js";
import { Icon } from "./icons.js";

export interface TableTreeProps {
  tables: StudioTable[];
  /** Columns loaded so far, by table. */
  columns: Record<string, StudioColumn[] | undefined>;
  failed: Record<string, boolean | undefined>;
  current: string | null;
  onExpand: (table: string) => void;
  onOpen: (table: string, column?: string) => void;
  /** Absent when tables cannot be created. */
  onCreate?: () => void;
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
    <nav className="tsqs-tree" aria-label="Tables">
      <div className="tsqs-tree-head">
        <div className="tsqs-tree-title">
          <strong>Tables</strong>
          <span className="tsqs-muted">
            {query ? `${visible.length} of ${tables.length}` : tables.length}
          </span>
          {props.onCreate && (
            <button
              type="button"
              className="tsqs-button tsqs-ghost tsqs-icon"
              aria-label="New table"
              title="New table"
              onClick={props.onCreate}
            >
              <Icon name="plus" />
            </button>
          )}
        </div>
        <label className="tsqs-search">
          <Icon name="search" />
          <input
            className="tsqs-input"
            aria-label="Filter tables and columns"
            placeholder="Filter tables and columns"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
          />
        </label>
      </div>
      <div className="tsqs-tree-body">
        {visible.map(({ table, shown, matched }) => {
          const { name, rowCount } = table;
          // A match in the columns opens the table, unless it was closed since.
          const open = expanded[name] ?? matched;
          const list = expanded[name] ? columns[name] : shown;
          return (
            <div key={name}>
              <div
                className="tsqs-tree-row"
                data-current={name === current || undefined}
              >
                <button
                  type="button"
                  className="tsqs-button tsqs-ghost tsqs-tree-toggle"
                  aria-expanded={open}
                  aria-label={`${open ? "Hide" : "Show"} columns of ${name}`}
                  onClick={() => toggle(name, open)}
                >
                  <Icon name={open ? "down" : "right"} />
                </button>
                <button
                  type="button"
                  className="tsqs-tree-name"
                  aria-current={name === current || undefined}
                  title={name}
                  onClick={() => onOpen(name)}
                >
                  <span>{name}</span>
                  {rowCount !== undefined && (
                    <small className="tsqs-muted">
                      {rowCount.toLocaleString("en-US")}
                    </small>
                  )}
                </button>
              </div>
              {open && (
                <div className="tsqs-tree-columns">
                  {list?.map((column) => (
                    <button
                      type="button"
                      key={column.name}
                      className="tsqs-button tsqs-ghost tsqs-tree-column"
                      title={describe(column)}
                      onClick={() => onOpen(name, column.name)}
                    >
                      <span>{column.name}</span>
                      {column.primaryKey && <Icon name="key" />}
                      <code>{column.type}</code>
                    </button>
                  ))}
                  {!list && (
                    <p className="tsqs-muted">
                      {failed[name] ? "Columns could not be loaded" : "Loading…"}
                    </p>
                  )}
                </div>
              )}
            </div>
          );
        })}
        {visible.length === 0 && (
          <div className="tsqs-tree-empty">
            {query ? (
              <>
                <p>No table or column matches “{filter.trim()}”.</p>
                <button
                  type="button"
                  className="tsqs-button"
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

const describe = (column: StudioColumn) =>
  [
    column.name,
    column.type,
    column.primaryKey && "primary key",
    column.nullable && "can be NULL",
  ]
    .filter(Boolean)
    .join(", ");
