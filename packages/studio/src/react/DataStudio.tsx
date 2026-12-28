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
  formatValue,
  readRows,
  rowKeyOf,
  rowProblem,
  structureOptions,
  toCsv,
  type DataAdapter,
  type RowsRequest,
  type Source,
  type StructureQuery,
  type StudioColumn,
  type StudioFilter,
  type StudioIndex,
  type StudioRow,
  type StudioSort,
} from "../core/index.js";
import { ConfirmDialog } from "./ConfirmDialog.js";
import { DropDialog, type DropTarget } from "./DropDialog.js";
import { FilterForm } from "./FilterForm.js";
import { Icon } from "./icons.js";
import { filterLabel } from "./labels.js";
import { NewRowPanel } from "./NewRowPanel.js";
import { RowPanel } from "./RowPanel.js";
import { RowsGrid, rowKey } from "./RowsGrid.js";
import {
  StructurePanel,
  type Done,
  type StructureTask,
} from "./StructurePanel.js";
import { StructureView } from "./StructureView.js";
import { TableTree } from "./TableTree.js";
import { useAsync } from "./useAsync.js";
import { useFocusReturn } from "./useFocusReturn.js";
import {
  CHANGED,
  describeFailure,
  useRowWrites,
  type SaveRow,
} from "./useRowWrites.js";

export interface DataStudioProps {
  /** Keep the same object between renders: a new one loads everything again. */
  adapter: DataAdapter;
  /** Table to open first. */
  defaultTable?: string;
  /** Hides the controls for editing. The API still has to refuse changes. */
  readOnly?: boolean;
  /** Called with `null` when the open table was dropped. */
  onTableChange?: (table: string | null) => void;
  theme?: "light" | "dark";
  density?: "compact" | "comfortable";
  /** Most rows one CSV export may hold. Defaults to 10,000. */
  exportMaxRows?: number;
  className?: string;
}

const PAGE_SIZES = [25, 50, 100];
const SEARCH_DELAY = 300;
/** Below this width Studio shows one pane at a time. */
const NARROW = 720;

interface TableView {
  filters: StudioFilter[];
  sort: StudioSort | null;
  page: number;
  hidden: string[];
}
const NONE: ReadonlySet<string> = new Set();
const NO_INDEXES: StudioIndex[] = [];
const EMPTY_VIEW: TableView = { filters: [], sort: null, page: 0, hidden: [] };

export function DataStudio(props: DataStudioProps) {
  const { adapter, onTableChange, theme = "light", density = "compact" } = props;
  // A new adapter is a new source, so nothing of the old one may stay.
  const ids = useRef(new WeakMap<DataAdapter, number>());
  const count = useRef(0);
  if (!ids.current.has(adapter)) ids.current.set(adapter, ++count.current);
  return (
    <Studio
      key={ids.current.get(adapter)}
      {...props}
      theme={theme}
      density={density}
      onTableChange={onTableChange}
    />
  );
}

function Studio(props: DataStudioProps) {
  const { adapter, defaultTable, onTableChange, exportMaxRows = 10_000 } = props;
  const source = useMemo(() => createSource(adapter), [adapter]);
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  const narrow = useNarrow(root);
  useFocusReturn(root);
  const [showTables, setShowTables] = useState(defaultTable === undefined);

  const [table, setTable] = useState<string | null>(defaultTable ?? null);
  const [view, setView] = useState(EMPTY_VIEW);
  const [pageSize, setPageSize] = useState(PAGE_SIZES[0]!);
  const [searchInput, setSearchInput] = useState("");
  const search = useDebounced(searchInput, SEARCH_DELAY);
  // The row as it was opened. It stays when the rows behind it load again.
  const [openRow, setOpenRow] = useState<StudioRow | null>(null);
  const [adding, setAdding] = useState(false);
  const [deleting, setDeleting] = useState<StudioRow[] | null>(null);
  const [progress, setProgress] = useState(0);
  // Keys of rows on this page. Another page or filter starts from nothing.
  const [selected, setSelected] = useState<ReadonlySet<string>>(NONE);
  const [opened, setOpened] = useState(0);
  const [dirty, setDirty] = useState(false);
  const [leaving, setLeaving] = useState<{ then: () => void } | null>(null);
  const [mode, setMode] = useState<"rows" | "structure">("rows");
  const [task, setTask] = useState<StructureTask | null>(null);
  const [dropping, setDropping] = useState<DropTarget | null>(null);
  const [revision, setRevision] = useState(0);
  const [focusColumn, setFocusColumn] = useState<string | null>(null);
  const [editing, setEditing] = useState<{
    index: number | null;
    initial: Partial<StudioFilter> & { column: string };
  } | null>(null);

  const tables = useAsync("tables", (signal) => source.listTables({ signal }));
  const schema = useColumns(source);
  const listing = tables.data?.find((item) => item.name === table);
  const listed = listing?.columns;
  const columns = table === null ? undefined : (listed ?? schema.columns[table]);
  const loadColumns = schema.load;
  useEffect(() => {
    // A table can be opened even when the list of tables cannot be read.
    if (table !== null && !listed && (tables.data || tables.error))
      loadColumns(table);
  }, [table, listed, tables.data, tables.error, loadColumns]);

  const known = useMemo(() => {
    const all = { ...schema.columns };
    for (const item of tables.data ?? [])
      if (item.columns) all[item.name] = item.columns;
    return all;
  }, [schema.columns, tables.data]);

  const maxLimit = source.maxLimit ?? DEFAULT_MAX_LIMIT;
  const size = Math.min(pageSize, maxLimit - 1);
  // Without a primary key an index saves the database from sorting every row.
  const keyless =
    table !== null &&
    mode === "rows" &&
    !!columns &&
    !columns.some((column) => column.primaryKey);
  const indexes = useAsync(
    keyless ? JSON.stringify([table, revision]) : null,
    async (signal) => {
      try {
        return { table, items: await source.listIndexes(table!, { signal }) };
      } catch {
        // The rows can be read without them, only slower.
        return { table, items: NO_INDEXES };
      }
    }
  );
  const orderIndexes = !keyless
    ? NO_INDEXES
    : indexes.data?.table === table && !indexes.loading
    ? indexes.data.items
    : null;
  const request = useMemo(
    () =>
      table !== null && columns && orderIndexes && mode === "rows"
        ? buildRowsRequest(
            {
              table,
              filters: view.filters,
              sort: view.sort,
              page: view.page,
              search,
              pageSize: size,
            },
            columns,
            orderIndexes
          )
        : null,
    [
      table,
      columns,
      orderIndexes,
      mode,
      view.filters,
      view.sort,
      view.page,
      search,
      size,
    ]
  );
  const answer = useAsync(request && JSON.stringify(request), async (signal) => ({
    table: request!.table,
    rows: readRows(
      columns!,
      await source.selectRows(request!, { signal }),
      source.dialect
    ),
  }));
  // Rows of the previous table must not appear under the columns of this one.
  const loaded = answer.data?.table === table ? answer.data.rows : undefined;
  const rows = loaded?.slice(0, size);
  const hasNext = (loaded?.length ?? 0) > size;

  /** Opens a form in the side panel, or closes it. */
  const showPanel = (
    row: StudioRow | null,
    form: StructureTask | null,
    newRow = false
  ) => {
    setOpenRow(row);
    setTask(form);
    setAdding(newRow);
    setOpened((count) => count + 1);
    setDirty(false);
    setLeaving(null);
  };
  const showRow = (row: StudioRow | null) => showPanel(row, null);
  const showTask = (form: StructureTask) =>
    guard(() => showPanel(null, form));
  const showNewRow = () => guard(() => showPanel(null, null, true));
  /** Asks first when the side panel holds changes that were not saved. */
  const guard = (then: () => void) => (dirty ? setLeaving({ then }) : then());
  // What is on the screen when an answer arrives, maybe long after the click.
  const now = useRef({ opened, table, leaving });
  useEffect(() => {
    now.current = { opened, table, leaving };
  });
  /** Closes the panel after its work is done, then does what was waiting. */
  const finishPanel = () => {
    const { leaving } = now.current;
    showRow(null);
    leaving?.then();
    return leaving !== null;
  };

  const writes = useRowWrites(source, (changed, written) => {
    if (answer.data?.table !== changed || !columns) return;
    // Shows the new values at once; the answer then brings what was stored.
    if (written)
      answer.patch((data) => ({
        ...data,
        rows: data.rows.map((item) =>
          rowKey(columns, item) === rowKey(columns, written.key)
            ? { ...item, ...written.set }
            : item
        ),
      }));
    answer.reload();
  });
  const canWrite = !props.readOnly && !listing?.readOnly;
  const options = useMemo(
    () => structureOptions(source.dialect),
    [source.dialect]
  );
  /** Runs a change of the structure. Resolves to what went wrong, or `null`. */
  const changeStructure = async (
    query: StructureQuery
  ): Promise<string | null> => {
    try {
      await source.changeStructure(query);
      return null;
    } catch (reason) {
      return describeFailure(reason);
    }
  };
  const structureChanged = ({ text, open: created, columns: changed }: Done) => {
    // The user may have moved on while the statement was running.
    const left = now.current.opened !== opened || finishPanel();
    setDropping(null);
    writes.notify(text);
    setRevision((count) => count + 1);
    tables.reload();
    if (changed) {
      // Filters and sorting may name a column that is gone.
      if (now.current.table === table) setView(EMPTY_VIEW);
      if (!listed) loadColumns(table!, true);
    }
    if (created) {
      schema.forget(created);
      if (!left) {
        show(created);
        setMode("structure");
      }
    }
  };
  const tableEmptied = () => {
    if (now.current.table === table)
      setView((current) => ({ ...current, page: 0 }));
    // The rows loaded before must not appear again, not even for a moment.
    answer.patch((data) => (data.table === table ? { ...data, rows: [] } : data));
    answer.reload();
  };
  const tableDropped = () => {
    schema.forget(table!);
    setTable(null);
    setMode("rows");
    setShowTables(true);
    onTableChange?.(null);
  };
  const hasKey = columns?.some((column) => column.primaryKey);
  const save: SaveRow | undefined =
    canWrite && hasKey
      ? (row, set) => writes.save(table!, columns!, row, set)
      : undefined;

  /** Reports a change that failed after its cell or form was gone. */
  const lost = (row: StudioRow, set: StudioRow, reason: string) => {
    const key = columns!
      .filter((column) => column.primaryKey)
      .map(({ name }) => formatValue(row[name]));
    const values = Object.entries(set).map(([name, value]) =>
      value === null ? `${name} NULL` : `${name} "${formatValue(value)}"`
    );
    writes.warn(
      `Not saved in ${table} ${key.join(", ")}, ${values.join(", ")}: ${reason}`
    );
  };
  /** The row as it is stored now, `null` when it is gone. */
  const readAgain = async (row: StudioRow) => {
    try {
      const key = rowKeyOf(columns!, row);
      const found = await source.selectRow({ table: table!, key }, columns!);
      return found && readRows(columns!, [found], source.dialect)[0]!;
    } catch {
      // Why the change was refused is worth more than this.
      return undefined;
    }
  };
  const savePanel: SaveRow | undefined =
    save &&
    (async (row, set) => {
      const error = await save(row, set);
      const isHere = () => now.current.opened === opened;
      if (!error) {
        if (isHere()) finishPanel();
        return null;
      }
      const found = error === CHANGED ? await readAgain(row) : undefined;
      if (!isHere()) {
        lost(row, set, error);
        return error;
      }
      if (found === null) return "the row no longer exists.";
      if (!found) return error;
      // The next save starts from what is stored now.
      setOpenRow(found);
      return `${CHANGED} The form now shows what is stored. Save again to replace it with your changes.`;
    });

  const recount = () => {
    if (tables.data?.some((item) => item.rowCount !== undefined))
      tables.reload();
  };
  const addRow = async (values: StudioRow) => {
    const error = await writes.add(table!, values);
    const here = now.current.opened === opened;
    if (error) {
      if (!here) writes.warn(`Not added to ${table}: ${error}`);
      return error;
    }
    if (here) finishPanel();
    recount();
    writes.notify(
      narrowed || hasNext || view.page > 0
        ? "Row added. It may be on another page or hidden by a filter."
        : "Row added"
    );
    return null;
  };

  // Until something is typed, the panel follows the rows behind it.
  const openKey = openRow && columns && rowKey(columns, openRow);
  const panelRow =
    (!dirty &&
      openKey &&
      rows?.find((item) => rowKey(columns!, item) === openKey)) ||
    openRow;
  const problem =
    save && panelRow && columns ? rowProblem(columns, panelRow) : null;

  const selectedRows =
    (columns &&
      save &&
      rows?.filter((row) => selected.has(rowKey(columns, row) ?? ""))) ||
    [];

  const change = (patch: Partial<TableView>) => {
    setView((current) => ({ ...current, page: 0, ...patch }));
    setSelected(NONE);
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
    setSelected(NONE);
    setEditing(null);
    setView(EMPTY_VIEW);
    setSearchInput("");
    showRow(null);
    exporter.dismiss();
    onTableChange?.(name);
  };

  const editFilter = (index: number | null, column: string) =>
    setEditing({
      index,
      initial: index === null ? { column } : view.filters[index]!,
    });
  const applyFilter = (filter: StudioFilter) => {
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

  const treePane = !narrow || (!task && (showTables || table === null));
  const rowsPane = !narrow || (!treePane && !openRow && !task && !adding);
  const structure = mode === "structure";
  const reload = () => {
    if (schemaFailed) loadColumns(table!, true);
    else if (structure) {
      setRevision((count) => count + 1);
      tables.reload();
      if (!listed) loadColumns(table!, true);
    } else answer.reload();
  };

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
        onAction={reload}
        // The database may not be able to sort by the type of this column.
        other={view.sort && !schemaFailed ? "Clear sorting" : undefined}
        onOther={() => change({ sort: null })}
      />
    );
  } else if (structure && columns) {
    body = (
      <StructureView
        source={source}
        table={table!}
        tables={tables.data ?? []}
        columns={columns}
        revision={revision}
        options={options}
        readOnly={!canWrite}
        onTask={showTask}
        onDrop={(target) => guard(() => setDropping(target))}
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
          action={canWrite ? "Add row" : undefined}
          onAction={showNewRow}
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
        onLost={lost}
        selected={selected}
        onSelect={(keys, on) =>
          setSelected((current) => {
            const next = new Set(current);
            for (const key of keys) on ? next.add(key) : next.delete(key);
            return next;
          })
        }
        onDelete={save && ((row) => setDeleting([row]))}
      />
    );
  }

  return (
    <div
      ref={setRoot}
      className={["tsqs", props.className].filter(Boolean).join(" ")}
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
            onCreate={
              props.readOnly ? undefined : () => showTask({ kind: "newTable" })
            }
          />
        ) : (
          <nav className="tsqs-tree" aria-label="Tables">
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
        <section className="tsqs-main" aria-label="Rows">
          <Message
            title="Pick a table"
            text="Choose a table on the left to browse its rows, or open the arrow next to it to see its columns."
          />
        </section>
      )}

      {rowsPane && table !== null && (
        <section className="tsqs-main" aria-label="Rows">
          <header className="tsqs-bar">
            {narrow && (
              <button
                type="button"
                className="tsqs-button tsqs-ghost tsqs-icon"
                aria-label="Back to tables"
                onClick={() => setShowTables(true)}
              >
                <Icon name="left" />
              </button>
            )}
            <h1>{table}</h1>
            <div className="tsqs-switch" role="group" aria-label="View">
              {(["rows", "structure"] as const).map((item) => (
                <button
                  key={item}
                  type="button"
                  aria-pressed={mode === item}
                  onClick={() =>
                    mode !== item &&
                    guard(() => {
                      showRow(null);
                      setSelected(NONE);
                      setMode(item);
                    })
                  }
                >
                  {item === "rows" ? "Rows" : "Structure"}
                </button>
              ))}
            </div>
            {!structure && canWrite && columns && !hasKey && (
              <span className="tsqs-badge">No primary key: rows cannot be edited</span>
            )}
            <div className="tsqs-actions">
              <button
                type="button"
                className="tsqs-button tsqs-ghost tsqs-icon"
                aria-label={`Reload ${mode}`}
                title={`Reload ${mode}`}
                onClick={reload}
              >
                <Icon name="reload" />
              </button>
              {!structure && (
                <>
              {canWrite && (
                <button
                  type="button"
                  className="tsqs-button"
                  aria-label="Add row"
                  disabled={!columns}
                  onClick={showNewRow}
                >
                  <Icon name="plus" />
                  {!narrow && "Add row"}
                </button>
              )}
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
                className="tsqs-button"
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
                </>
              )}
            </div>
          </header>

          {!structure && (
          <div className="tsqs-bar">
            <label className="tsqs-search tsqs-rows-search">
              <Icon name="search" />
              <input
                className="tsqs-input"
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
                  className="tsqs-button"
                  disabled={!columns?.length}
                >
                  <Icon name="filter" />
                  Add filter
                </button>
              </Popover.Trigger>
              <Popover.Portal container={root}>
                <Popover.Content
                  className="tsqs-popover"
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
              <span className="tsqs-chip" key={index}>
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
                className="tsqs-button tsqs-ghost"
                onClick={clear}
              >
                Clear all
              </button>
            )}
          </div>
          )}

          {exporter.message && (
            <div className="tsqs-notice" role="status">
              <span>{exporter.message}</span>
              <button
                type="button"
                className="tsqs-button tsqs-ghost tsqs-icon"
                aria-label="Dismiss message"
                onClick={exporter.dismiss}
              >
                <Icon name="close" />
              </button>
            </div>
          )}

          <div className="tsqs-scroll">{body}</div>

          {!structure && (
          <footer className="tsqs-bar">
            {selectedRows.length > 0 ? (
              <div className="tsqs-selection">
                <span role="status">{selectedRows.length} selected</span>
                <button
                  type="button"
                  className="tsqs-button tsqs-danger"
                  onClick={() => setDeleting(selectedRows)}
                >
                  <Icon name="trash" />
                  {selectedRows.length === 1 ? "Delete row" : "Delete rows"}
                </button>
                <button
                  type="button"
                  className="tsqs-button tsqs-ghost tsqs-icon"
                  aria-label="Clear selection"
                  title="Clear selection"
                  onClick={() => setSelected(NONE)}
                >
                  <Icon name="close" />
                </button>
              </div>
            ) : (
            <label className="tsqs-page-size">
              {!narrow && "Rows per page"}
              <select
                className="tsqs-input"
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
            )}
            <div className="tsqs-actions">
              <span aria-live="polite">
                {!error && rows && rows.length > 0 &&
                  `Rows ${view.page * size + 1}–${view.page * size + rows.length}`}
              </span>
              <button
                type="button"
                className="tsqs-button"
                disabled={view.page === 0 || answer.loading}
                onClick={() => change({ page: view.page - 1 })}
              >
                Previous
              </button>
              <button
                type="button"
                className="tsqs-button"
                disabled={!hasNext || answer.loading || Boolean(error)}
                onClick={() => change({ page: view.page + 1 })}
              >
                Next
              </button>
            </div>
          </footer>
          )}
        </section>
      )}

      {task && (
        <StructurePanel
          key={opened}
          task={task}
          table={table}
          tables={tables.data ?? []}
          columns={known}
          onNeedColumns={loadColumns}
          options={options}
          dialect={source.dialect}
          leaving={leaving !== null}
          onLeave={() => {
            showRow(null);
            leaving?.then();
          }}
          onStay={() => setLeaving(null)}
          onDirty={() => setDirty(true)}
          onClose={() => guard(() => showRow(null))}
          onSubmit={async (query, done) => {
            const failed = await changeStructure(query);
            if (failed === null) structureChanged(done);
            else if (now.current.opened !== opened)
              writes.warn(`Not saved: ${failed}`);
            return failed;
          }}
        />
      )}

      {dropping && table !== null && (
        <DropDialog
          target={dropping}
          table={table}
          rowCount={listing?.rowCount}
          dialect={source.dialect}
          onClose={() => setDropping(null)}
          onDrop={async (query) => {
            const failed = await changeStructure(query);
            if (failed !== null) return failed;
            structureChanged({
              text:
                dropping.kind === "rows"
                  ? `Emptied table ${table}`
                  : dropping.kind === "table"
                  ? `Dropped table ${table}`
                  : dropping.kind === "foreignKey"
                  ? `Dropped foreign key ${dropping.name}`
                  : `Dropped ${dropping.kind} ${dropping.name}`,
              columns: dropping.kind === "column",
            });
            if (dropping.kind === "table") tableDropped();
            if (dropping.kind === "rows") tableEmptied();
            return null;
          }}
        />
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
          onSave={problem ? undefined : savePanel}
          onDelete={
            save && !problem ? () => setDeleting([panelRow]) : undefined
          }
          problem={problem}
        />
      )}

      {adding && columns && (
        <NewRowPanel
          key={opened}
          table={table!}
          columns={columns}
          leaving={leaving !== null}
          onLeave={() => {
            showRow(null);
            leaving?.then();
          }}
          onStay={() => setLeaving(null)}
          onDirtyChange={setDirty}
          onClose={() => guard(() => showRow(null))}
          onAdd={addRow}
        />
      )}

      {deleting && columns && (
        <ConfirmDialog
          title={
            deleting.length === 1
              ? `Delete ${table} ${columns
                  .filter((column) => column.primaryKey)
                  .map(({ name }) => formatValue(deleting[0]![name]))
                  .join(", ")}?`
              : `Delete ${deleting.length} rows of ${table}?`
          }
          text={`This deletes the ${
            deleting.length === 1 ? "row" : "selected rows"
          }. A foreign key may delete or change rows of other tables too. It cannot be undone.`}
          action={
            deleting.length === 1 ? "Delete row" : `Delete ${deleting.length} rows`
          }
          running={
            deleting.length === 1
              ? "Deleting…"
              : `Deleting ${progress + 1} of ${deleting.length}…`
          }
          failed="Not deleted"
          onConfirm={async () => {
            const { deleted, kept, error } = await writes.remove(
              table!,
              columns,
              deleting,
              setProgress
            );
            if (deleted.length) {
              recount();
              // Their buttons must not get the focus when the dialog closes.
              const gone = new Set(deleted.map((row) => rowKey(columns, row)));
              answer.patch((data) =>
                data.table === table
                  ? {
                      ...data,
                      rows: data.rows.filter(
                        (row) => !gone.has(rowKey(columns, row))
                      ),
                    }
                  : data
              );
              if (deleted.some((row) => rowKey(columns, row) === openKey))
                showRow(null);
            }
            // The dialog goes on with the rows that are left.
            setDeleting(kept.length ? kept : null);
            if (!error || deleting.length === 1) return error;
            return `${kept.length} of ${deleting.length} rows. ${error[0]!.toUpperCase()}${error.slice(1)}`;
          }}
          onClose={() => setDeleting(null)}
        />
      )}

      <div className="tsqs-toasts">
        {writes.warnings.map((text, index) => (
          <div key={index} className="tsqs-toast" role="alert">
            <span>{text}</span>
            <button
              type="button"
              aria-label="Dismiss warning"
              onClick={() => writes.dismissWarning(index)}
            >
              <Icon name="close" />
            </button>
          </div>
        ))}
        {writes.toast && (
          <div className="tsqs-toast" role="status">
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
    </div>
  );
}

function ColumnsMenu(props: {
  container: HTMLElement | null;
  columns: StudioColumn[];
  hidden: string[];
  onChange: (hidden: string[]) => void;
}) {
  const { container, columns, hidden, onChange } = props;
  const shown = columns.length - hidden.length;
  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <button type="button" className="tsqs-button" disabled={!columns.length}>
          <Icon name="columns" />
          Columns
          {hidden.length > 0 && (
            <span className="tsqs-muted">
              {shown} of {columns.length}
            </span>
          )}
        </button>
      </Popover.Trigger>
      <Popover.Portal container={container}>
        <Popover.Content
          className="tsqs-popover tsqs-columns"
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
            className="tsqs-button"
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
  other?: string;
  onOther?: () => void;
}) {
  return (
    <div className="tsqs-message" role="status">
      <h2>{props.title}</h2>
      <p>{props.text}</p>
      {props.action && (
        <button type="button" className="tsqs-button" onClick={props.onAction}>
          {props.action}
        </button>
      )}
      {props.other && (
        <button type="button" className="tsqs-button" onClick={props.onOther}>
          {props.other}
        </button>
      )}
    </div>
  );
}

function Skeleton({ columns = 6 }: { columns?: number }) {
  return (
    <div className="tsqs-skeleton" role="status" aria-label="Loading">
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
  const [columns, setColumns] = useState<Record<string, StudioColumn[]>>({});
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
  /** For a table that was dropped, or created under a name used before. */
  const forget = useCallback((table: string) => {
    started.current.delete(table);
    setColumns(({ [table]: _, ...rest }) => rest);
  }, []);
  return { columns, errors, failed, load, forget };
}

function useExport(source: Source, maxRows: number) {
  const [running, setRunning] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);

  const run = async (request: RowsRequest, columns: StudioColumn[]) => {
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
      download(`${request.table}.csv`, toCsv(request.columns, readRows(columns, rows, source.dialect)));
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
