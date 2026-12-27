import { useEffect, useState, type ReactNode } from "react";
import {
  addColumn,
  addForeignKey,
  checkStructure,
  columnKind,
  createIndex,
  createTable,
  filterOperators,
  isName,
  needsValue,
  newType,
  renameColumn,
  type Checked,
  type ColumnDraft,
  type Dialect,
  type FilterOperator,
  type ForeignKeyDraft,
  type IndexDraft,
  type ReferenceDraft,
  type StructureOptions,
  type StructureQuery,
  type StudioColumn,
  type StudioTable,
  type TableDraft,
  type TypeDraft,
  toCode,
} from "../core/index.js";
import { Icon } from "./icons.js";
import { operatorLabel } from "./labels.js";
import { PanelFooter } from "./PanelFooter.js";

export type StructureTask =
  | { kind: "newTable" }
  | { kind: "addColumn" }
  | { kind: "renameColumn"; column: string }
  | { kind: "addIndex" }
  | { kind: "addForeignKey" };

/** What to say when the statement has run, and the table to open then. */
export interface Done {
  text: string;
  open?: string;
  /** The columns of the open table are no longer the same. */
  columns?: boolean;
}

export interface StructurePanelProps {
  task: StructureTask;
  /** Absent only for a new table. */
  table: string | null;
  tables: StudioTable[];
  /** Columns loaded so far, by table. */
  columns: Record<string, StudioColumn[] | undefined>;
  onNeedColumns: (table: string) => void;
  options: StructureOptions;
  dialect?: Dialect;
  leaving: boolean;
  onLeave: () => void;
  onStay: () => void;
  onDirty: () => void;
  onClose: () => void;
  /** Resolves to what went wrong, or `null`. */
  onSubmit: (query: StructureQuery, done: Done) => Promise<string | null>;
}

export function StructurePanel(props: StructurePanelProps) {
  switch (props.task.kind) {
    case "newTable":
      return <NewTable {...props} />;
    case "addColumn":
      return <AddColumn {...props} />;
    case "renameColumn":
      return <RenameColumn {...props} from={props.task.column} />;
    case "addIndex":
      return <AddIndex {...props} />;
    case "addForeignKey":
      return <AddForeignKey {...props} />;
  }
}

function nameError(name: string, taken: string[]) {
  if (name === "") return undefined;
  if (!isName(name)) return "Use letters, digits and _";
  // Most databases do not tell upper and lower case apart.
  return taken.some((other) => other.toLowerCase() === name.toLowerCase())
    ? "This name is already used"
    : undefined;
}

const columnsOf = ({ table, columns }: StructurePanelProps) =>
  (table !== null && columns[table]) || [];

function AddColumn(props: StructurePanelProps) {
  const { options, dialect } = props;
  const table = props.table!;
  const [draft, setDraft] = useState<ColumnDraft>({
    name: "",
    type: newType(),
    nullable: true,
    default: "",
    references: null,
  });
  const put = (patch: Partial<ColumnDraft>) => setDraft({ ...draft, ...patch });
  const error = nameError(
    draft.name,
    columnsOf(props).map(({ name }) => name)
  );
  return (
    <FormPanel
      {...props}
      title={`Add column to ${table}`}
      submit="Add column"
      incomplete={!draft.name || !!error || isOpen(draft.references)}
      checked={() => checkStructure(() => addColumn(table, draft), dialect)}
      done={{ text: `Added column ${draft.name}`, columns: true }}
    >
      <NameField
        value={draft.name}
        error={error}
        onChange={(name) => put({ name })}
      />
      <TypeFields
        value={draft.type}
        options={options}
        onChange={(type) => put({ type })}
      />
      <Check
        checked={draft.nullable}
        onChange={(nullable) => put({ nullable })}
      >
        Can be NULL
      </Check>
      <Field
        label="Default"
        hint={
          draft.nullable || draft.default
            ? "Existing rows get this value."
            : "Needed when the table already has rows."
        }
      >
        <input
          className="tsqs-input"
          value={draft.default}
          placeholder="No default"
          onChange={(event) => put({ default: event.target.value })}
        />
      </Field>
      {options.columnReferences && (
        <>
          <Check
            checked={draft.references !== null}
            onChange={(on) =>
              put({ references: on ? newReference("-") : null })
            }
          >
            Foreign key: values must exist in another table
          </Check>
          {draft.references && (
            <ReferenceFields
              {...props}
              value={draft.references}
              onChange={(references) => put({ references })}
            />
          )}
        </>
      )}
    </FormPanel>
  );
}

function RenameColumn({
  from,
  ...props
}: StructurePanelProps & { from: string }) {
  const table = props.table!;
  const [name, setName] = useState(from);
  const error = nameError(
    name,
    columnsOf(props)
      .map((column) => column.name)
      .filter((other) => other !== from)
  );
  return (
    <FormPanel
      {...props}
      title={`Rename ${from}`}
      submit="Rename column"
      incomplete={!name || !!error || name === from}
      checked={() =>
        checkStructure(() => renameColumn(table, from, name), props.dialect)
      }
      done={{ text: `Renamed ${from} to ${name}`, columns: true }}
    >
      <NameField
        label="New name"
        value={name}
        error={error}
        onChange={setName}
      />
    </FormPanel>
  );
}

/** Conditions that an index can have: it cannot search inside text. */
const indexOperators = (column: StudioColumn) =>
  filterOperators(column).filter(
    (operator) => operator !== "contains" && operator !== "startsWith"
  );

function AddIndex(props: StructurePanelProps) {
  const { options, dialect } = props;
  const table = props.table!;
  const all = columnsOf(props);
  const [draft, setDraft] = useState<Omit<IndexDraft, "name">>({
    columns: [],
    unique: false,
    where: null,
  });
  // Follows the picked columns until the user types a name.
  const [typedName, setTypedName] = useState<string | null>(null);
  const name =
    typedName ??
    [table.split(".").pop(), ...draft.columns.map((item) => item.name), "idx"]
      .join("_")
      .slice(0, 60);
  const put = (patch: Partial<IndexDraft>) => setDraft({ ...draft, ...patch });
  const error = nameError(name, []);
  const { where } = draft;
  const condition = where && all.find((item) => item.name === where.column);
  const startCondition = (column: StudioColumn) =>
    put({
      where: {
        column: column.name,
        operator: indexOperators(column)[0]!,
        value: "",
      },
    });
  const setOperator = (operator: FilterOperator) => {
    const { value: _, ...rest } = where!;
    put({
      where: {
        ...rest,
        operator,
        ...(needsValue(operator) ? { value: where!.value ?? "" } : {}),
      },
    });
  };

  return (
    <FormPanel
      {...props}
      title={`Add index to ${table}`}
      submit="Add index"
      incomplete={
        !name || !!error || !draft.columns.length || where?.value === ""
      }
      checked={() =>
        checkStructure(
          () => createIndex(table, { ...draft, name }, all),
          dialect
        )
      }
      done={{ text: `Added index ${name}` }}
    >
      <NameField value={name} error={error} onChange={setTypedName} />
      <fieldset className="tsqs-picks">
        <legend>Columns, in this order</legend>
        {all
          .filter((column) => columnKind(column) !== "json")
          .map((column) => {
            const at = draft.columns.findIndex(
              (item) => item.name === column.name
            );
            const picked = draft.columns[at];
            return (
              <div key={column.name}>
                <Check
                  checked={at >= 0}
                  onChange={(on) =>
                    put({
                      columns: on
                        ? [
                            ...draft.columns,
                            { name: column.name, direction: "ASC" },
                          ]
                        : draft.columns.filter((item) => item !== picked),
                    })
                  }
                >
                  {column.name}
                  {picked && <span className="tsqs-muted"> {at + 1}</span>}
                </Check>
                {picked && options.descendingIndex && (
                  <button
                    type="button"
                    className="tsqs-button"
                    aria-label={`Order of ${column.name}`}
                    onClick={() =>
                      put({
                        columns: draft.columns.map((item) =>
                          item === picked
                            ? {
                                ...item,
                                direction:
                                  item.direction === "ASC" ? "DESC" : "ASC",
                              }
                            : item
                        ),
                      })
                    }
                  >
                    {picked.direction === "ASC" ? "Ascending" : "Descending"}
                  </button>
                )}
              </div>
            );
          })}
      </fieldset>
      <Check checked={draft.unique} onChange={(unique) => put({ unique })}>
        Unique: no two rows may have the same values
      </Check>
      {options.partialIndex && all.length > 0 && (
        <Check
          checked={where !== null}
          onChange={(on) =>
            on ? startCondition(all[0]!) : put({ where: null })
          }
        >
          Only for some rows
        </Check>
      )}
      {where && condition && (
        <div className="tsqs-group">
          <Field label="Rows where">
            <ColumnSelect
              label="Column of the condition"
              columns={all}
              value={where.column}
              onChange={(next) =>
                startCondition(all.find((item) => item.name === next)!)
              }
            />
          </Field>
          <div className="tsqs-pair">
            <select
              className="tsqs-input"
              aria-label="Condition"
              value={where.operator}
              onChange={(event) =>
                setOperator(event.target.value as FilterOperator)
              }
            >
              {indexOperators(condition).map((operator) => (
                <option key={operator} value={operator}>
                  {operatorLabel(condition, operator)}
                </option>
              ))}
            </select>
            {needsValue(where.operator) && (
              <input
                className="tsqs-input"
                aria-label="Value"
                value={where.value}
                onChange={(event) =>
                  put({ where: { ...where, value: event.target.value } })
                }
              />
            )}
          </div>
        </div>
      )}
    </FormPanel>
  );
}

function AddForeignKey(props: StructurePanelProps) {
  const table = props.table!;
  const [draft, setDraft] = useState<ForeignKeyDraft>({
    name: "",
    ...newReference(),
  });
  const error = nameError(draft.name, []);
  return (
    <FormPanel
      {...props}
      title={`Add foreign key to ${table}`}
      submit="Add foreign key"
      incomplete={!!error || isOpen(draft)}
      checked={() =>
        checkStructure(() => addForeignKey(table, draft), props.dialect)
      }
      done={{ text: `Added foreign key to ${draft.table}` }}
    >
      <ReferenceFields
        {...props}
        own={columnsOf(props)}
        value={draft}
        onChange={(value) => setDraft({ ...draft, ...value })}
      />
      {props.options.foreignKeyNames && (
        <NameField
          value={draft.name}
          error={error}
          placeholder="Chosen by the database"
          autoFocus={false}
          onChange={(name) => setDraft({ ...draft, name })}
        />
      )}
    </FormPanel>
  );
}

function NewTable(props: StructurePanelProps) {
  const { options } = props;
  // Every column keeps its own fields when another one is removed.
  const [next, setNext] = useState(2);
  const [ids, setIds] = useState([0, 1]);
  const [draft, setDraft] = useState<TableDraft>({
    name: "",
    columns: [
      { name: "id", type: newType("int64"), nullable: false, primaryKey: true },
      { name: "", type: newType(), nullable: true, primaryKey: false },
    ],
    foreignKeys: [],
  });
  const put = (patch: Partial<TableDraft>) => setDraft({ ...draft, ...patch });
  const putColumn = (
    index: number,
    patch: Partial<TableDraft["columns"][number]>
  ) =>
    put({
      columns: draft.columns.map((column, at) =>
        at === index ? { ...column, ...patch } : column
      ),
    });
  const putKey = (index: number, value: ReferenceDraft | null) =>
    put({
      foreignKeys: draft.foreignKeys.flatMap((item, at) =>
        at !== index ? [item] : value ? [value] : []
      ),
    });
  const names = draft.columns.map(({ name }) => name);
  const error = nameError(
    draft.name,
    props.tables.map(({ name }) => name)
  );
  const own: StudioColumn[] = draft.columns
    .filter(({ name }) => isName(name))
    .map(({ name, primaryKey }) => ({ name, type: "", primaryKey }));
  // A table may reference itself.
  const self = isName(draft.name) && !error;

  return (
    <FormPanel
      {...props}
      title="New table"
      submit="Create table"
      incomplete={
        !draft.name ||
        !!error ||
        names.some((name) => !isName(name)) ||
        draft.foreignKeys.some(isOpen)
      }
      checked={() => checkStructure(() => createTable(draft), props.dialect)}
      done={{ text: `Created table ${draft.name}`, open: draft.name }}
    >
      <NameField
        value={draft.name}
        error={error}
        onChange={(name) => put({ name })}
      />
      <fieldset className="tsqs-list">
        <legend>Columns</legend>
        {draft.columns.map((column, index) => {
          const wrong = nameError(
            column.name,
            names.filter((_, at) => at !== index)
          );
          return (
            <div key={ids[index]} className="tsqs-group">
              <div className="tsqs-pair">
                <input
                  className="tsqs-input"
                  aria-label="Column name"
                  placeholder="column_name"
                  value={column.name}
                  aria-invalid={wrong ? true : undefined}
                  onChange={(event) =>
                    putColumn(index, { name: event.target.value })
                  }
                />
                <button
                  type="button"
                  className="tsqs-button tsqs-ghost tsqs-icon"
                  aria-label={`Remove column ${column.name}`}
                  title="Remove column"
                  disabled={draft.columns.length === 1}
                  onClick={() => {
                    setIds(ids.filter((_, at) => at !== index));
                    put({
                      columns: draft.columns.filter((_, at) => at !== index),
                    });
                  }}
                >
                  <Icon name="close" />
                </button>
              </div>
              {wrong && <small className="tsqs-error">{wrong}</small>}
              <TypeFields
                value={column.type}
                options={options}
                onChange={(type) => putColumn(index, { type })}
              />
              <div className="tsqs-checks">
                <Check
                  checked={column.primaryKey}
                  onChange={(primaryKey) => putColumn(index, { primaryKey })}
                >
                  Primary key
                </Check>
                <Check
                  checked={column.nullable && !column.primaryKey}
                  disabled={column.primaryKey}
                  onChange={(nullable) => putColumn(index, { nullable })}
                >
                  Can be NULL
                </Check>
              </div>
            </div>
          );
        })}
        <button
          type="button"
          className="tsqs-button"
          onClick={() => {
            setIds([...ids, next]);
            setNext(next + 1);
            put({
              columns: [
                ...draft.columns,
                {
                  name: "",
                  type: newType(),
                  nullable: true,
                  primaryKey: false,
                },
              ],
            });
          }}
        >
          <Icon name="plus" />
          Add column
        </button>
      </fieldset>
      <fieldset className="tsqs-list">
        <legend>Foreign keys</legend>
        {draft.foreignKeys.map((foreignKey, index) => (
          <ReferenceFields
            key={index}
            {...props}
            tables={
              self ? [{ name: draft.name }, ...props.tables] : props.tables
            }
            columns={
              self ? { ...props.columns, [draft.name]: own } : props.columns
            }
            own={own}
            value={foreignKey}
            onChange={(value) => putKey(index, value)}
            onRemove={() => putKey(index, null)}
          />
        ))}
        <button
          type="button"
          className="tsqs-button"
          onClick={() =>
            put({ foreignKeys: [...draft.foreignKeys, newReference()] })
          }
        >
          <Icon name="plus" />
          Add foreign key
        </button>
      </fieldset>
    </FormPanel>
  );
}

const newReference = (own = ""): ReferenceDraft => ({
  table: "",
  columns: [{ own, other: "" }],
  onDelete: "NO ACTION",
  onUpdate: "NO ACTION",
});

/** Something of the foreign key has not been picked yet. */
const isOpen = (value: ReferenceDraft | null) =>
  value !== null &&
  (!value.table || value.columns.some(({ own, other }) => !own || !other));

interface ReferenceFieldsProps
  extends Pick<
    StructurePanelProps,
    "tables" | "columns" | "onNeedColumns" | "options"
  > {
  value: ReferenceDraft;
  /** Columns to pick from. Absent when the key belongs to one new column. */
  own?: StudioColumn[];
  onChange: (value: ReferenceDraft) => void;
  onRemove?: () => void;
}

function ReferenceFields(props: ReferenceFieldsProps) {
  const { value, own, options, onChange, onNeedColumns } = props;
  const { table } = value;
  const others = props.columns[table];
  const missing = table !== "" && !others;
  useEffect(() => {
    if (missing) onNeedColumns(table);
  }, [missing, table, onNeedColumns]);

  // Most foreign keys point at the primary key, so it is picked first.
  const key = others?.filter((column) => column.primaryKey);
  const suggested =
    key?.length === 1 &&
    value.columns.length === 1 &&
    value.columns[0]!.other === ""
      ? key[0]!.name
      : null;
  useEffect(() => {
    if (suggested !== null)
      onChange({
        ...value,
        columns: [{ ...value.columns[0]!, other: suggested }],
      });
    // Runs only when a suggestion appears.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [suggested]);

  const putPair = (
    index: number,
    pair: Partial<{ own: string; other: string }>
  ) =>
    onChange({
      ...value,
      columns: value.columns.map((item, at) =>
        at === index ? { ...item, ...pair } : item
      ),
    });
  const target = (index: number) => (
    <ColumnSelect
      label="Referenced column"
      columns={others ?? []}
      value={value.columns[index]!.other}
      onChange={(other) => putPair(index, { other })}
    />
  );
  const action = (label: string, field: "onDelete" | "onUpdate") => (
    <Field label={label}>
      <select
        className="tsqs-input"
        value={value[field]}
        onChange={(event) =>
          onChange({
            ...value,
            [field]: event.target.value as ReferenceDraft["onDelete"],
          })
        }
      >
        {options.referentialActions.map((item) => (
          <option key={item} value={item}>
            {item.toLowerCase()}
          </option>
        ))}
      </select>
    </Field>
  );

  return (
    <div className="tsqs-group">
      <Field label="References table">
        <select
          className="tsqs-input"
          value={table}
          onChange={(event) =>
            onChange({
              ...value,
              table: event.target.value,
              columns: value.columns.map((pair) => ({ ...pair, other: "" })),
            })
          }
        >
          <option value="" disabled>
            Pick a table
          </option>
          {props.tables
            .filter((item) => !item.readOnly)
            .map(({ name }) => (
              <option key={name}>{name}</option>
            ))}
        </select>
      </Field>
      {value.columns.map((pair, index) => (
        <div key={index} className="tsqs-pair">
          {own && (
            <>
              <ColumnSelect
                label="Column"
                columns={own}
                value={pair.own}
                onChange={(name) => putPair(index, { own: name })}
              />
              <span aria-hidden="true">→</span>
            </>
          )}
          {own ? target(index) : <Field label="Column">{target(index)}</Field>}
          {value.columns.length > 1 && (
            <button
              type="button"
              className="tsqs-button tsqs-ghost tsqs-icon"
              aria-label="Remove this pair of columns"
              onClick={() =>
                onChange({
                  ...value,
                  columns: value.columns.filter((_, at) => at !== index),
                })
              }
            >
              <Icon name="close" />
            </button>
          )}
        </div>
      ))}
      {own && (
        <button
          type="button"
          className="tsqs-link"
          onClick={() =>
            onChange({
              ...value,
              columns: [...value.columns, { own: "", other: "" }],
            })
          }
        >
          Add another pair of columns
        </button>
      )}
      <div className="tsqs-pair">
        {action("On delete", "onDelete")}
        {action("On update", "onUpdate")}
      </div>
      {props.onRemove && (
        <button type="button" className="tsqs-link" onClick={props.onRemove}>
          Remove this foreign key
        </button>
      )}
    </div>
  );
}

function ColumnSelect(props: {
  label: string;
  columns: StudioColumn[];
  value: string;
  onChange: (name: string) => void;
}) {
  return (
    <select
      className="tsqs-input"
      aria-label={props.label}
      value={props.value}
      onChange={(event) => props.onChange(event.target.value)}
    >
      <option value="" disabled>
        {props.label}
      </option>
      {props.columns.map(({ name }) => (
        <option key={name}>{name}</option>
      ))}
    </select>
  );
}

function TypeFields(props: {
  value: TypeDraft;
  options: StructureOptions;
  onChange: (value: TypeDraft) => void;
}) {
  const { value, onChange } = props;
  const number = (
    field: "length" | "precision" | "scale",
    label: string,
    placeholder?: string
  ) => (
    <Field label={label}>
      <input
        className="tsqs-input"
        inputMode="numeric"
        placeholder={placeholder}
        value={value[field]}
        onChange={(event) =>
          onChange({ ...value, [field]: event.target.value })
        }
      />
    </Field>
  );
  return (
    <div className="tsqs-pair">
      <Field label="Type">
        <select
          className="tsqs-input"
          value={value.kind}
          onChange={(event) =>
            onChange({
              ...value,
              kind: event.target.value as TypeDraft["kind"],
            })
          }
        >
          {props.options.types.map((type) => (
            <option key={type}>{type}</option>
          ))}
        </select>
      </Field>
      {value.kind === "string" && number("length", "Longest text", "No limit")}
      {value.kind === "decimal" && (
        <>
          {number("precision", "Digits")}
          {number("scale", "Decimals")}
        </>
      )}
    </div>
  );
}

function NameField(props: {
  label?: string;
  value: string;
  error?: string;
  placeholder?: string;
  autoFocus?: boolean;
  onChange: (value: string) => void;
}) {
  const { label = "Name", error, autoFocus = true } = props;
  return (
    <Field label={label} error={error}>
      <input
        className="tsqs-input"
        value={props.value}
        placeholder={props.placeholder}
        aria-invalid={error ? true : undefined}
        autoComplete="off"
        spellCheck={false}
        autoFocus={autoFocus}
        onChange={(event) => props.onChange(event.target.value.trim())}
      />
    </Field>
  );
}

function Field(props: {
  label: string;
  hint?: string;
  error?: string;
  children: ReactNode;
}) {
  return (
    <div className="tsqs-field">
      <label className="tsqs-field">
        <strong>{props.label}</strong>
        {props.children}
      </label>
      {props.error ? (
        <small className="tsqs-error" role="alert">
          {props.error}
        </small>
      ) : (
        props.hint && <small className="tsqs-muted">{props.hint}</small>
      )}
    </div>
  );
}

function Check(props: {
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
  children: ReactNode;
}) {
  return (
    <label className="tsqs-check">
      <input
        type="checkbox"
        checked={props.checked}
        disabled={props.disabled}
        onChange={(event) => props.onChange(event.target.checked)}
      />
      <span>{props.children}</span>
    </label>
  );
}

interface FormPanelProps extends StructurePanelProps {
  title: string;
  submit: string;
  /** Something still has to be filled in, so there is nothing to check. */
  incomplete: boolean;
  checked: () => Checked;
  done: Done;
  children: ReactNode;
}

/** The frame of every form: it shows the statement and sends it. */
function FormPanel(props: FormPanelProps) {
  const { title, incomplete, done, onSubmit } = props;
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const { query, error } = incomplete
    ? { query: undefined, error: undefined }
    : props.checked();

  const submit = async () => {
    if (!query || saving) return;
    setSaving(true);
    const failed = await onSubmit(query, done);
    // Without an error the panel is gone by now.
    if (failed === null) return;
    setSaving(false);
    setFailure(`Not saved: ${failed}`);
  };

  return (
    <aside className="tsqs-panel" aria-label={title}>
      <header>
        <h2>{title}</h2>
        <button
          type="button"
          className="tsqs-button tsqs-ghost tsqs-icon"
          aria-label="Close"
          disabled={saving}
          onClick={props.onClose}
        >
          <Icon name="close" />
        </button>
      </header>
      <form
        onChange={() => {
          setFailure(null);
          props.onStay();
          props.onDirty();
        }}
        onSubmit={(event) => {
          event.preventDefault();
          event.stopPropagation();
          void submit();
        }}
      >
        <div className="tsqs-fields">
          {props.children}
          <div className="tsqs-field">
            <span className="tsqs-muted">Sends this ts-query</span>
            {query ? (
              <pre className="tsqs-code">{toCode(query)}</pre>
            ) : error ? (
              <p className="tsqs-error" role="alert">
                {error}
              </p>
            ) : (
              <p className="tsqs-code tsqs-muted">Fill in the form first.</p>
            )}
          </div>
        </div>
        <PanelFooter
          failure={failure}
          question="Discard this form?"
          leaving={props.leaving}
          saving={saving}
          disabled={!query}
          submit={props.submit}
          onLeave={props.onLeave}
          onStay={props.onStay}
          onClose={props.onClose}
        />
      </form>
    </aside>
  );
}
