import type { ReactNode } from "react";
import type {
  Source,
  StructureOptions,
  StudioColumn,
  StudioForeignKey,
  StudioTable,
} from "../core/index.js";
import type { DropTarget } from "./DropDialog.js";
import { Icon } from "./icons.js";
import type { StructureTask } from "./StructurePanel.js";
import { useAsync, type AsyncState } from "./useAsync.js";

export interface StructureViewProps {
  source: Source;
  table: string;
  tables: StudioTable[];
  columns: StudioColumn[];
  /** Grows with every change, so that the lists load again. */
  revision: number;
  options: StructureOptions;
  /** Hides the controls for changes. */
  readOnly: boolean;
  onTask: (task: StructureTask) => void;
  onDrop: (target: DropTarget) => void;
}

export function StructureView(props: StructureViewProps) {
  const { source, table, tables, columns, revision, options, readOnly } = props;
  const { onTask, onDrop } = props;
  const key = JSON.stringify([table, revision]);
  const indexes = useAsync(key, async (signal) => ({
    table,
    items: await source.listIndexes(table, { signal }),
  }));
  const foreignKeys = useAsync(key, async (signal) => ({
    table,
    items: await source.listForeignKeys(table, { signal }),
  }));

  const target = ({
    schema,
    table: name,
    referencedColumns,
  }: StudioForeignKey) =>
    // A table of the open schema is in the list on the left.
    `${
      schema && !tables.some((item) => item.name === name) ? `${schema}.` : ""
    }${name} (${referencedColumns.join(", ")})`;

  /** Indexes that hold the column, which most databases drop with it. */
  const indexesOf = (column: string) =>
    (indexes.data?.items ?? [])
      .filter((index) => index.columns?.split(/[\s,()]+/).includes(column))
      .map((index) => index.name);

  return (
    <div className="tsqs-structure">
      <Section
        title="Columns"
        count={columns.length}
        action="Add column"
        onAction={readOnly ? undefined : () => onTask({ kind: "addColumn" })}
        head={["Name", "Type", "NULL", "Default"]}
        rows={columns.map((column) => ({
          key: column.name,
          cells: [
            <span className="tsqs-structure-name">
              {column.name}
              {column.primaryKey && (
                <span role="img" aria-label="Primary key" title="Primary key">
                  <Icon name="key" />
                </span>
              )}
            </span>,
            <code>{column.type}</code>,
            column.nullable ? "yes" : "no",
            <code>{column.default}</code>,
          ],
          actions: !readOnly && (
            <>
              <IconButton
                icon="edit"
                label={`Rename ${column.name}`}
                onClick={() =>
                  onTask({ kind: "renameColumn", column: column.name })
                }
              />
              <IconButton
                icon="trash"
                label={`Drop ${column.name}`}
                disabled={column.primaryKey && "The primary key stays"}
                onClick={() =>
                  onDrop({
                    kind: "column",
                    name: column.name,
                    indexes: indexesOf(column.name),
                  })
                }
              />
            </>
          ),
        }))}
      />

      <Section
        title="Indexes"
        action="Add index"
        onAction={readOnly ? undefined : () => onTask({ kind: "addIndex" })}
        head={["Name", "Columns", "Kind"]}
        empty="This table has no indexes."
        {...listing(indexes, table)}
        rows={indexes.data?.items.map((index) => ({
          key: index.name,
          cells: [
            index.name,
            <code>{index.columns}</code>,
            <>
              {index.primaryKey
                ? "primary key"
                : index.unique
                ? "unique"
                : "index"}
              {index.where && (
                <>
                  {" where "}
                  <code>{index.where}</code>
                </>
              )}
            </>,
          ],
          actions: !readOnly && (
            <IconButton
              icon="trash"
              label={`Drop ${index.name}`}
              disabled={
                index.primaryKey
                  ? "The primary key stays"
                  : index.name.startsWith("sqlite_autoindex_") &&
                    "This index belongs to a UNIQUE constraint of the table"
              }
              onClick={() => onDrop({ kind: "index", name: index.name })}
            />
          ),
        }))}
      />

      <Section
        title="Foreign keys"
        action="Add foreign key"
        onAction={
          readOnly || !options.addForeignKey
            ? undefined
            : () => onTask({ kind: "addForeignKey" })
        }
        note={!readOnly && foreignKeyNote(options)}
        head={["Name", "Columns", "References", "On delete", "On update"]}
        empty="This table has no foreign keys."
        {...listing(foreignKeys, table)}
        rows={foreignKeys.data?.items.map((foreignKey, position) => ({
          key: String(position),
          cells: [
            foreignKey.name ?? <span className="tsqs-muted">no name</span>,
            <code>{foreignKey.columns.join(", ")}</code>,
            <code>{target(foreignKey)}</code>,
            foreignKey.onDelete.toLowerCase(),
            foreignKey.onUpdate.toLowerCase(),
          ],
          actions: !readOnly && options.dropForeignKey && foreignKey.name && (
            <IconButton
              icon="trash"
              label={`Drop ${foreignKey.name}`}
              onClick={() =>
                onDrop({ kind: "foreignKey", name: foreignKey.name! })
              }
            />
          ),
        }))}
      />

      {!readOnly && (
        <div className="tsqs-structure-end">
          <span className="tsqs-muted">
            Empty deletes all rows and keeps the table. Drop deletes the table
            too.
          </span>
          <span className="tsqs-structure-end-actions">
            <button
              type="button"
              className="tsqs-button tsqs-error"
              onClick={() => onDrop({ kind: "rows" })}
            >
              Empty table
            </button>
            <button
              type="button"
              className="tsqs-button tsqs-error"
              onClick={() => onDrop({ kind: "table" })}
            >
              <Icon name="trash" />
              Drop table
            </button>
          </span>
        </div>
      )}
    </div>
  );
}

/** Says why the controls of foreign keys are missing. */
function foreignKeyNote(options: StructureOptions) {
  if (options.addForeignKey) return null;
  return `This database takes a foreign key only with a new ${
    options.columnReferences ? "column or a new table" : "table"
  }, and cannot drop one.`;
}

/** What a list shows while it loads, or when that failed. */
function listing<T>(
  state: AsyncState<{ table: string; items: T[] }>,
  table: string
) {
  // Items of the previous table must not appear under this one.
  const items = state.data?.table === table ? state.data.items : undefined;
  return {
    count: items?.length,
    loading: !items,
    failure: state.error
      ? (state.error instanceof Error && state.error.message) ||
        "The data source did not answer."
      : undefined,
    onRetry: state.reload,
  };
}

interface SectionProps {
  title: string;
  count?: number;
  action: string;
  onAction?: () => void;
  note?: ReactNode;
  head: string[];
  rows?: { key: string; cells: ReactNode[]; actions?: ReactNode }[];
  empty?: string;
  loading?: boolean;
  failure?: string;
  onRetry?: () => void;
}

function Section(props: SectionProps) {
  const { title, count, rows = [], failure, loading } = props;
  return (
    <section aria-label={title}>
      <header>
        <h2>{title}</h2>
        {count !== undefined && <span className="tsqs-muted">{count}</span>}
        {props.onAction && (
          <button
            type="button"
            className="tsqs-button"
            onClick={props.onAction}
          >
            <Icon name="plus" />
            {props.action}
          </button>
        )}
      </header>
      {failure ? (
        <p role="status">
          {title} could not be loaded: {failure}{" "}
          <button type="button" className="tsqs-link" onClick={props.onRetry}>
            Try again
          </button>
        </p>
      ) : loading ? (
        <p className="tsqs-muted" role="status">
          Loading…
        </p>
      ) : rows.length === 0 ? (
        <p className="tsqs-muted">{props.empty}</p>
      ) : (
        <div className="tsqs-structure-table">
          <table>
            <thead>
              <tr>
                {props.head.map((name) => (
                  <th key={name} scope="col">
                    {name}
                  </th>
                ))}
                <td />
              </tr>
            </thead>
            <tbody>
              {rows.map(({ key, cells: [name, ...cells], actions }) => (
                <tr key={key}>
                  <th scope="row">{name}</th>
                  {cells.map((cell, index) => (
                    <td key={index}>{cell}</td>
                  ))}
                  <td>
                    <span className="tsqs-structure-actions">{actions}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {props.note && <p className="tsqs-muted">{props.note}</p>}
    </section>
  );
}

function IconButton(props: {
  icon: "edit" | "trash";
  label: string;
  /** Why the button cannot be used. */
  disabled?: string | false;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className="tsqs-button tsqs-ghost tsqs-icon"
      aria-label={props.label}
      title={props.disabled || props.label}
      disabled={Boolean(props.disabled)}
      onClick={props.onClick}
    >
      <Icon name={props.icon} />
    </button>
  );
}
