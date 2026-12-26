import * as Popover from "@radix-ui/react-popover";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  AccessDeniedError,
  buildRowsRequest,
  collectRows,
  createSource,
  DEFAULT_MAX_LIMIT,
  readBooleans,
  toCsv,
  type DataAdapter,
  type RowsRequest,
  type Source,
  type ViewerColumn,
  type ViewerFilter,
  type ViewerRow,
  type ViewerSort,
} from "../core/index.js";
import { FilterForm } from "./FilterForm.js";
import { Icon } from "./icons.js";
import { filterLabel } from "./labels.js";
import { RowPanel } from "./RowPanel.js";
import { RowsGrid, rowKey } from "./RowsGrid.js";
import { TableTree } from "./TableTree.js";
import { useAsync } from "./useAsync.js";
import { useRowWrites, type SaveRow } from "./useRowWrites.js";

export interface DataViewerProps {
  /** Keep the same object between renders: a new one loads everything again. */
  adapter: DataAdapter;
  /** Table to open first. */
  defaultTable?: string;
  /** Hides the controls for editing. The API still has to refuse changes. */
  readOnly?: boolean;
  onTableChange?: (table: string) => void;
  theme?: "light" | "dark";
  density?: "compact" | "comfortable";
  /** Most rows one CSV export may hold. Defaults to 10,000. */
  exportMaxRows?: number;
  className?: string;
}

const PAGE_SIZES = [25, 50, 100];
const SEARCH_DELAY = 300;
/** Below this width the viewer shows one pane at a time. */
const NARROW = 720;

interface TableView {
  filters: ViewerFilter[];
  sort: ViewerSort | null;
  page: number;
  hidden: string[];
}
const EMPTY_VIEW: TableView = { filters: [], sort: null, page: 0, hidden: [] };

export function DataViewer(props: DataViewerProps) {
  const { adapter, onTableChange, theme = "light", density = "compact" } = props;
  // A new adapter is a new source, so nothing of the old one may stay.
  const ids = useRef(new WeakMap<DataAdapter, number>());
  const count = useRef(0);
  if (!ids.current.has(adapter)) ids.current.set(adapter, ++count.current);
  return (
    <Viewer
      key={ids.current.get(adapter)}
      {...props}
      theme={theme}
      density={density}
      onTableChange={onTableChange}
    />
  );
}

function Viewer(props: DataViewerProps) {
  const { adapter, defaultTable, onTableChange, exportMaxRows = 10_000 } = props;
  const source = useMemo(() => createSource(adapter), [adapter]);
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  const narrow = useNarrow(root);
  const [showTables, setShowTables] = useState(defaultTable === undefined);

  const [table, setTable] = useState<string | null>(defaultTable ?? null);
  const [view, setView] = useState(EMPTY_VIEW);
  const [pageSize, setPageSize] = useState(PAGE_SIZES[0]!);
  const [searchInput, setSearchInput] = useState("");
  const search = useDebounced(searchInput, SEARCH_DELAY);
  // The row as it was opened. It stays when the rows behind it load again.
  const [openRow, setOpenRow] = useState<ViewerRow | null>(null);
  const [opened, setOpened] = useState(0);
  const [dirty, setDirty] = useState(false);
  const [leaving, setLeaving] = useState<{ then: () => void } | null>(null);
  const [focusColumn, setFocusColumn] = useState<string | null>(null);
  const [editing, setEditing] = useState<{
    index: number | null;
    initial: Partial<ViewerFilter> & { column: string };
  } | null>(null);

  const tables = useAsync("tables", (signal) => source.listTables({ signal }));
  const schema = useColumns(source);
  const listing = tables.data?.find((item) => item.name === table);
  const listed = listing?.columns;
  const columns = table === null ? undefined : (listed ?? schema.columns[table]);
  const loadColumns = schema.load;
  useEffect(() => {
    if (table !== null && !listed && tables.data) loadColumns(table);
  }, [table, listed, tables.data, loadColumns]);

  const known = useMemo(() => {
    const all = { ...schema.columns };
    for (const item of tables.data ?? [])
      if (item.columns) all[item.name] = item.columns;
    return all;
  }, [schema.columns, tables.data]);

  const maxLimit = source.maxLimit ?? DEFAULT_MAX_LIMIT;
  const size = Math.min(pageSize, maxLimit - 1);
  const request = useMemo(
    () =>
      table !== null && columns
        ? buildRowsRequest(
            {
              table,
              filters: view.filters,
              sort: view.sort,
              page: view.page,
              search,
              pageSize: size,
            },
            columns
          )
        : null,
    [table, columns, view.filters, view.sort, view.page, search, size]
  );
  const answer = useAsync(request && JSON.stringify(request), async (signal) => ({
    table: request!.table,
    rows: readBooleans(
      columns!,
      await source.selectRows(request!, { signal })
    ),
  }));
  // Rows of the previous table must not appear under the columns of this one.
  const loaded = answer.data?.table === table ? answer.data.rows : undefined;
  const rows = loaded?.slice(0, size);
  const hasNext = (loaded?.length ?? 0) > size;

  const showRow = (row: ViewerRow | null) => {
    setOpenRow(row);
    setOpened((count) => count + 1);
    setDirty(false);
    setLeaving(null);
  };
  /** Asks first when the row panel holds changes that were not saved. */
  const guard = (then: () => void) => (dirty ? setLeaving({ then }) : then());

  const writes = useRowWrites(source, (update, written) => {
    if (answer.data?.table !== update.table || !columns) return;
    // Shows the new values at once; the answer then brings what was stored.
    if (written)
      answer.patch((data) => ({
        ...data,
        rows: data.rows.map((item) =>
          rowKey(columns, item) === rowKey(columns, update.key)
            ? { ...item, ...update.set }
            : item
        ),
      }));
    answer.reload();
  });
  const canWrite = !props.readOnly && !listing?.readOnly;
  const hasKey = columns?.some((column) => column.primaryKey);
  const save: SaveRow | undefined =
    canWrite && hasKey
      ? (row, set) => writes.save(table!, columns!, row, set)
      : undefined;

  // Until something is typed, the panel follows the rows behind it.
  const openKey = openRow && columns && rowKey(columns, openRow);
  const panelRow =
    (!dirty &&
      openKey &&
      rows?.find((item) => rowKey(columns!, item) === openKey)) ||
    openRow;

  const change = (patch: Partial<TableView>) => {
    setView((current) => ({ ...current, page: 0, ...patch }));
    if (!dirty) showRow(null);
  };
  const clear = () => {
    setSearchInput("");
    change({ filters: [] });
  };

  const open = (name: string, column?: string) =>
    name === table ? show(name, column) : guard(() => show(name, column));
  const show = (name: string, column?: string) => {
    setShowTables(false);
    setFocusColumn(column ?? null);
    if (name === table) {
      if (column)
        setView((current) => ({
          ...current,
          hidden: current.hidden.filter((item) => item !== column),
        }));
      return;
    }
    setTable(name);
    setView(EMPTY_VIEW);
    setSearchInput("");
    showRow(null);
    setEditing(null);
    exporter.dismiss();
    onTableChange?.(name);
  };

  const editFilter = (index: number | null, column: string) =>
    setEditing({
      index,
      initial: index === null ? { column } : view.filters[index]!,
    });
  const applyFilter = (filter: ViewerFilter) => {
    const index = editing?.index ?? null;
    change({
      filters:
        index === null
          ? [...view.filters, filter]
          : view.filters.map((item, at) => (at === index ? filter : item)),
    });
    setEditing(null);
  };

  const exporter = useExport(source, exportMaxRows);
  const narrowed = view.filters.length > 0 || search.trim() !== "";
  const shown = columns?.filter((column) => !view.hidden.includes(column.name));
  const schemaFailed = table !== null && !columns && schema.errors[table];
  const error = schemaFailed || answer.error;

  const treePane = !narrow || showTables || table === null;
  const rowsPane = !narrow || (!treePane && !openRow);

  let body: ReactNode;
  if (error) {
    const denied = error instanceof AccessDeniedError;
    body = (
      <Message
        title={
          denied
            ? "You do not have access to this table"
            : "Rows could not be loaded"
        }
        text={
          denied
            ? "Ask an administrator for access, or pick another table."
            : error instanceof Error && error.message
              ? error.message
              : "The data source did not answer."
        }
        action={denied ? undefined : "Try again"}
        onAction={() =>
          schemaFailed ? loadColumns(table!, true) : answer.reload()
        }
      />
    );
  } else if (!rows || !shown) {
    body = <Skeleton />;
  } else if (rows.length === 0 && !answer.loading) {
    body =
      view.page > 0 ? (
        <Message
          title="No more rows"
          text="The table has changed and this page is empty now."
          action="Go to the first page"
          onAction={() => change({})}
        />
      ) : narrowed ? (
        <Message
          title="No rows match"
          text={`Nothing in ${table} matches the current search and filters.`}
          action="Clear search and filters"
          onAction={clear}
        />
      ) : (
        <Message
          title="This table is empty"
          text={`${table} has ${columns!.length} columns and no rows yet.`}
        />
      );
  } else {
    body = (
      <RowsGrid
        key={table}
        columns={columns!}
        hidden={view.hidden}
        rows={rows}
        sort={view.sort}
        filters={view.filters}
        busy={answer.loading}
        openRow={openRow}
        focusColumn={focusColumn}
        onSort={(sort) => change({ sort })}
        onFilter={(column) => {
          const index = view.filters.findIndex((item) => item.column === column);
          editFilter(index < 0 ? null : index, column);
        }}
        onOpenRow={(row) => row !== openRow && guard(() => showRow(row))}
        onSave={save}
      />
    );
  }

  return (
    <div
      ref={setRoot}
      className={["tsqv", props.className].filter(Boolean).join(" ")}
      data-theme={props.theme}
      data-density={props.density}
      data-narrow={narrow || undefined}
    >
      {treePane &&
        (tables.data ? (
          <TableTree
            tables={tables.data}
            columns={known}
            failed={schema.failed}
            current={table}
            onExpand={(name) => known[name] || loadColumns(name, true)}
            onOpen={open}
          />
        ) : (
          <nav className="tsqv-tree" aria-label="Tables">
            {tables.error ? (
              <Message
                title="Tables could not be loaded"
                text={
                  tables.error instanceof Error ? tables.error.message : ""
                }
                action="Try again"
                onAction={tables.reload}
              />
            ) : (
              <Skeleton columns={1} />
            )}
          </nav>
        ))}

      {rowsPane && table === null && (
        <section className="tsqv-main" aria-label="Rows">
          <Message
            title="Pick a table"
            text="Choose a table on the left to browse its rows, or open the arrow next to it to see its columns."
          />
        </section>
      )}

      {rowsPane && table !== null && (
        <section className="tsqv-main" aria-label="Rows">
          <header className="tsqv-bar">
            {narrow && (
              <button
                type="button"
                className="tsqv-button tsqv-ghost tsqv-icon"
                aria-label="Back to tables"
                onClick={() => setShowTables(true)}
              >
                <Icon name="left" />
              </button>
            )}
            <h1>{table}</h1>
            {canWrite && columns && !hasKey && (
              <span className="tsqv-badge">Read only: no primary key</span>
            )}
            <div className="tsqv-actions">
              <button
                type="button"
                className="tsqv-button tsqv-ghost tsqv-icon"
                aria-label="Reload rows"
                title="Reload rows"
                onClick={() =>
                  schemaFailed ? loadColumns(table, true) : answer.reload()
                }
              >
                <Icon name="reload" />
              </button>
              <ColumnsMenu
                container={root}
                columns={columns ?? []}
                hidden={view.hidden}
                onChange={(hidden) =>
                  setView((current) => ({ ...current, hidden }))
                }
              />
              <button
                type="button"
                className="tsqv-button"
                aria-label="Export CSV"
                disabled={!request || !shown || exporter.running}
                onClick={() =>
                  exporter.run(
                    {
                      ...request!,
                      columns: shown!.map((column) => column.name),
                    },
                    shown!
                  )
                }
              >
                <Icon name="download" />
                {!narrow && (exporter.running ? "Exporting…" : "Export CSV")}
              </button>
            </div>
          </header>

          <div className="tsqv-bar">
            <label className="tsqv-search tsqv-rows-search">
              <Icon name="search" />
              <input
                className="tsqv-input"
                aria-label="Search rows"
                placeholder="Search text columns"
                maxLength={200}
                value={searchInput}
                onChange={(event) => {
                  setSearchInput(event.target.value);
                  change({});
                }}
              />
            </label>
            <Popover.Root
              open={editing !== null}
              onOpenChange={(next) =>
                next && columns?.[0]
                  ? editFilter(null, columns[0].name)
                  : setEditing(null)
              }
            >
              <Popover.Trigger asChild>
                <button
                  type="button"
                  className="tsqv-button"
                  disabled={!columns?.length}
                >
                  <Icon name="filter" />
                  Add filter
                </button>
              </Popover.Trigger>
              <Popover.Portal container={root}>
                <Popover.Content
                  className="tsqv-popover"
                  align="start"
                  sideOffset={6}
                  collisionPadding={8}
                >
                  {editing && columns && (
                    <FilterForm
                      key={`${editing.index}:${editing.initial.column}`}
                      columns={columns}
                      initial={editing.initial}
                      onApply={applyFilter}
                      onCancel={() => setEditing(null)}
                    />
                  )}
                </Popover.Content>
              </Popover.Portal>
            </Popover.Root>
            {view.filters.map((filter, index) => (
              <span className="tsqv-chip" key={index}>
                <button
                  type="button"
                  title="Change this filter"
                  onClick={() => editFilter(index, filter.column)}
                >
                  <strong>{filter.column}</strong>{" "}
                  {filterLabel(
                    columns?.find((column) => column.name === filter.column),
                    filter
                  )}
                </button>
                <button
                  type="button"
                  aria-label={`Remove filter on ${filter.column}`}
                  onClick={() =>
                    change({
                      filters: view.filters.filter((_, at) => at !== index),
                    })
                  }
                >
                  <Icon name="close" />
                </button>
              </span>
            ))}
            {(view.filters.length > 1 ||
              (view.filters.length > 0 && searchInput !== "")) && (
              <button
                type="button"
                className="tsqv-button tsqv-ghost"
                onClick={clear}
              >
                Clear all
              </button>
            )}
          </div>

          {exporter.message && (
            <div className="tsqv-notice" role="status">
              <span>{exporter.message}</span>
              <button
                type="button"
                className="tsqv-button tsqv-ghost tsqv-icon"
                aria-label="Dismiss message"
                onClick={exporter.dismiss}
              >
                <Icon name="close" />
              </button>
            </div>
          )}

          <div className="tsqv-scroll">{body}</div>

          <footer className="tsqv-bar">
            <label className="tsqv-page-size">
              {!narrow && "Rows per page"}
              <select
                className="tsqv-input"
                aria-label="Rows per page"
                value={pageSize}
                onChange={(event) => {
                  setPageSize(Number(event.target.value));
                  change({});
                }}
              >
                {PAGE_SIZES.map((item) => (
                  <option key={item}>{item}</option>
                ))}
              </select>
            </label>
            <div className="tsqv-actions">
              <span aria-live="polite">
                {!error && rows && rows.length > 0 &&
                  `Rows ${view.page * size + 1}–${view.page * size + rows.length}`}
              </span>
              <button
                type="button"
                className="tsqv-button"
                disabled={view.page === 0 || answer.loading}
                onClick={() => change({ page: view.page - 1 })}
              >
                Previous
              </button>
              <button
                type="button"
                className="tsqv-button"
                disabled={!hasNext || answer.loading || Boolean(error)}
                onClick={() => change({ page: view.page + 1 })}
              >
                Next
              </button>
            </div>
          </footer>
        </section>
      )}

      {panelRow && columns && !(narrow && treePane) && (
        <RowPanel
          key={opened}
          table={table!}
          columns={columns}
          row={panelRow}
          leaving={leaving !== null}
          onLeave={() => {
            showRow(null);
            leaving?.then();
          }}
          onStay={() => setLeaving(null)}
          onDirtyChange={(next) => {
            if (next) setOpenRow(panelRow);
            setDirty(next);
          }}
          onClose={() => guard(() => showRow(null))}
          onSaved={() => showRow(null)}
          onSave={save}
        />
      )}

      {writes.toast && (
        <div className="tsqv-toast" role="status">
          <span>{writes.toast.text}</span>
          {writes.toast.undo && (
            <button type="button" onClick={writes.toast.undo}>
              Undo
            </button>
          )}
          <button type="button" aria-label="Dismiss" onClick={writes.dismiss}>
            <Icon name="close" />
          </button>
        </div>
      )}
    </div>
  );
}

function ColumnsMenu(props: {
  container: HTMLElement | null;
  columns: ViewerColumn[];
  hidden: string[];
  onChange: (hidden: string[]) => void;
}) {
  const { container, columns, hidden, onChange } = props;
  const shown = columns.length - hidden.length;
  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <button type="button" className="tsqv-button" disabled={!columns.length}>
          <Icon name="columns" />
          Columns
          {hidden.length > 0 && (
            <span className="tsqv-muted">
              {shown} of {columns.length}
            </span>
          )}
        </button>
      </Popover.Trigger>
      <Popover.Portal container={container}>
        <Popover.Content
          className="tsqv-popover tsqv-columns"
          align="end"
          sideOffset={6}
          collisionPadding={8}
          aria-label="Columns"
        >
          {columns.map(({ name, type }) => {
            const visible = !hidden.includes(name);
            return (
              <label key={name}>
                <input
                  type="checkbox"
                  checked={visible}
                  // One column always stays, or the table would vanish.
                  disabled={visible && shown === 1}
                  onChange={() =>
                    onChange(
                      visible
                        ? [...hidden, name]
                        : hidden.filter((item) => item !== name)
                    )
                  }
                />
                <span>{name}</span>
                <code>{type}</code>
              </label>
            );
          })}
          <button
            type="button"
            className="tsqv-button"
            disabled={hidden.length === 0}
            onClick={() => onChange([])}
          >
            Show all columns
          </button>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

function Message(props: {
  title: string;
  text: string;
  action?: string;
  onAction?: () => void;
}) {
  return (
    <div className="tsqv-message" role="status">
      <h2>{props.title}</h2>
      <p>{props.text}</p>
      {props.action && (
        <button type="button" className="tsqv-button" onClick={props.onAction}>
          {props.action}
        </button>
      )}
    </div>
  );
}

function Skeleton({ columns = 6 }: { columns?: number }) {
  return (
    <div className="tsqv-skeleton" role="status" aria-label="Loading">
      {Array.from({ length: 12 }, (_, row) => (
        <div key={row}>
          {Array.from({ length: columns }, (_, column) => (
            <span
              key={column}
              style={{ width: `${40 + ((row * 17 + column * 29) % 50)}%` }}
            />
          ))}
        </div>
      ))}
    </div>
  );
}

function useDebounced(value: string, delay: number) {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), delay);
    return () => clearTimeout(timer);
  }, [value, delay]);
  // Clearing the box, also by opening another table, takes effect at once.
  return value === "" ? "" : settled;
}

function useNarrow(element: HTMLElement | null) {
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() =>
      setNarrow(element.clientWidth > 0 && element.clientWidth < NARROW)
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);
  return narrow;
}

/** Loads columns of single tables, for sources that do not list them. */
function useColumns(source: Source) {
  const [columns, setColumns] = useState<Record<string, ViewerColumn[]>>({});
  const [errors, setErrors] = useState<Record<string, unknown>>({});
  const started = useRef(new Set<string>());
  const controller = useRef<AbortController | null>(null);

  useEffect(() => {
    const own = started.current;
    return () => {
      controller.current?.abort();
      controller.current = null;
      own.clear();
    };
  }, []);

  const load = useCallback(
    (table: string, retry = false) => {
      if (started.current.has(table) && !retry) return;
      started.current.add(table);
      controller.current ??= new AbortController();
      const { signal } = controller.current;
      setErrors(({ [table]: _, ...rest }) => rest);
      Promise.resolve()
        .then(() => source.describeTable(table, { signal }))
        .then(
          (result) => {
            if (!signal.aborted)
              setColumns((all) => ({ ...all, [table]: result }));
          },
          (error: unknown) => {
            if (!signal.aborted)
              setErrors((all) => ({
                ...all,
                [table]: error ?? new Error("Columns could not be loaded"),
              }));
          }
        );
    },
    [source]
  );

  const failed = useMemo(
    () =>
      Object.fromEntries(Object.keys(errors).map((name) => [name, true])),
    [errors]
  );
  return { columns, errors, failed, load };
}

function useExport(source: Source, maxRows: number) {
  const [running, setRunning] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);

  const run = async (request: RowsRequest, columns: ViewerColumn[]) => {
    const { signal } = (controller.current = new AbortController());
    setRunning(true);
    setMessage(null);
    try {
      const { rows, limited } = await collectRows(
        source,
        request,
        maxRows,
        signal
      );
      download(`${request.table}.csv`, toCsv(request.columns, readBooleans(columns, rows)));
      const count = `${rows.length.toLocaleString("en-US")} ${rows.length === 1 ? "row" : "rows"}`;
      setMessage(
        limited
          ? `Exported the first ${count} of ${request.table}. More rows match: narrow the filters to export the rest.`
          : `Exported ${count} of ${request.table}, every matching row.`
      );
    } catch {
      if (!signal.aborted)
        setMessage("The export failed and no file was saved. Try again.");
    } finally {
      if (!signal.aborted) setRunning(false);
    }
  };
  return { running, message, run, dismiss: () => setMessage(null) };
}

function download(name: string, content: string) {
  const url = URL.createObjectURL(
    new Blob([content], { type: "text/csv;charset=utf-8" })
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  // Some browsers read the blob only after the click has returned.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
