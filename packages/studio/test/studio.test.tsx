// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { StrictMode, type ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  RowsRequest,
  RowDelete,
  RowKey,
  RowUpdate,
  Source,
  StructureQuery,
  StudioColumn,
  StudioRow,
} from "../src/core/index.js";
import { ManyRowsChangedError } from "../src/core/types.js";
import {
  AccessDeniedError,
  DataStudio as RealDataStudio,
  type DataAdapter,
} from "../src/react/index.js";

// These tests watch what the component asks for, so they stand in for the
// source. core.test.ts and the browser tests cover its ts-query statements.
vi.mock("../src/core/source.js", () => ({
  createSource: (adapter: unknown) => adapter,
}));

type TestSource = Pick<Source, "listTables" | "describeTable" | "selectRows"> &
  Partial<Source>;

function DataStudio({
  adapter,
  ...props
}: Omit<ComponentProps<typeof RealDataStudio>, "adapter"> & {
  adapter: TestSource;
}) {
  return (
    <RealDataStudio
      adapter={adapter as unknown as DataAdapter}
      readOnly={!adapter.updateRow}
      {...props}
    />
  );
}

class FakeResizeObserver {
  static width = 1200;
  constructor(private readonly notify: () => void) {}
  observe(element: Element) {
    // Popovers observe their own parts, whose size does not matter here.
    if (!element.classList.contains("tsqs")) return;
    Object.defineProperty(element, "clientWidth", {
      configurable: true,
      value: FakeResizeObserver.width,
    });
    this.notify();
  }
  unobserve() {}
  disconnect() {}
}

beforeEach(() => {
  FakeResizeObserver.width = 1200;
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  // jsdom has no modal dialogs. The browser tests cover the real ones.
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const people = Array.from({ length: 60 }, (_, index) => ({
  id: index + 1,
  name: `Person ${index + 1}`,
  meta: index === 0 ? '{"a":1}' : null,
}));

function fakeAdapter(patch: Partial<TestSource> = {}) {
  const selectRows = vi.fn(async (request: RowsRequest) =>
    request.table === "people"
      ? people.slice(request.offset, request.offset + request.limit)
      : []
  );
  return {
    listTables: vi.fn(async () => [
      { name: "people", rowCount: 60 },
      { name: "empty", columns: [{ name: "email", type: "text" }] },
    ]),
    describeTable: vi.fn(async () => [
      { name: "id", type: "integer", primaryKey: true },
      { name: "name", type: "text" },
      { name: "meta", type: "json", nullable: true },
    ]),
    selectRows,
    ...patch,
  } satisfies TestSource;
}

const lastRequest = (adapter: ReturnType<typeof fakeAdapter>) =>
  vi.mocked(adapter.selectRows).mock.lastCall![0];

describe("DataStudio", () => {
  it("opens a table and pages through it", async () => {
    const user = userEvent.setup();
    const adapter = fakeAdapter();
    const onTableChange = vi.fn();
    render(
      <StrictMode>
        <DataStudio adapter={adapter} onTableChange={onTableChange} />
      </StrictMode>
    );
    await user.click(await screen.findByRole("button", { name: /^people/ }));
    expect(onTableChange).toHaveBeenCalledExactlyOnceWith("people");
    await screen.findByText("Person 1");
    expect(screen.getByText("Rows 1–25")).toBeTruthy();
    expect(screen.queryByText("Person 26")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Next" }));
    await screen.findByText("Person 26");
    await user.click(screen.getByRole("button", { name: "Next" }));
    await screen.findByText("Rows 51–60");
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "Next" }).disabled
    ).toBe(true);
  });

  it("filters tables by name and by column", async () => {
    const user = userEvent.setup();
    render(<DataStudio adapter={fakeAdapter()} />);
    const box = await screen.findByLabelText("Filter tables and columns");
    await user.type(box, "mail");
    expect(screen.queryByRole("button", { name: /^people/ })).toBeNull();
    // The matching column shows without expanding the table by hand.
    expect(screen.getByRole("button", { name: /^email/ })).toBeTruthy();
    await user.clear(box);
    await user.type(box, "nothing");
    await user.click(screen.getByRole("button", { name: "Clear filter" }));
    expect(screen.getByRole("button", { name: /^people/ })).toBeTruthy();
  });

  it("loads columns when a table is expanded", async () => {
    const user = userEvent.setup();
    const adapter = fakeAdapter();
    render(<DataStudio adapter={adapter} />);
    await user.click(await screen.findByLabelText("Show columns of people"));
    await screen.findByRole("button", { name: /^name/ });
    expect(adapter.describeTable).toHaveBeenCalledTimes(1);
    expect(adapter.selectRows).not.toHaveBeenCalled();
  });

  it("sorts in three steps and returns to the first page", async () => {
    const user = userEvent.setup();
    const adapter = fakeAdapter();
    render(<DataStudio adapter={adapter} defaultTable="people" />);
    await screen.findByText("Person 1");
    await user.click(screen.getByRole("button", { name: "Next" }));
    await screen.findByText("Person 26");
    const head = within(screen.getByRole("columnheader", { name: /name/ }));
    const sort = () => user.click(head.getByRole("button", { name: /^name/ }));
    await sort();
    expect(lastRequest(adapter)).toMatchObject({
      offset: 0,
      orderBy: [
        { column: "name", direction: "asc" },
        { column: "id", direction: "asc" },
      ],
    });
    await sort();
    expect(lastRequest(adapter).orderBy[0]!.direction).toBe("desc");
    await sort();
    expect(lastRequest(adapter).orderBy).toEqual([
      { column: "id", direction: "asc" },
    ]);
  });

  it("adds, changes and removes a filter", async () => {
    const user = userEvent.setup();
    const adapter = fakeAdapter();
    render(<DataStudio adapter={adapter} defaultTable="people" />);
    await screen.findByText("Person 1");
    await user.click(screen.getByRole("button", { name: "Filter by id" }));
    await user.selectOptions(await screen.findByLabelText("Condition"), "gt");
    await user.type(screen.getByLabelText(/^Value/), "x");
    expect(screen.getByText("Enter a number")).toBeTruthy();
    await user.clear(screen.getByLabelText(/^Value/));
    await user.type(screen.getByLabelText(/^Value/), "5{Enter}");
    await waitFor(() =>
      expect(lastRequest(adapter).filters).toEqual([
        { column: "id", operator: "gt", value: 5 },
      ])
    );

    await user.click(screen.getByTitle("Change this filter"));
    const value = await screen.findByLabelText<HTMLInputElement>(/^Value/);
    expect(value.value).toBe("5");
    await user.clear(value);
    await user.type(value, "7{Enter}");
    await waitFor(() =>
      expect(lastRequest(adapter).filters).toMatchObject([{ value: 7 }])
    );

    await user.click(screen.getByLabelText("Remove filter on id"));
    await waitFor(() => expect(lastRequest(adapter).filters).toEqual([]));
  });

  it("searches after a pause and offers to clear an empty result", async () => {
    const user = userEvent.setup();
    const adapter = fakeAdapter({
      selectRows: vi.fn(async (request: RowsRequest) =>
        request.search ? [] : people.slice(0, request.limit)
      ),
    });
    render(<DataStudio adapter={adapter} defaultTable="people" />);
    await screen.findByText("Person 1");
    const before = vi.mocked(adapter.selectRows).mock.calls.length;
    await user.type(screen.getByLabelText("Search rows"), "nobody");
    await screen.findByText("No rows match");
    expect(vi.mocked(adapter.selectRows).mock.calls.length).toBe(before + 1);
    expect(lastRequest(adapter).search).toEqual({
      text: "nobody",
      columns: ["name"],
    });
    await user.click(
      screen.getByRole("button", { name: "Clear search and filters" })
    );
    await screen.findByText("Person 1");
  });

  it("hides columns and keeps the last one", async () => {
    const user = userEvent.setup();
    render(<DataStudio adapter={fakeAdapter()} defaultTable="people" />);
    await screen.findByText("Person 1");
    await user.click(screen.getByRole("button", { name: "Columns" }));
    await user.click(await screen.findByRole("checkbox", { name: /name/ }));
    expect(screen.queryByText("Person 1")).toBeNull();
    await user.click(screen.getByRole("checkbox", { name: /meta/ }));
    expect(
      screen.getByRole<HTMLInputElement>("checkbox", { name: /id/ }).disabled
    ).toBe(true);
    await user.click(screen.getByRole("button", { name: "Show all columns" }));
    expect(screen.getByText("Person 1")).toBeTruthy();
  });

  it("shows a whole row", async () => {
    const user = userEvent.setup();
    render(<DataStudio adapter={fakeAdapter()} defaultTable="people" />);
    await user.click(await screen.findByLabelText("Open row 1"));
    const panel = within(screen.getByRole("complementary", { name: "Row" }));
    expect(panel.getByRole("heading").textContent).toBe("people 1");
    expect(panel.getByText(/"a": 1/)).toBeTruthy();
    await user.click(panel.getByLabelText("Close row"));
    expect(screen.queryByRole("complementary")).toBeNull();
  });

  it("tells an empty table, a failure and missing access apart", async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <DataStudio adapter={fakeAdapter()} defaultTable="empty" />
    );
    await screen.findByText("This table is empty");

    let fail = true;
    const flaky = fakeAdapter({
      selectRows: vi.fn(async () => {
        if (fail) throw new Error("Timed out");
        return people.slice(0, 1);
      }),
    });
    rerender(<DataStudio adapter={flaky} defaultTable="people" />);
    await screen.findByText("Timed out");
    fail = false;
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByText("Person 1");

    const denied = fakeAdapter({
      describeTable: vi.fn(async () => {
        throw new AccessDeniedError();
      }),
    });
    rerender(<DataStudio adapter={denied} defaultTable="people" />);
    await screen.findByText("You do not have access to this table");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("lets the user take back a sorting that the database refuses", async () => {
    const user = userEvent.setup();
    const adapter = fakeAdapter({
      selectRows: vi.fn(async ({ orderBy }) => {
        if (orderBy[0]?.column === "name") throw new Error("cannot sort");
        return people;
      }),
    });
    render(<DataStudio adapter={adapter} defaultTable="people" />);
    await screen.findByText("Person 1");
    await user.click(screen.getByRole("button", { name: /^name/ }));
    await screen.findByText("cannot sort");
    await user.click(screen.getByRole("button", { name: "Clear sorting" }));
    await screen.findByText("Person 1");
  });

  it("opens the default table when the list of tables fails", async () => {
    const adapter = fakeAdapter({
      listTables: vi.fn(async () => {
        throw new Error("no list");
      }),
    });
    render(<DataStudio adapter={adapter} defaultTable="people" />);
    await screen.findByText("Person 1");
    expect(screen.getByText("no list")).toBeTruthy();
  });

  it("ignores a late answer of a table that was left", async () => {
    const user = userEvent.setup();
    let answer!: (rows: typeof people) => void;
    const signals: AbortSignal[] = [];
    const adapter = fakeAdapter({
      selectRows: vi.fn((request, { signal }) => {
        signals.push(signal);
        return request.table === "people"
          ? new Promise<typeof people>((resolve) => (answer = resolve))
          : Promise.resolve([]);
      }),
    });
    render(<DataStudio adapter={adapter} defaultTable="people" />);
    await waitFor(() => expect(adapter.selectRows).toHaveBeenCalled());
    await user.click(screen.getByRole("button", { name: /^empty/ }));
    expect(signals[0]!.aborted).toBe(true);
    answer(people);
    await screen.findByText("This table is empty");
    expect(screen.queryByText("Person 1")).toBeNull();
  });

  it("exports every matching row and drops the message with the table", async () => {
    const user = userEvent.setup();
    URL.createObjectURL = vi.fn(() => "blob:csv");
    URL.revokeObjectURL = vi.fn();
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {});
    render(<DataStudio adapter={fakeAdapter()} defaultTable="people" />);
    await screen.findByText("Person 1");
    await user.click(screen.getByRole("button", { name: "Export CSV" }));
    await screen.findByText(/^Exported \d+ rows of people, every matching row/);
    expect(click).toHaveBeenCalledOnce();
    await user.click(screen.getByRole("button", { name: /^empty/ }));
    expect(screen.queryByText(/^Exported/)).toBeNull();
    click.mockRestore();
  });

  it("shows one pane at a time when it is narrow", async () => {
    FakeResizeObserver.width = 390;
    const user = userEvent.setup();
    render(<DataStudio adapter={fakeAdapter()} />);
    await user.click(await screen.findByRole("button", { name: /^people/ }));
    await screen.findByText("Person 1");
    expect(screen.queryByRole("navigation")).toBeNull();
    await user.click(screen.getByLabelText("Open row 1"));
    expect(screen.queryByRole("table")).toBeNull();
    await user.click(screen.getByLabelText("Close row"));
    await user.click(screen.getByLabelText("Back to tables"));
    expect(screen.getByRole("navigation")).toBeTruthy();
  });
});

describe("editing", () => {
  /** Two rows in memory, which other people can change through `rows`. */
  function editableAdapter() {
    const rows: StudioRow[] = [
      { id: 1, name: "Ann", age: 30, note: null, meta: '{"a":1}' },
      { id: 2, name: "Bob", age: 40, note: "x", meta: null },
    ];
    const updateRow = vi.fn(async ({ key, set, expected }: RowUpdate) => {
      const row = rows.find((item) => item.id === key.id);
      if (!row) return false;
      for (const [name, value] of Object.entries(expected))
        if (row[name] !== value) return false;
      Object.assign(row, set);
      return true;
    });
    const insertRow = vi.fn(async (_: string, values: StudioRow) => {
      rows.push({ id: rows.length + 1, ...values });
    });
    const deleteRow = vi.fn(async ({ key, expected }: RowDelete) => {
      const index = rows.findIndex((item) => item.id === key.id);
      if (index < 0) return false;
      for (const [name, value] of Object.entries(expected))
        if ((rows[index]![name] ?? null) !== value) return false;
      rows.splice(index, 1);
      return true;
    });
    const adapter = {
      insertRow,
      deleteRow,
      listTables: async () => [
        { name: "users" },
        { name: "log" },
        { name: "locked", readOnly: true },
      ],
      describeTable: async (table: string) => [
        {
          name: "id",
          type: "integer",
          primaryKey: table !== "log",
          autoIncrement: true,
        },
        { name: "name", type: "text", nullable: false },
        { name: "age", type: "integer" },
        { name: "note", type: "text", nullable: true },
        { name: "state", type: "text", nullable: true, default: "'new'" },
        { name: "active", type: "boolean", nullable: true, default: "true" },
        { name: "meta", type: "json", nullable: true },
      ],
      selectRows: vi.fn(async () => rows.map((row) => ({ ...row }))),
      selectRow: vi.fn(async ({ key }: RowKey) => {
        const row = rows.find((item) => item.id === key.id);
        return row ? { ...row } : null;
      }),
      listIndexes: vi.fn(async () => [
        { name: "log_age_idx", unique: false, primaryKey: false, columns: "age DESC" },
      ]),
      updateRow,
    } satisfies TestSource;
    return { adapter, rows, updateRow };
  }

  const setup = async (table = "users") => {
    const user = userEvent.setup();
    const source = editableAdapter();
    render(
      <StrictMode>
        <DataStudio adapter={source.adapter} defaultTable={table} />
      </StrictMode>
    );
    await screen.findByText("Ann");
    return { user, ...source };
  };

  it("saves a cell with Enter and takes the change back", async () => {
    const { user, rows, updateRow } = await setup();
    await user.dblClick(screen.getByText("Ann"));
    const input = screen.getByLabelText<HTMLInputElement>("Edit name");
    expect(document.activeElement).toBe(input);
    await user.keyboard("Eva{Enter}");
    await screen.findByText("Saved name");
    expect(updateRow).toHaveBeenCalledExactlyOnceWith({
      table: "users",
      key: { id: 1 },
      set: { name: "Eva" },
      expected: { name: "Ann" },
      text: ["name"],
    });
    expect(screen.queryByLabelText("Edit name")).toBeNull();
    expect(screen.getByText("Eva")).toBeTruthy();
    expect(screen.queryByRole("complementary")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Undo" }));
    await screen.findByText("Change undone");
    expect(rows[0]!.name).toBe("Ann");
    await screen.findByText("Ann");
  });

  it("saves a cell when it is left, and only when it changed", async () => {
    const { user, rows, updateRow } = await setup();
    await user.dblClick(screen.getByText("30"));
    await user.click(screen.getByRole("heading", { name: "users" }));
    expect(screen.queryByLabelText("Edit age")).toBeNull();
    await user.dblClick(screen.getByText("30"));
    await user.keyboard("31");
    await user.click(screen.getByRole("heading", { name: "users" }));
    await screen.findByText("Saved age");
    expect(updateRow).toHaveBeenCalledOnce();
    expect(rows[0]!.age).toBe(31);
  });

  it("cancels with Escape and keeps a wrong value open", async () => {
    const { user, updateRow } = await setup();
    await user.dblClick(screen.getByText("30"));
    await user.keyboard("abc{Enter}");
    expect(screen.getByText("Enter a number")).toBeTruthy();
    await user.keyboard("{Escape}");
    expect(screen.getByText("30")).toBeTruthy();
    expect(updateRow).not.toHaveBeenCalled();
  });

  it("sets NULL from a cell", async () => {
    const { user, rows, updateRow } = await setup();
    await user.dblClick(screen.getByText("x"));
    await user.click(screen.getByRole("button", { name: "Set NULL" }));
    await screen.findByText("Saved note");
    expect(rows[1]!.note).toBeNull();
    expect(updateRow).toHaveBeenCalledOnce();
  });

  it("adds a row with the values that were filled in", async () => {
    const { user, adapter } = await setup();
    await user.click(screen.getByRole("button", { name: "Add row" }));
    const form = within(screen.getByRole("complementary", { name: "New row" }));
    const field = (name: string) =>
      form.getByLabelText<HTMLInputElement>(name, { exact: true });
    const submit = form.getByRole<HTMLButtonElement>("button", { name: "Add row" });
    expect(field("id").placeholder).toBe("Assigned by the database");
    expect(field("name").placeholder).toBe("Required");
    expect(field("note").placeholder).toBe("NULL");
    expect(field("state").placeholder).toBe("Default: 'new'");
    expect(submit.disabled).toBe(true);
    await user.type(field("age"), "x");
    expect(form.getByText("Enter a number")).toBeTruthy();
    expect(submit.disabled).toBe(true);
    // A cleared number is left out, a cleared text is an empty text.
    await user.clear(field("age"));
    expect(submit.disabled).toBe(true);
    await user.type(field("name"), "Eva");
    await user.type(field("note"), "n");
    await user.clear(field("note"));
    expect(form.getByText("Saved as an empty text")).toBeTruthy();
    await user.click(form.getByLabelText("state is NULL"));
    await user.click(submit);
    await screen.findByText("Row added");
    expect(adapter.insertRow).toHaveBeenCalledExactlyOnceWith("users", {
      name: "Eva",
      note: "",
      state: null,
    });
    expect(screen.queryByRole("complementary")).toBeNull();
    await screen.findByText("Eva");
  });

  it("picks a value or the default in the form for a new row", async () => {
    const { user, adapter } = await setup("log");
    // A table without a primary key takes new rows too.
    await user.click(screen.getByRole("button", { name: "Add row" }));
    const list = screen.getByLabelText("active");
    expect(
      within(list).getAllByRole("option").map((item) => item.textContent)
    ).toEqual(["Default: true", "NULL", "true", "false"]);
    await user.selectOptions(list, "NULL");
    await user.selectOptions(list, "Default: true");
    await user.selectOptions(list, "false");
    const form = within(screen.getByRole("complementary"));
    await user.click(form.getByRole("button", { name: "Add row" }));
    await screen.findByText("Row added");
    expect(adapter.insertRow).toHaveBeenCalledExactlyOnceWith("log", {
      active: false,
    });
  });

  it("keeps a refused new row and asks before it is dropped", async () => {
    const { user, adapter } = await setup();
    adapter.insertRow.mockRejectedValueOnce(new Error("name is missing"));
    await user.click(screen.getByRole("button", { name: "Add row" }));
    const form = within(screen.getByRole("complementary"));
    await user.type(form.getByLabelText("age"), "5");
    await user.click(form.getByRole("button", { name: "Add row" }));
    await screen.findByText("Not added: name is missing");
    expect(form.getByLabelText<HTMLInputElement>("age").value).toBe("5");
    await user.click(screen.getByLabelText("Edit row 1"));
    expect(screen.getByText("Discard the new row?")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Discard" }));
    expect(screen.getByRole("complementary", { name: "Row" })).toBeTruthy();
  });

  it("deletes a row after a question", async () => {
    const { user, adapter, rows } = await setup();
    await user.click(screen.getByLabelText("Edit row 1"));
    await user.click(screen.getByRole("button", { name: "Delete row" }));
    let dialog = within(screen.getByRole("alertdialog", { name: "Delete users 1?" }));
    await user.click(dialog.getByRole("button", { name: "Cancel" }));
    expect(adapter.deleteRow).not.toHaveBeenCalled();

    // Somebody else changes the row meanwhile.
    rows[0]!.name = "Anna";
    await user.click(screen.getByRole("button", { name: "Delete row" }));
    dialog = within(screen.getByRole("alertdialog"));
    await user.click(dialog.getByRole("button", { name: "Delete row" }));
    await dialog.findByText(
      "Not deleted: the row has changed since it was loaded."
    );
    expect(rows).toHaveLength(2);
    await user.click(dialog.getByRole("button", { name: "Cancel" }));
    await screen.findByText("Anna");
    await user.click(screen.getByRole("button", { name: "Delete row" }));
    dialog = within(screen.getByRole("alertdialog"));
    await user.click(dialog.getByRole("button", { name: "Delete row" }));
    await screen.findByText("Row deleted");
    expect(rows.map((row) => row.id)).toEqual([2]);
    expect(screen.queryByRole("complementary")).toBeNull();
    await waitFor(() => expect(screen.queryByText("Anna")).toBeNull());
  });

  it("deletes the selected rows and keeps the ones that changed", async () => {
    const { user, rows } = await setup();
    await user.click(screen.getByLabelText("Select row 2"));
    const all = screen.getByLabelText<HTMLInputElement>(
      "Select all rows on this page"
    );
    expect(all.indeterminate).toBe(true);
    screen.getByText("1 selected");
    await user.click(all);
    screen.getByText("2 selected");
    await user.click(screen.getByLabelText("Edit row 1"));

    rows[1]!.name = "Robert";
    await user.click(screen.getByRole("button", { name: "Delete rows" }));
    const dialog = within(
      screen.getByRole("alertdialog", { name: "Delete 2 rows of users?" })
    );
    await user.click(dialog.getByRole("button", { name: "Delete 2 rows" }));
    await dialog.findByText(
      "Not deleted: 1 of 2 rows. The row has changed since it was loaded."
    );
    expect(rows.map((row) => row.id)).toEqual([2]);
    // The form of a deleted row closes, and the other row stays selected.
    expect(screen.queryByRole("complementary")).toBeNull();
    screen.getByRole("alertdialog", { name: "Delete users 2?" });
    await user.click(dialog.getByRole("button", { name: "Cancel" }));
    await screen.findByText("Robert");
    screen.getByText("1 selected");
    await user.click(screen.getByLabelText("Clear selection"));
    expect(screen.queryByText("1 selected")).toBeNull();
  });

  it("stops at once when deleting is not allowed", async () => {
    const { user, adapter } = await setup();
    adapter.deleteRow.mockRejectedValue(new AccessDeniedError());
    await user.click(screen.getByLabelText("Select all rows on this page"));
    await user.click(screen.getByRole("button", { name: "Delete rows" }));
    await user.click(screen.getByRole("button", { name: "Delete 2 rows" }));
    await screen.findByText(/^Not deleted: 2 of 2 rows. You do not have access/);
    expect(adapter.deleteRow).toHaveBeenCalledTimes(1);
  });

  it("forgets the selection when other rows are shown", async () => {
    const { user } = await setup();
    await user.click(screen.getByLabelText("Select row 1"));
    await user.type(screen.getByLabelText("Search rows"), "n");
    expect(screen.queryByText("1 selected")).toBeNull();
  });

  it("offers neither where the table cannot be changed", async () => {
    const { user } = await setup("log");
    expect(screen.queryByRole("checkbox")).toBeNull();
    await user.click(screen.getByLabelText("Open row 1"));
    expect(screen.queryByRole("button", { name: "Delete row" })).toBeNull();
    await user.click(screen.getByRole("button", { name: /^locked/ }));
    await screen.findByText("Ann");
    expect(screen.queryByRole("button", { name: "Add row" })).toBeNull();
  });

  describe("a boolean", () => {
    const open = async (
      patch: Partial<StudioColumn> = {},
      value: unknown = true
    ) => {
      const user = userEvent.setup();
      const stored: StudioRow = { id: 1, name: "Ann", active: value };
      const updateRow = vi.fn(async ({ set }: RowUpdate) => {
        Object.assign(stored, set);
        return true;
      });
      render(
        <StrictMode>
          <DataStudio
            adapter={fakeAdapter({
              describeTable: async () => [
                { name: "id", type: "integer", primaryKey: true },
                { name: "name", type: "text" },
                { name: "active", type: "boolean", nullable: true, ...patch },
              ],
              selectRows: async () => [{ ...stored }],
              updateRow,
            })}
            defaultTable="people"
          />
        </StrictMode>
      );
      await screen.findByText("Ann");
      const edit = async (text: string) => {
        await user.dblClick(screen.getByText(text, { selector: "td span" }));
        return within(screen.getByRole("group", { name: "Edit active" }));
      };
      const sent = () => updateRow.mock.lastCall![0];
      return { user, updateRow, edit, sent };
    };
    const names = (
      group: { getAllByRole: (role: string) => HTMLElement[] },
      role = "button"
    ) => group.getAllByRole(role).map((item) => item.textContent);

    it("is picked in a cell", async () => {
      const { user, updateRow, edit, sent } = await open();
      let group = await edit("true");
      expect(names(group)).toEqual(["true", "false", "NULL"]);
      expect(screen.queryByRole("textbox", { name: "Edit active" })).toBeNull();
      await user.click(group.getByRole("button", { name: "false" }));
      await screen.findByText("Saved active");
      expect(sent()).toMatchObject({
        set: { active: false },
        expected: { active: true },
      });
      // With the keyboard: from false to NULL.
      group = await edit("false");
      expect(document.activeElement?.textContent).toBe("false");
      await user.keyboard("{ArrowRight}{Enter}");
      await screen.findByText("NULL");
      expect(sent().set).toEqual({ active: null });
      group = await edit("NULL");
      await user.click(group.getByRole("button", { name: "true" }));
      await screen.findByText("true");
      expect(sent()).toMatchObject({
        set: { active: true },
        expected: { active: null },
      });
      expect(updateRow).toHaveBeenCalledTimes(3);
    });

    it("stays as it is without a pick", async () => {
      const { user, updateRow, edit } = await open({ nullable: false });
      const group = await edit("true");
      expect(names(group)).toEqual(["true", "false"]);
      await user.keyboard("{Escape}");
      expect(screen.queryByRole("group", { name: "Edit active" })).toBeNull();
      await edit("true");
      await user.click(screen.getByRole("heading", { name: "people" }));
      expect(screen.queryByRole("group", { name: "Edit active" })).toBeNull();
      await user.click((await edit("true")).getByRole("button", { name: "true" }));
      expect(screen.queryByRole("group", { name: "Edit active" })).toBeNull();
      expect(updateRow).not.toHaveBeenCalled();
    });

    it("stays open when the pick is refused", async () => {
      const { user, updateRow, edit } = await open();
      updateRow.mockRejectedValueOnce(new Error("not allowed"));
      const group = await edit("true");
      await user.click(group.getByRole("button", { name: "false" }));
      await screen.findByText("Not saved: not allowed");
      await user.click(group.getByRole("button", { name: "false" }));
      await screen.findByText("Saved active");
    });

    it("is picked in the form", async () => {
      const { user, sent } = await open();
      const list = async () => {
        await user.click(screen.getByLabelText("Edit row 1"));
        return screen.getByRole("combobox", { name: "active" });
      };
      expect(names(within(await list()), "option")).toEqual([
        "NULL",
        "true",
        "false",
      ]);
      expect(screen.queryByLabelText("active is NULL")).toBeNull();
      await user.selectOptions(screen.getByLabelText("active"), "NULL");
      await user.click(screen.getByRole("button", { name: "Save row" }));
      await screen.findByText("Saved active");
      expect(sent().set).toEqual({ active: null });
      await user.selectOptions(await list(), "false");
      await user.click(screen.getByRole("button", { name: "Save row" }));
      await waitFor(() => expect(sent().set).toEqual({ active: false }));
    });

    it("shows another number of a tinyint(1) and can replace it", async () => {
      const { user, edit, sent } = await open({ type: "tinyint(1)" }, 2);
      await user.click(screen.getByLabelText("Edit row 1"));
      expect(
        screen.getByRole<HTMLSelectElement>("combobox", { name: "active" }).value
      ).toBe("2");
      await user.click(screen.getByRole("button", { name: "Cancel" }));
      const group = await edit("2");
      await user.click(group.getByRole("button", { name: "true" }));
      await screen.findByText("Saved active");
      expect(sent()).toMatchObject({
        set: { active: true },
        expected: { active: 2 },
      });
    });
  });

  describe("a field for the type", () => {
    const open = async (patch: Partial<StudioColumn>, value: unknown) => {
      const user = userEvent.setup();
      const stored: StudioRow = { id: 1, value };
      const updateRow = vi.fn(async ({ set }: RowUpdate) => {
        Object.assign(stored, set);
        return true;
      });
      const selectRows = vi.fn(async (_: RowsRequest) => [{ ...stored }]);
      const columns: StudioColumn[] = [
        { name: "id", type: "integer", primaryKey: true },
        { name: "value", type: "text", nullable: true, ...patch },
      ];
      render(
        <StrictMode>
          <DataStudio
            adapter={fakeAdapter({
              describeTable: async () => columns,
              selectRows,
              updateRow,
            })}
            defaultTable="people"
          />
        </StrictMode>
      );
      const shown = String(value ?? "NULL");
      const edit = async (text = shown) => {
        await user.dblClick(await screen.findByText(text, { selector: "td span" }));
        return screen.getByLabelText<HTMLInputElement>("Edit value");
      };
      const form = async () => {
        await user.click(await screen.findByLabelText("Edit row 1"));
        return screen.getByLabelText<HTMLInputElement>("value");
      };
      return { user, updateRow, selectRows, edit, form };
    };
    const options = (list: HTMLElement) =>
      within(list).getAllByRole("option").map((item) => item.textContent);
    const status = { type: "enum('new','paid','')" };

    it("lists the values of an enum in a cell and saves the pick", async () => {
      const { user, updateRow, edit } = await open(status, "new");
      const list = await edit();
      expect(options(list)).toEqual(["NULL", "new", "paid", "(empty)"]);
      await user.selectOptions(list, "NULL");
      await screen.findByText("Saved value");
      expect(updateRow.mock.lastCall![0].set).toEqual({ value: null });
      // An empty text is a value of its own, not NULL.
      await user.selectOptions(await edit("NULL"), "(empty)");
      await waitFor(() => expect(updateRow).toHaveBeenCalledTimes(2));
      expect(updateRow.mock.lastCall![0]).toMatchObject({
        set: { value: "" },
        expected: { value: null },
      });
    });

    it("waits for Enter when the keyboard steps through the list", async () => {
      const { user, updateRow, edit } = await open(status, "new");
      const list = await edit();
      fireEvent.keyDown(list, { key: "ArrowDown" });
      fireEvent.change(list, { target: { value: "=paid" } });
      expect(updateRow).not.toHaveBeenCalled();
      await user.keyboard("{Enter}");
      await waitFor(() => expect(updateRow).toHaveBeenCalledOnce());
      expect(updateRow.mock.lastCall![0].set).toEqual({ value: "paid" });
    });

    it("keeps a value that is not in the list", async () => {
      const { user, updateRow, edit, form } = await open(
        { values: ["new"], nullable: false },
        "legacy"
      );
      expect(options(await edit())).toEqual(["new", "legacy"]);
      await user.click(screen.getByRole("heading", { name: "people" }));
      expect(updateRow).not.toHaveBeenCalled();
      const list = await form();
      expect(list.value).toBe("=legacy");
      await user.selectOptions(list, "new");
      expect(screen.getByText("Was: legacy")).toBeTruthy();
      await user.click(screen.getByRole("button", { name: "Save row" }));
      await waitFor(() =>
        expect(updateRow.mock.lastCall![0].set).toEqual({ value: "new" })
      );
    });

    it("lists the values of an enum in a filter", async () => {
      const { user, selectRows, edit } = await open(
        { type: "text", values: ["new", "paid"] },
        "new"
      );
      await edit();
      await user.keyboard("{Escape}");
      await user.click(screen.getByRole("button", { name: "Filter by value" }));
      const field = () => screen.getByLabelText("Value");
      expect(options(field())).toEqual(["new", "paid"]);
      // A text can still be searched by a part of it.
      await user.selectOptions(screen.getByLabelText("Condition"), "contains");
      await user.clear(field());
      await user.type(field(), "ai");
      await user.selectOptions(screen.getByLabelText("Condition"), "equals");
      await user.selectOptions(field(), "paid");
      await user.click(screen.getByRole("button", { name: "Apply filter" }));
      await waitFor(() => expect(selectRows).toHaveBeenCalledTimes(2));
      expect(selectRows.mock.lastCall![0].filters).toEqual([
        { column: "value", operator: "equals", value: "paid" },
      ]);
    });

    it("keeps every digit of a number", async () => {
      const { user, updateRow, edit } = await open(
        { type: "numeric(30,10)" },
        "7"
      );
      const field = await edit();
      expect([field.type, field.inputMode]).toEqual(["text", "decimal"]);
      await user.clear(field);
      await user.type(field, "12345678901234567890.0123456789");
      await user.click(screen.getByLabelText("Change the sign of value"));
      // The button must not take the focus, which would save the cell.
      expect(updateRow).not.toHaveBeenCalled();
      await user.keyboard("{Enter}");
      await screen.findByText("Saved value");
      expect(updateRow.mock.lastCall![0].set).toEqual({
        value: "-12345678901234567890.0123456789",
      });
    });

    it("offers no minus and no decimals where the type has none", async () => {
      const { form } = await open({ type: "bigint unsigned" }, 1);
      expect((await form()).inputMode).toBe("numeric");
      expect(screen.queryByLabelText("Change the sign of value")).toBeNull();
    });

    it("takes a day from the calendar and keeps the exact time", async () => {
      const { user, updateRow, edit } = await open(
        { type: "timestamptz" },
        "2026-12-20 14:30:17.123456+01"
      );
      const field = await edit();
      const picker = screen.getByLabelText<HTMLInputElement>(
        "Pick a date for value"
      );
      expect(picker.value).toBe("2026-12-20T14:30");
      await user.click(picker);
      fireEvent.change(picker, { target: { value: "2027-01-31T14:30" } });
      expect(field.value).toBe("2027-01-31 14:30:17.123456+01");
      expect(updateRow).not.toHaveBeenCalled();
      await user.click(screen.getByRole("heading", { name: "people" }));
      await screen.findByText("Saved value");
      expect(updateRow.mock.lastCall![0].set).toEqual({
        value: "2027-01-31 14:30:17.123456+01",
      });
    });
  });

  it("does not overwrite a change of somebody else", async () => {
    const { user, rows } = await setup();
    await user.dblClick(screen.getByText("Ann"));
    rows[0]!.name = "Zoe";
    await user.keyboard("Eva{Enter}");
    await screen.findByText(/^Not saved: the row has changed/);
    expect(rows[0]!.name).toBe("Zoe");
    await user.keyboard("{Escape}");
    await screen.findByText("Zoe");
  });

  it("shows why the source refused a change", async () => {
    const { user, updateRow } = await setup();
    updateRow.mockRejectedValueOnce(new Error("name must be unique"));
    await user.dblClick(screen.getByText("Ann"));
    await user.keyboard("Bob{Enter}");
    await screen.findByText("Not saved: name must be unique");
    // The typed value stays, so it can be corrected and saved again.
    await user.keyboard("by{Enter}");
    await screen.findByText("Bobby");
  });

  it("edits a whole row in the form", async () => {
    const { user, updateRow } = await setup();
    await user.click(screen.getByLabelText("Edit row 1"));
    const save = screen.getByRole<HTMLButtonElement>("button", {
      name: "Save row",
    });
    expect(save.disabled).toBe(true);
    expect(screen.queryByRole("textbox", { name: "id" })).toBeNull();
    await user.clear(screen.getByRole("textbox", { name: "age" }));
    expect(screen.getByText("Enter a number")).toBeTruthy();
    expect(save.disabled).toBe(true);
    await user.type(screen.getByRole("textbox", { name: "age" }), "33");
    await user.type(screen.getByRole("textbox", { name: "note" }), "hi");
    await user.click(screen.getByLabelText("meta is NULL"));
    expect(screen.getByText("3 changes")).toBeTruthy();
    await user.click(save);
    await screen.findByText("Row saved");
    expect(updateRow).toHaveBeenCalledExactlyOnceWith({
      table: "users",
      key: { id: 1 },
      set: { age: 33, note: "hi", meta: null },
      expected: { age: 30, note: null },
    });
    expect(screen.queryByRole("complementary")).toBeNull();
  });

  it("shows a newer value in the form and saves over it when asked again", async () => {
    const { user, rows, updateRow } = await setup();
    await user.click(screen.getByLabelText("Edit row 1"));
    const name = screen.getByRole<HTMLInputElement>("textbox", { name: "name" });
    await user.clear(name);
    await user.type(name, "Eva");
    await user.type(screen.getByRole("textbox", { name: "age" }), "1");
    Object.assign(rows[0]!, { name: "ANN", note: "theirs", age: 301 });
    await user.click(screen.getByRole("button", { name: "Save row" }));
    await screen.findByText(/^Not saved: the row has changed .* Save again/);
    expect(name.value).toBe("Eva");
    screen.getByText("Changed meanwhile to: ANN");
    screen.getByDisplayValue("theirs");
    // The same value was stored by somebody else, so it is no change any more.
    screen.getByText("1 change");
    expect(rows[0]!.name).toBe("ANN");
    await user.click(screen.getByRole("button", { name: "Save row" }));
    await screen.findByText("Saved name");
    expect(rows[0]).toMatchObject({ name: "Eva", note: "theirs", age: 301 });
    expect(updateRow.mock.lastCall![0].expected).toEqual({ name: "ANN" });
  });

  it("has nothing left to save when somebody has made the same change", async () => {
    const { user, rows } = await setup();
    await user.click(screen.getByLabelText("Edit row 1"));
    await user.type(screen.getByRole("textbox", { name: "name" }), "a");
    rows[0]!.name = "Anna";
    await user.click(screen.getByRole("button", { name: "Save row" }));
    await screen.findByText("No changes");
    // Nothing would be lost, so the form closes without a question.
    await user.click(screen.getByRole("button", { name: "Close row" }));
    expect(screen.queryByRole("complementary")).toBeNull();
  });

  it("says in the form that the row is gone", async () => {
    const { user, rows } = await setup();
    await user.click(screen.getByLabelText("Edit row 1"));
    await user.type(screen.getByRole("textbox", { name: "name" }), "a");
    rows.shift();
    await user.click(screen.getByRole("button", { name: "Save row" }));
    await screen.findByText("Not saved: the row no longer exists.");
    expect(screen.getByDisplayValue("Anna")).toBeTruthy();
  });

  it("orders a table without a key by its index", async () => {
    const { adapter } = await setup("log");
    expect(adapter.listIndexes).toHaveBeenCalled();
    const [request] = vi.mocked(adapter.selectRows).mock.calls[0] as unknown as [RowsRequest];
    expect(request.orderBy[0]).toEqual({ column: "age", direction: "desc" });
    cleanup();
    const other = await setup("users");
    expect(other.adapter.listIndexes).not.toHaveBeenCalled();
  });

  describe("the focus", () => {
    const focused = () => {
      const element = document.activeElement!;
      return element.getAttribute("aria-label") ?? element.textContent;
    };
    const expectFocus = (label: string) =>
      waitFor(() => expect(focused()).toBe(label));

    it("returns to the button that opened the form", async () => {
      const { user } = await setup();
      await user.click(screen.getByLabelText("Edit row 2"));
      await user.click(screen.getByRole("textbox", { name: "note" }));
      await user.click(screen.getByRole("button", { name: "Cancel" }));
      await expectFocus("Edit row 2");
      await user.click(screen.getByRole("button", { name: "Add row" }));
      await user.click(screen.getByLabelText("Close new row"));
      await expectFocus("Add row");
      // A double click focuses nothing by itself.
      await user.dblClick(screen.getByText('{"a":1}'));
      await user.click(screen.getByLabelText("Close row"));
      await expectFocus("Edit row 1");
    });

    it("moves to the row that was asked for last", async () => {
      const { user } = await setup();
      await user.click(screen.getByLabelText("Edit row 1"));
      await user.type(screen.getByRole("textbox", { name: "name" }), "a");
      await user.click(screen.getByLabelText("Edit row 2"));
      await user.click(screen.getByRole("button", { name: "Discard" }));
      await expectFocus("Edit row 2");
    });

    it("returns from a dialog, also when the row is gone", async () => {
      const { user, rows } = await setup();
      await user.click(screen.getByLabelText("Delete row 1"));
      let dialog = within(screen.getByRole("alertdialog"));
      await user.click(dialog.getByRole("button", { name: "Cancel" }));
      await expectFocus("Delete row 1");
      await user.click(screen.getByLabelText("Delete row 1"));
      dialog = within(screen.getByRole("alertdialog"));
      await user.click(dialog.getByRole("button", { name: "Delete row" }));
      await screen.findByText("Row deleted");
      expect(rows.map(({ id }) => id)).toEqual([2]);
      await waitFor(() => expect(screen.queryByText("Ann")).toBeNull());
      // The next row has moved up.
      await expectFocus("Delete row 1");
    });

    it("stays where the user has moved it", async () => {
      const { user } = await setup();
      await user.click(screen.getByLabelText("Edit row 1"));
      await user.type(screen.getByRole("textbox", { name: "name" }), "a");
      await user.click(screen.getByLabelText("Search rows"));
      await user.click(screen.getByLabelText("Close row"));
      await user.click(screen.getByRole("button", { name: "Discard" }));
      await expectFocus("Search rows");
      act(() => (document.activeElement as HTMLElement).blur());
      await user.click(screen.getByLabelText("Reload rows"));
      act(() => (document.activeElement as HTMLElement).blur());
      await user.click(document.body);
      expect(document.activeElement).toBe(document.body);
    });
  });

  it("asks before it drops changes, then does what was asked", async () => {
    const { user, updateRow } = await setup();
    await user.click(screen.getByLabelText("Edit row 1"));
    await user.type(screen.getByRole("textbox", { name: "name" }), "a");
    await user.click(screen.getByLabelText("Edit row 2"));
    expect(screen.getByText("Discard 1 change?")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(screen.getByDisplayValue("Anna")).toBeTruthy();
    // Sorting does not touch the form.
    await user.click(screen.getByRole("button", { name: /^age/ }));
    expect(screen.getByDisplayValue("Anna")).toBeTruthy();
    await user.click(screen.getByLabelText("Edit row 2"));
    await user.click(screen.getByRole("button", { name: "Discard" }));
    expect(screen.getByRole("heading", { name: "users 2" })).toBeTruthy();
    expect(screen.getByDisplayValue("Bob")).toBeTruthy();
    expect(screen.getByText("No changes")).toBeTruthy();
    expect(updateRow).not.toHaveBeenCalled();
  });

  it("shows a change of a cell in the open form", async () => {
    const { user } = await setup();
    await user.click(screen.getByLabelText("Edit row 1"));
    await user.dblClick(screen.getByText("Ann"));
    await user.keyboard("Eva{Enter}");
    await screen.findByDisplayValue("Eva");
    await user.click(screen.getByRole("button", { name: "Undo" }));
    await screen.findByDisplayValue("Ann");
  });

  it("opens the form for JSON, and nothing is editable without a key", async () => {
    const { user } = await setup();
    await user.dblClick(screen.getByText('{"a":1}'));
    expect(screen.getByRole("textbox", { name: "meta" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: /^log/ }));
    await screen.findByText("No primary key: rows cannot be edited");
    await user.dblClick(await screen.findByText("Ann"));
    expect(screen.queryByRole("button", { name: "Save row" })).toBeNull();
    expect(screen.queryByRole("textbox", { name: "name" })).toBeNull();
    await user.click(screen.getByRole("button", { name: /^locked/ }));
    await screen.findByLabelText("Open row 1");
    expect(screen.queryByText(/^No primary key/)).toBeNull();
  });

  describe("with a slow backend", () => {
    /** Holds every answer to a save until the test gives it. */
    const slow = async () => {
      const all = await setup();
      const write = all.updateRow.getMockImplementation()!;
      const waiting: (() => void)[] = [];
      all.updateRow.mockImplementation(async (update) => {
        const refused = await new Promise<string | void>((resolve) =>
          waiting.push(resolve)
        );
        if (refused) throw new Error(refused);
        return write(update);
      });
      const answer = (refused?: string) =>
        act(async () => {
          (waiting.shift()! as (refused?: string) => void)(refused);
          // Lets the reload that follows finish too.
          await new Promise((resolve) => setTimeout(resolve, 20));
        });
      return { ...all, answer };
    };

    it("keeps the next cell open when the previous one is saved", async () => {
      const { user, rows, answer } = await slow();
      await user.dblClick(screen.getByText("Ann"));
      await user.keyboard("Eva");
      await user.dblClick(screen.getByText("40"));
      await user.keyboard("4");
      await answer();
      expect(rows[0]!.name).toBe("Eva");
      expect(screen.queryByLabelText("Edit name")).toBeNull();
      const age = screen.getByLabelText<HTMLInputElement>("Edit age");
      expect(document.activeElement).toBe(age);
      await user.keyboard("1{Enter}");
      await answer();
      expect(rows[1]!.age).toBe(41);
    });

    it("keeps the form of the next row open when the previous one is saved", async () => {
      const { user, rows, answer } = await slow();
      await user.click(screen.getByLabelText("Edit row 1"));
      await user.type(screen.getByRole("textbox", { name: "name" }), "a");
      await user.click(screen.getByRole("button", { name: "Save row" }));
      await user.click(screen.getByLabelText("Edit row 2"));
      await user.click(screen.getByRole("button", { name: "Leave" }));
      await user.type(screen.getByRole("textbox", { name: "name" }), "by");
      await answer();
      expect(rows[0]!.name).toBe("Anna");
      expect(screen.getByDisplayValue("Bobby")).toBeTruthy();
    });

    it("opens the row that waited for the save", async () => {
      const { user, answer } = await slow();
      await user.click(screen.getByLabelText("Edit row 1"));
      await user.type(screen.getByRole("textbox", { name: "name" }), "a");
      await user.click(screen.getByRole("button", { name: "Save row" }));
      await user.click(screen.getByLabelText("Edit row 2"));
      expect(screen.getByText("Still saving. Leave now?")).toBeTruthy();
      await answer();
      expect(screen.getByRole("heading", { name: "users 2" })).toBeTruthy();
    });

    it("keeps a refused cell open next to the one being edited", async () => {
      const { user, answer } = await slow();
      await user.dblClick(screen.getByText("Ann"));
      await user.keyboard("Eva");
      await user.dblClick(screen.getByText("40"));
      await user.keyboard("41");
      await answer("name must be unique");
      expect(screen.getByText("Not saved: name must be unique")).toBeTruthy();
      expect(screen.getByDisplayValue("Eva")).toBeTruthy();
      expect(screen.getByDisplayValue("41")).toBeTruthy();
    });

    it("reports a refused cell and form after the user has left the table", async () => {
      const { user, answer } = await slow();
      await user.dblClick(screen.getByText("Ann"));
      await user.keyboard("Eva");
      await user.click(screen.getByRole("button", { name: /^log/ }));
      await answer("name must be unique");
      const cell =
        'Not saved in users 1, name "Eva": name must be unique';
      expect(screen.getByText(cell)).toBeTruthy();

      await user.click(screen.getByRole("button", { name: /^users/ }));
      await user.click(await screen.findByLabelText("Edit row 2"));
      await user.type(screen.getByRole("textbox", { name: "name" }), "by");
      await user.click(screen.getByRole("button", { name: "Save row" }));
      await user.click(screen.getByRole("button", { name: /^log/ }));
      await user.click(screen.getByRole("button", { name: "Leave" }));
      await answer("too late");
      expect(
        screen.getByText('Not saved in users 2, name "Bobby": too late')
      ).toBeTruthy();
      // The older problem stays until it is dismissed.
      expect(screen.getByText(cell)).toBeTruthy();
      await user.click(
        screen.getAllByRole("button", { name: "Dismiss warning" })[0]!
      );
      expect(screen.queryByText(cell)).toBeNull();
    });
  });

  it("never drops an invalid value in silence", async () => {
    const { user, updateRow } = await setup();
    await user.dblClick(screen.getByText("30"));
    await user.keyboard("12x");
    await user.dblClick(screen.getByText("Bob"));
    expect(screen.getByDisplayValue("12x")).toBeTruthy();
    expect(screen.getByText("Enter a number")).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByLabelText("Edit name"));
    await user.click(screen.getByRole("button", { name: /^log/ }));
    await screen.findByText('Not saved in users 1, age "12x": Enter a number');
    expect(updateRow).not.toHaveBeenCalled();
  });

  it("does not open a cell again when the user comes back to its page", async () => {
    const user = userEvent.setup();
    const adapter = fakeAdapter({
      updateRow: vi.fn(async () => {
        throw new Error("name is taken");
      }),
    });
    render(<DataStudio adapter={adapter} defaultTable="people" />);
    await user.dblClick(await screen.findByText("Person 1"));
    await user.keyboard("Eva{Enter}");
    await screen.findByText("Not saved: name is taken");
    await user.click(screen.getByRole("button", { name: "Next" }));
    await screen.findByText("Person 26");
    await user.click(screen.getByRole("button", { name: "Previous" }));
    await screen.findByText("Person 1");
    expect(screen.queryByLabelText("Edit name")).toBeNull();
    expect(screen.getAllByRole("alert").map((item) => item.textContent)).toEqual(
      ['Not saved in people 1, name "Eva": name is taken']
    );
  });

  it.each([
    ["is NULL", null],
    ["may be rounded", 9007199254740992],
  ])("shows a row whose key %s as read-only", async (reason, id) => {
    const user = userEvent.setup();
    const { adapter, rows, updateRow } = editableAdapter();
    rows[0]!.id = id;
    rows.push({ ...rows[0]!, name: "Cyd" });
    render(<DataStudio adapter={adapter} defaultTable="users" />);
    await user.dblClick(await screen.findByText("Ann"));
    expect(screen.queryByLabelText("Edit name")).toBeNull();
    const panel = screen.getByRole("complementary");
    expect(within(panel).getByRole("note").textContent).toContain(
      `This row is read-only: id ${reason}`
    );
    expect(within(panel).queryByRole("textbox")).toBeNull();
    // Only the row that was opened is marked, although the keys look the same.
    expect(document.querySelectorAll("tr[data-open]")).toHaveLength(1);
    // The other rows can still be edited.
    await user.dblClick(screen.getByText("Bob"));
    await user.keyboard("Bea{Enter}");
    await screen.findByText("Saved name");
    expect(updateRow).toHaveBeenCalledOnce();
  });

  it("says when more than one row was changed", async () => {
    const { user, updateRow } = await setup();
    updateRow.mockRejectedValueOnce(new ManyRowsChangedError(2));
    await user.dblClick(screen.getByText("Ann"));
    await user.keyboard("Eva{Enter}");
    await screen.findByText(
      "Check table users: 2 rows were changed instead of one."
    );
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  });
});

describe("structure", () => {
  const setup = async (
    patch: Partial<TestSource> = {},
    props: { readOnly?: boolean } = {}
  ) => {
    const user = userEvent.setup();
    const changeStructure = vi.fn(async (_: StructureQuery) => {});
    const adapter = fakeAdapter({
      updateRow: async () => true,
      listIndexes: vi.fn(async () => [
        { name: "people_pkey", unique: true, primaryKey: true, columns: "id" },
        { name: "people_name_idx", unique: false, primaryKey: false, columns: "name, id" },
      ]),
      listForeignKeys: vi.fn(async () => [
        {
          name: "people_boss_fk",
          columns: ["boss"],
          schema: "other",
          table: "bosses",
          referencedColumns: ["id"],
          onDelete: "SET NULL",
          onUpdate: "NO ACTION",
        },
      ]),
      changeStructure,
      ...patch,
    });
    const onTableChange = vi.fn();
    render(
      <StrictMode>
        <DataStudio
          adapter={adapter}
          defaultTable="people"
          onTableChange={onTableChange}
          {...props}
        />
      </StrictMode>
    );
    await screen.findByText("Person 1");
    await user.click(screen.getByRole("button", { name: "Structure" }));
    await screen.findByText("people_pkey");
    return { user, adapter, changeStructure, onTableChange };
  };
  const sent = (mock: { mock: { lastCall?: [StructureQuery] } }) =>
    mock.mock.lastCall![0].toJSON();
  const button = (name: string | RegExp) =>
    screen.getByRole<HTMLButtonElement>("button", { name });
  const submit = (panel: string) =>
    within(screen.getByRole("complementary", { name: panel }));

  it("shows the structure and stops reading rows", async () => {
    const { adapter } = await setup();
    expect(screen.queryByLabelText("Search rows")).toBeNull();
    expect(screen.getByText("other.bosses (id)")).toBeTruthy();
    expect(button("Drop people_pkey").disabled).toBe(true);
    expect(button("Drop id").disabled).toBe(true);
    const before = vi.mocked(adapter.selectRows).mock.calls.length;
    await userEvent.click(button("Rows"));
    await waitFor(() =>
      expect(vi.mocked(adapter.selectRows).mock.calls.length).toBeGreaterThan(before)
    );
  });

  it("adds a column and loads the table again", async () => {
    const { user, adapter, changeStructure } = await setup();
    await user.click(button("Add column"));
    const panel = submit("Add column to people");
    const name = panel.getByRole("textbox", { name: "Name" });
    expect(document.activeElement).toBe(name);
    await user.type(name, "NAME");
    expect(panel.getByText("This name is already used")).toBeTruthy();
    await user.clear(name);
    await user.type(name, "age");
    await user.selectOptions(panel.getByLabelText("Type"), "int32");
    await user.type(panel.getByLabelText("Default"), "x");
    expect(panel.getByText("Default: Enter a number")).toBeTruthy();
    await user.clear(panel.getByLabelText("Default"));
    await user.type(panel.getByLabelText("Default"), "18");
    const loads = vi.mocked(adapter.describeTable).mock.calls.length;
    await user.type(name, "{Enter}");
    await screen.findByText("Added column age");
    expect(sent(changeStructure)).toMatchObject({
      type: "alter_table",
      tableName: "people",
      action: { kind: "addColumn", column: { name: "age" } },
    });
    expect(vi.mocked(adapter.describeTable).mock.calls.length).toBe(loads + 1);
    expect(screen.queryByRole("complementary")).toBeNull();
  });

  it("keeps the form when the API refuses the change", async () => {
    const { user } = await setup({
      changeStructure: async () => {
        throw new AccessDeniedError();
      },
    });
    await user.click(button("Rename name"));
    const panel = submit("Rename name");
    await user.type(panel.getByLabelText("New name"), "2{Enter}");
    expect((await panel.findByRole("alert")).textContent).toBe(
      "Not saved: you do not have access to change it."
    );
    expect(panel.getByLabelText<HTMLInputElement>("New name").value).toBe("name2");
  });

  it("asks before a started form is left", async () => {
    const { user } = await setup();
    await user.click(button("Add index"));
    const panel = submit("Add index to people");
    await user.click(panel.getByRole("checkbox", { name: "name" }));
    expect(panel.getByRole<HTMLInputElement>("textbox", { name: "Name" }).value).toBe(
      "people_name_idx"
    );
    await user.click(button(/^empty/));
    expect(panel.getByText("Discard this form?")).toBeTruthy();
    await user.click(button("Discard"));
    await screen.findByRole("heading", { name: "empty" });
  });

  it("keeps the next form open when a slow change is done or refused", async () => {
    const waiting: { resolve: () => void; reject: (reason: Error) => void }[] = [];
    const { user } = await setup({
      changeStructure: () =>
        new Promise<void>((resolve, reject) => waiting.push({ resolve, reject })),
    });
    const add = async (name: string) => {
      await user.click(button("Add column"));
      if (screen.queryByText("Still saving. Leave now?"))
        await user.click(button("Leave"));
      const panel = submit("Add column to people");
      await user.type(panel.getByRole("textbox", { name: "Name" }), name);
      return () => user.click(panel.getByRole("button", { name: "Add column" }));
    };
    await (await add("one"))();
    await (await add("two"))();
    await add("three");
    waiting[0]!.resolve();
    await screen.findByText("Added column one");
    expect(screen.getByDisplayValue("three")).toBeTruthy();
    waiting[1]!.reject(new Error("no more columns"));
    await screen.findByText("Not saved: no more columns");
    expect(screen.getByDisplayValue("three")).toBeTruthy();
  });

  it("adds a foreign key of two columns", async () => {
    const { user, changeStructure } = await setup();
    await user.click(button("Add foreign key"));
    const panel = submit("Add foreign key to people");
    await user.selectOptions(panel.getByLabelText("References table"), "people");
    // The primary key is picked first.
    await waitFor(() =>
      expect(
        panel.getByLabelText<HTMLSelectElement>("Referenced column").value
      ).toBe("id")
    );
    await user.selectOptions(panel.getByLabelText("Column"), "name");
    await user.click(button("Add another pair of columns"));
    await user.selectOptions(panel.getAllByLabelText("Column")[1]!, "id");
    await user.selectOptions(
      panel.getAllByLabelText("Referenced column")[1]!,
      "name"
    );
    await user.selectOptions(panel.getByLabelText("On delete"), "CASCADE");
    await user.click(panel.getByRole("button", { name: "Add foreign key" }));
    await screen.findByText("Added foreign key to people");
    expect(sent(changeStructure)).toMatchObject({
      action: {
        kind: "addForeignKey",
        foreignKey: {
          columns: ["name", "id"],
          references: { columns: ["id", "name"], onDelete: "CASCADE" },
        },
      },
    });
  });

  it("creates a table and opens its structure", async () => {
    const { user, changeStructure, onTableChange } = await setup();
    await user.click(button("New table"));
    const panel = submit("New table");
    await user.type(panel.getByLabelText("Name"), "trips");
    await user.type(panel.getAllByLabelText("Column name")[1]!, "ID");
    expect(panel.getAllByText("This name is already used")).toHaveLength(2);
    await user.click(button("Remove column ID"));
    await user.click(panel.getByRole("button", { name: "Create table" }));
    await screen.findByRole("heading", { name: "trips" });
    expect(sent(changeStructure)).toMatchObject({
      type: "create_table",
      columns: [{ name: "id", options: { primaryKey: true } }],
    });
    expect(onTableChange).toHaveBeenLastCalledWith("trips");
    expect(button("Structure").getAttribute("aria-pressed")).toBe("true");
  });

  it("drops a table only after its name was typed", async () => {
    const { user, changeStructure, onTableChange } = await setup();
    await user.click(button("Drop table"));
    const dialog = within(screen.getByRole("alertdialog"));
    const drop = dialog.getByRole<HTMLButtonElement>("button", {
      name: "Drop table",
    });
    expect(drop.disabled).toBe(true);
    await user.type(dialog.getByRole("textbox"), "people");
    await user.click(drop);
    await screen.findByText("Pick a table");
    expect(sent(changeStructure)).toMatchObject({ type: "drop_table" });
    expect(onTableChange).toHaveBeenLastCalledWith(null);
  });

  it("empties a table and shows it empty", async () => {
    let emptied = false;
    const { user, changeStructure } = await setup({
      selectRows: async () => (emptied ? [] : [{ id: 1, name: "Person 1" }]),
    });
    changeStructure.mockImplementation(async () => void (emptied = true));
    await user.click(button("Empty table"));
    const dialog = within(screen.getByRole("alertdialog"));
    const empty = dialog.getByRole<HTMLButtonElement>("button", {
      name: "Empty table",
    });
    expect(empty.disabled).toBe(true);
    await user.type(dialog.getByRole("textbox"), "people");
    await user.click(empty);
    await screen.findByText("Emptied table people");
    expect(sent(changeStructure)).toMatchObject({
      type: "DeleteMutation",
      where: [],
    });
    await user.click(button("Rows"));
    await screen.findByText("This table is empty");
  });

  it("empties a large table at once when asked", async () => {
    const { user, changeStructure } = await setup({ dialect: "postgres" });
    changeStructure.mockRejectedValueOnce(new Error("Still referenced"));
    await user.click(button("Empty table"));
    const dialog = within(screen.getByRole("alertdialog"));
    const faster = dialog.getByRole<HTMLInputElement>("checkbox", {
      name: "Faster, for large tables",
    });
    const empty = dialog.getByRole("button", { name: "Empty table" });
    expect(faster.checked).toBe(false);
    expect(dialog.getByText('Q.delete("people")')).toBeTruthy();
    await user.click(faster);
    expect(dialog.getByText('Q.truncateTable("people")')).toBeTruthy();
    expect(dialog.getByText(/IDs start from 1 again/)).toBeTruthy();
    await user.type(dialog.getByRole("textbox"), "people");
    await user.click(empty);
    await dialog.findByText("Not emptied: Still referenced");
    expect(sent(changeStructure)).toMatchObject({
      type: "truncate_table",
      tableName: "people",
    });
    // The other statement has not failed, and the name stays typed.
    await user.click(faster);
    expect(dialog.queryByRole("alert")).toBeNull();
    await user.click(empty);
    await screen.findByText("Emptied table people");
    expect(changeStructure.mock.lastCall![0].toJSON()).toMatchObject({
      type: "DeleteMutation",
    });
  });

  it.each(["sqlite", undefined] as const)(
    "does not offer the faster way with the dialect %s",
    async (dialect) => {
      const { user } = await setup({ dialect });
      await user.click(button("Empty table"));
      const dialog = within(screen.getByRole("alertdialog"));
      expect(dialog.queryByRole("checkbox")).toBeNull();
    }
  );

  it("names the indexes that a column takes with it", async () => {
    const { user, changeStructure } = await setup();
    await user.click(button("Drop name"));
    const dialog = within(screen.getByRole("alertdialog"));
    expect(dialog.getByText(/may remove the index people_name_idx/)).toBeTruthy();
    await user.click(dialog.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(changeStructure).not.toHaveBeenCalled();
  });

  it("leaves out what the database cannot do", async () => {
    await setup({ dialect: "sqlite" });
    expect(screen.queryByRole("button", { name: "Add foreign key" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Drop people_boss_fk" })).toBeNull();
    expect(screen.getByText(/takes a foreign key only with a new column/)).toBeTruthy();
  });

  it("only shows the structure when Studio is read-only", async () => {
    await setup({}, { readOnly: true });
    for (const name of [/^Add/, /^Drop/, /^Rename/, "New table"])
      expect(screen.queryByRole("button", { name })).toBeNull();
  });

  it("shows the other lists when one fails", async () => {
    let fail = true;
    const { user } = await setup({
      listForeignKeys: async () => {
        if (fail) throw new Error("Not allowed here");
        return [];
      },
    });
    expect(await screen.findByText(/Not allowed here/)).toBeTruthy();
    fail = false;
    await user.click(button("Try again"));
    await screen.findByText("This table has no foreign keys.");
  });
});
