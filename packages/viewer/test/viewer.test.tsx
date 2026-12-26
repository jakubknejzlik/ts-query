// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { StrictMode, type ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  RowsRequest,
  RowUpdate,
  Source,
  ViewerRow,
} from "../src/core/index.js";
import {
  AccessDeniedError,
  DataViewer as RealDataViewer,
  type DataAdapter,
} from "../src/react/index.js";

// These tests watch what the component asks for, so they stand in for the
// source. core.test.ts and the browser tests cover its ts-query statements.
vi.mock("../src/core/source.js", () => ({
  createSource: (adapter: unknown) => adapter,
}));

type TestSource = Omit<Source, "updateRow"> & Partial<Source>;

function DataViewer({
  adapter,
  ...props
}: Omit<ComponentProps<typeof RealDataViewer>, "adapter"> & {
  adapter: TestSource;
}) {
  return (
    <RealDataViewer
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
    if (!element.classList.contains("tsqv")) return;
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

describe("DataViewer", () => {
  it("opens a table and pages through it", async () => {
    const user = userEvent.setup();
    const adapter = fakeAdapter();
    const onTableChange = vi.fn();
    render(
      <StrictMode>
        <DataViewer adapter={adapter} onTableChange={onTableChange} />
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
    render(<DataViewer adapter={fakeAdapter()} />);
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
    render(<DataViewer adapter={adapter} />);
    await user.click(await screen.findByLabelText("Show columns of people"));
    await screen.findByRole("button", { name: /^name/ });
    expect(adapter.describeTable).toHaveBeenCalledTimes(1);
    expect(adapter.selectRows).not.toHaveBeenCalled();
  });

  it("sorts in three steps and returns to the first page", async () => {
    const user = userEvent.setup();
    const adapter = fakeAdapter();
    render(<DataViewer adapter={adapter} defaultTable="people" />);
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
    render(<DataViewer adapter={adapter} defaultTable="people" />);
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
    render(<DataViewer adapter={adapter} defaultTable="people" />);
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
    render(<DataViewer adapter={fakeAdapter()} defaultTable="people" />);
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
    render(<DataViewer adapter={fakeAdapter()} defaultTable="people" />);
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
      <DataViewer adapter={fakeAdapter()} defaultTable="empty" />
    );
    await screen.findByText("This table is empty");

    let fail = true;
    const flaky = fakeAdapter({
      selectRows: vi.fn(async () => {
        if (fail) throw new Error("Timed out");
        return people.slice(0, 1);
      }),
    });
    rerender(<DataViewer adapter={flaky} defaultTable="people" />);
    await screen.findByText("Timed out");
    fail = false;
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByText("Person 1");

    const denied = fakeAdapter({
      describeTable: vi.fn(async () => {
        throw new AccessDeniedError();
      }),
    });
    rerender(<DataViewer adapter={denied} defaultTable="people" />);
    await screen.findByText("You do not have access to this table");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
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
    render(<DataViewer adapter={adapter} defaultTable="people" />);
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
    render(<DataViewer adapter={fakeAdapter()} defaultTable="people" />);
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
    render(<DataViewer adapter={fakeAdapter()} />);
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
    const rows: ViewerRow[] = [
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
    const adapter = {
      listTables: async () => [
        { name: "users" },
        { name: "log" },
        { name: "locked", readOnly: true },
      ],
      describeTable: async (table: string) => [
        { name: "id", type: "integer", primaryKey: table !== "log" },
        { name: "name", type: "text" },
        { name: "age", type: "integer" },
        { name: "note", type: "text", nullable: true },
        { name: "meta", type: "json", nullable: true },
      ],
      selectRows: vi.fn(async () => rows.map((row) => ({ ...row }))),
      updateRow,
    } satisfies TestSource;
    return { adapter, rows, updateRow };
  }

  const setup = async (table = "users") => {
    const user = userEvent.setup();
    const source = editableAdapter();
    render(
      <StrictMode>
        <DataViewer adapter={source.adapter} defaultTable={table} />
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
    await screen.findByText("Read only: no primary key");
    await user.dblClick(await screen.findByText("Ann"));
    expect(screen.queryByRole("button", { name: "Save row" })).toBeNull();
    expect(screen.queryByRole("textbox", { name: "name" })).toBeNull();
    await user.click(screen.getByRole("button", { name: /^locked/ }));
    await screen.findByLabelText("Open row 1");
    expect(screen.queryByText(/^Read only/)).toBeNull();
  });
});
