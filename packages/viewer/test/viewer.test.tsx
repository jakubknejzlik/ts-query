// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AccessDeniedError,
  DataViewer,
  type DataAdapter,
  type RowsRequest,
} from "../src/react/index.js";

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

function fakeAdapter(patch: Partial<DataAdapter> = {}) {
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
  } satisfies DataAdapter;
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
