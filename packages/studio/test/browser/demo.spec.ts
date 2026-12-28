import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";

const story = (name: string) =>
  `/iframe.html?viewMode=story&id=ts-query-studio-demo--${name}`;

/** One cell of the grid, by row number and column name. */
async function cell(page: Page, row: number, column: string) {
  // The checkboxes come first, so more than one header means loaded columns.
  await expect(page.getByRole("columnheader").nth(1)).toBeVisible();
  const headers = await page
    .getByRole("columnheader")
    .evaluateAll((all) =>
      all.map((header) => header.querySelector("span")?.textContent)
    );
  expect(headers).toContain(column);
  return page
    .getByRole("table")
    .getByRole("row")
    .nth(row)
    .getByRole("cell")
    .nth(headers.indexOf(column));
}

// An error in the page fails the test, even when the page still looks right.
const errors = new WeakMap<Page, string[]>();
test.beforeEach(async ({ page }) => {
  const found: string[] = [];
  errors.set(page, found);
  page.on("pageerror", (error) => found.push(error.message));
  page.on("console", (message) => {
    const { url } = message.location();
    // The built Storybook has no icon for its story frame.
    if (message.type() === "error" && !url.endsWith("/favicon.ico"))
      found.push(`${message.text()} ${url}`);
  });
});
test.afterEach(({ page }) => {
  expect(errors.get(page)).toEqual([]);
});

test("finds a table by its column, then sorts, filters, searches and exports", async ({
  page,
}) => {
  await page.goto(story("pick-a-table"));
  await page.getByLabel("Filter tables and columns").fill("coupon");
  await expect(page.getByRole("button", { name: /^orders/ })).toHaveCount(0);
  await page.getByLabel("Filter tables and columns").fill("is_paid");
  await page.getByRole("button", { name: /^orders/ }).click();
  await expect(page.getByText("Rows 1–25")).toBeVisible();

  await page.getByRole("button", { name: /^total/ }).click();
  await expect(
    page.getByRole("columnheader", { name: /^total/ })
  ).toHaveAttribute("aria-sort", "ascending");

  await page.getByRole("button", { name: "Filter by status" }).click();
  await page.getByLabel("Value").selectOption("shipped");
  await page.getByRole("button", { name: "Apply filter" }).click();
  await expect(page.getByText("status equals shipped")).toBeVisible();
  await page.getByLabel("Search rows").fill("front desk");
  await expect(await cell(page, 1, "note")).toHaveText(
    "Leave at the front desk"
  );
  await expect(await cell(page, 1, "status")).toHaveText("shipped");

  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export CSV" }).click();
  const file = await readFile(await (await download).path(), "utf8");
  const [header, ...lines] = file.trimEnd().split("\r\n");
  expect(header).toContain("id,customer_id,status,total");
  expect(lines.length).toBeGreaterThan(25);
  for (const line of lines)
    expect(line).toMatch(/,shipped,.*Leave at the front desk/);
});

test("edits a cell with the keyboard and takes the change back", async ({
  page,
}) => {
  await page.goto(story("playground"));
  const total = await cell(page, 2, "total");
  const before = await total.innerText();
  await total.dblclick();
  // A comma stands for the decimal point: some numeric keyboards have no other.
  await page.keyboard.type("12,5");
  await page.keyboard.press("Enter");
  await expect(page.getByText("Saved total")).toBeVisible();
  await expect(total).toHaveText("12.5");
  // Enter must not also press the button that gets the focus next.
  await expect(page.getByRole("complementary")).toHaveCount(0);
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(total).toHaveText(before);
});

test("picks a value of an enum in a cell", async ({ page }) => {
  await page.goto(story("playground"));
  const carrier = await cell(page, 2, "carrier");
  const before = await carrier.innerText();
  await carrier.dblclick();
  const list = page.getByLabel("Edit carrier");
  await expect(list.getByRole("option")).toHaveText([
    "NULL",
    "post",
    "courier",
    "pickup",
  ]);
  const next = before === "pickup" ? "courier" : "pickup";
  await list.selectOption(next);
  await expect(page.getByText("Saved carrier")).toBeVisible();
  await expect(carrier).toHaveText(next);
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(carrier).toHaveText(before);
});

test("picks a day and keeps the time", async ({ page }) => {
  await page.goto(story("playground"));
  const created = await cell(page, 1, "created_at");
  await created.dblclick();
  const field = page.getByLabel("Edit created_at");
  await field.fill("2026-12-20 14:30:17.123456");
  // The picker gets the focus, which must not save the cell yet.
  await page.getByLabel("Pick a date for created_at").click();
  await page.getByLabel("Pick a date for created_at").fill("2027-01-31T14:30");
  await expect(field).toHaveValue("2027-01-31 14:30:17.123456");
  await page.keyboard.press("Escape");
  await field.press("Enter");
  await expect(page.getByText("Saved created_at")).toBeVisible();
  await expect(created).toHaveText("2027-01-31 14:30:17.123456");
});

test("saves a cell when the user clicks elsewhere", async ({ page }) => {
  await page.goto(story("playground"));
  const total = await cell(page, 3, "total");
  await total.dblclick();
  await page.keyboard.type("12x");
  await (await cell(page, 5, "status")).click();
  await expect(page.getByText("Enter a number")).toBeVisible();
  await page.getByLabel("Edit total").fill("99.5");
  // The next cell opens while the first one is being saved.
  await (await cell(page, 6, "status")).dblclick();
  await expect(page.getByText("Saved total")).toBeVisible();
  await expect(page.getByLabel("Edit status")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(total).toHaveText("99.5");
});

test("keeps an invalid value next to the cell that is edited then", async ({
  page,
}) => {
  await page.goto(story("playground"));
  await (await cell(page, 2, "total")).dblclick();
  await page.keyboard.type("12x");
  await (await cell(page, 5, "note")).dblclick();
  const note = page.getByLabel("Edit note");
  await expect(note).toBeFocused();
  await expect(page.getByLabel("Edit total")).toHaveValue("12x");
  await page.keyboard.type("Call first");
  await page.keyboard.press("Enter");
  await expect(page.getByText("Saved note")).toBeVisible();
  await page.getByRole("button", { name: "Next" }).click();
  await expect(page.getByRole("alert")).toContainText(
    'total "12x": Enter a number'
  );
  await page.getByRole("button", { name: "Dismiss warning" }).click();
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("picks a boolean in a cell", async ({ page }) => {
  await page.goto(story("playground"));
  const paid = await cell(page, 1, "is_paid");
  await expect(paid).toHaveText("true");
  await paid.dblclick();
  // NULL is not offered, because the column does not allow it.
  await expect(paid.getByRole("button")).toHaveText(["true", "false"]);
  await paid.getByRole("button", { name: "false" }).click();
  await expect(page.getByText("Saved is_paid")).toBeVisible();
  await expect(paid).toHaveText("false");
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(paid).toHaveText("true");
});

test("edits a row in the form and guards unsaved changes", async ({ page }) => {
  await page.goto(story("playground"));
  await page.getByLabel("Edit row 1", { exact: true }).click();
  await page.getByRole("textbox", { name: "note" }).fill("Ring twice");
  await page.getByRole("combobox", { name: "is_paid" }).selectOption("false");
  await page.getByRole("button", { name: /^products/ }).click();
  await expect(page.getByText("Discard 2 changes?")).toBeVisible();
  await page.getByRole("button", { name: "Keep editing" }).click();
  await page.getByRole("button", { name: "Save row" }).click();
  await expect(page.getByText("Row saved")).toBeVisible();
  await expect(await cell(page, 1, "note")).toHaveText("Ring twice");
  await expect(await cell(page, 1, "is_paid")).toHaveText("false");

  await page.getByRole("button", { name: /^audit_log/ }).click();
  await expect(page.getByText("No primary key: rows cannot be edited")).toBeVisible();
});

test("adds a row, finds it and deletes it", async ({ page }) => {
  await page.goto(story("playground"));
  await expect(page.getByRole("button", { name: /^orders 1,240/ })).toBeVisible();
  await page.getByRole("button", { name: "Add row" }).click();
  const form = page.getByRole("complementary", { name: "New row" });
  await form.getByLabel("customer_id", { exact: true }).fill("1");
  // The database names the column that is missing.
  await form.getByRole("button", { name: "Add row" }).click();
  await expect(form.getByRole("alert")).toContainText("orders.total");
  await form.getByLabel("total", { exact: true }).fill("77.5");
  await form.getByLabel("is_paid").selectOption("true");
  await form.getByLabel("carrier").selectOption("pickup");
  await form.getByLabel("created_at", { exact: true }).fill("2027-01-01 10:00");
  await form.getByRole("button", { name: "Add row" }).click();
  await expect(page.getByText("Row added.")).toBeVisible();
  await expect(page.getByRole("button", { name: /^orders 1,241/ })).toBeVisible();

  await page.getByRole("button", { name: /^id/ }).click();
  await page.getByRole("button", { name: /^id/ }).click();
  await expect(await cell(page, 1, "id")).toHaveText("1241");
  await expect(await cell(page, 1, "status")).toHaveText("new");
  await expect(await cell(page, 1, "note")).toHaveText("NULL");
  await page.getByLabel("Delete row 1", { exact: true }).click();
  const dialog = page.getByRole("alertdialog", { name: "Delete orders 1241?" });
  await dialog.getByRole("button", { name: "Delete row" }).click();
  await expect(page.getByText("Row deleted")).toBeVisible();
  await expect(await cell(page, 1, "id")).toHaveText("1240");
  await expect(page.getByRole("button", { name: /^orders 1,240/ })).toBeVisible();
  await expect(page.getByRole("complementary")).toHaveCount(0);
});

test("shows a value in full only where it is cut off", async ({ page }) => {
  await page.goto(story("playground"));
  const total = await cell(page, 1, "total");
  await total.hover();
  await expect(total).not.toHaveAttribute("title");
  const metadata = await cell(page, 1, "metadata");
  await metadata.hover();
  await expect(metadata).toHaveAttribute("title", /^{.+}$/);
});

test("deletes the selected rows", async ({ page }) => {
  await page.goto(story("playground"));
  await page.getByLabel("Select row 2", { exact: true }).check();
  await page.getByLabel("Select row 5", { exact: true }).click({
    modifiers: ["Shift"],
  });
  await expect(page.getByText("4 selected")).toBeVisible();
  await page.getByRole("button", { name: "Delete rows" }).click();
  const dialog = page.getByRole("alertdialog", {
    name: "Delete 4 rows of orders?",
  });
  await dialog.getByRole("button", { name: "Delete 4 rows" }).click();
  await expect(page.getByText("4 rows deleted")).toBeVisible();
  await expect(await cell(page, 2, "id")).toHaveText("6");
  await expect(page.getByRole("button", { name: /^orders 1,236/ })).toBeVisible();
  await expect(page.getByText("4 selected")).toHaveCount(0);
});

test("builds a table, changes it and drops it again", async ({ page }) => {
  await page.goto(story("playground"));
  await page.getByRole("button", { name: "New table" }).click();
  const form = page.getByRole("complementary");
  await form.getByLabel("Name", { exact: true }).fill("refunds");
  await form.getByLabel("Column name").nth(1).fill("order_id");
  await form.getByLabel("Type").nth(1).selectOption("int64");
  await form.getByRole("button", { name: "Add foreign key" }).click();
  await form.getByLabel("References table").selectOption("orders");
  await form.getByLabel("Column", { exact: true }).selectOption("order_id");
  await expect(form.getByLabel("Referenced column")).toHaveValue("id");
  await form.getByRole("button", { name: "Create table" }).click();
  await expect(page.getByText("Created table refunds")).toBeVisible();
  await expect(page.getByText("orders (id)")).toBeVisible();

  await page.getByRole("button", { name: "Add column" }).click();
  await form.getByLabel("Name", { exact: true }).fill("reason");
  await form.getByLabel("Can be NULL").uncheck();
  await expect(form.getByRole("alert")).toHaveText(
    "A column that cannot be NULL needs a default here"
  );
  await form.getByLabel("Default").fill("none");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("rowheader", { name: "reason" })).toBeVisible();

  await page.getByRole("button", { name: "Add index" }).click();
  await form.getByRole("checkbox", { name: "reason" }).check();
  await form.getByRole("button", { name: "Order of reason" }).click();
  await form.getByLabel("Only for some rows").check();
  await form.getByLabel("Column of the condition").selectOption("reason");
  await form.getByLabel("Condition", { exact: true }).selectOption("notEquals");
  await form.getByLabel("Value", { exact: true }).fill("none");
  await form.getByRole("button", { name: "Add index" }).click();
  await expect(page.getByText("reason DESC")).toBeVisible();

  // SQLite keeps a column that an index still uses.
  await page.getByRole("button", { name: "Drop reason", exact: true }).click();
  const dialog = page.getByRole("alertdialog");
  await dialog.getByRole("button", { name: "Drop column" }).click();
  await expect(dialog.getByRole("alert")).toContainText("Not dropped:");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  await page.getByRole("button", { name: "Drop table" }).click();
  await expect(dialog.getByRole("textbox")).toBeFocused();
  await page.keyboard.type("refunds");
  await page.keyboard.press("Enter");
  await expect(page.getByText("Dropped table refunds")).toBeVisible();
  await expect(page.getByRole("button", { name: /^refunds/ })).toHaveCount(0);
});

test("empties a table", async ({ page }) => {
  await page.goto(story("playground"));
  await page.getByRole("button", { name: /^audit_log/ }).click();
  await expect(await cell(page, 1, "actor")).not.toBeEmpty();
  await page.getByRole("button", { name: "Structure" }).click();
  await page.getByRole("button", { name: "Empty table" }).click();
  await expect(page.getByRole("alertdialog")).toContainText(
    'Q.delete("audit_log")'
  );
  await page.keyboard.type("audit_log");
  await page.keyboard.press("Enter");
  await expect(page.getByText("Emptied table audit_log")).toBeVisible();
  await page.getByRole("button", { name: "Rows", exact: true }).click();
  await expect(page.getByText("This table is empty")).toBeVisible();
});

test("shows a renamed column among the rows", async ({ page }) => {
  await page.goto(story("playground"));
  await page.getByRole("button", { name: /^total/ }).click();
  await page.getByRole("button", { name: "Structure" }).click();
  await page.getByRole("button", { name: "Rename total" }).click();
  await page.getByLabel("New name").fill("amount");
  await page.keyboard.press("Enter");
  await expect(page.getByText("Renamed total to amount")).toBeVisible();
  await page.getByRole("button", { name: "Rows", exact: true }).click();
  await expect(await cell(page, 1, "amount")).not.toHaveText("NULL");
  await expect(page.getByRole("columnheader", { name: /^total/ })).toHaveCount(0);
});

test("shows one pane at a time when it is narrow", async ({ page }) => {
  await page.goto(story("narrow"));
  await page.getByLabel("Edit row 2", { exact: true }).click();
  await expect(page.getByRole("table")).toBeHidden();
  await page.getByRole("button", { name: "Cancel" }).click();
  await page.getByLabel("Back to tables").click();
  await page.getByRole("button", { name: /^customers/ }).click();
  await expect(page.getByRole("heading", { name: "customers" })).toBeVisible();
});

test("gives the focus back when a form or a dialog closes", async ({ page }) => {
  await page.goto(story("playground"));
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await button("Edit row 3").click();
  await page.getByRole("textbox", { name: "note" }).focus();
  await button("Cancel").click();
  await expect(button("Edit row 3")).toBeFocused();

  // Long texts open the form with a double click, which focuses nothing.
  await (await cell(page, 2, "metadata")).dblclick();
  await button("Close row").click();
  await expect(button("Edit row 2")).toBeFocused();

  await button("Delete row 4").click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await expect(button("Delete row 4")).toBeFocused();
  const next = await (await cell(page, 5, "id")).innerText();
  await page.keyboard.press("Enter");
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete row" }).click();
  await expect(page.getByText("Row deleted")).toBeVisible();
  await expect(await cell(page, 4, "id")).toHaveText(next);
  await expect(button("Delete row 4")).toBeFocused();

  // The user has left, so nothing takes the focus again.
  await page.getByRole("heading", { name: "orders" }).click();
  await button("Dismiss").click();
  await page.getByRole("heading", { name: "orders" }).click();
  await expect(page.locator("body")).toBeFocused();
});

test.describe("on a phone", () => {
  test.use({
    viewport: { width: 390, height: 760 },
    hasTouch: true,
    isMobile: true,
  });
  test("has fields that iOS does not zoom into", async ({ page }) => {
    await page.goto(story("playground"));
    const sizes = () =>
      page
        .locator(".tsqs :is(input:not([type=checkbox]), select, textarea)")
        .evaluateAll((all) => [
          ...new Set(all.map((field) => getComputedStyle(field).fontSize)),
        ]);
    await page.getByLabel("Edit row 1", { exact: true }).waitFor();
    expect(await sizes()).toEqual(["16px"]);
    await page.getByLabel("Edit row 1", { exact: true }).tap();
    await expect(page.getByRole("textbox", { name: "metadata" })).toBeVisible();
    expect(await sizes()).toEqual(["16px"]);
    // The rows were not on the screen, so their buttons are new ones.
    await page.getByLabel("Close row", { exact: true }).tap();
    await expect(page.getByLabel("Edit row 1", { exact: true })).toBeFocused();
  });
});

test("offers the numeric keyboard and a minus on a phone", async ({ browser }) => {
  const page = await browser.newPage({
    viewport: { width: 390, height: 760 },
    hasTouch: true,
    isMobile: true,
  });
  await page.goto(story("playground"));
  await page.getByLabel("Edit row 1", { exact: true }).tap();
  const total = page.getByRole("textbox", { name: "total" });
  await expect(total).toHaveAttribute("inputmode", "decimal");
  await total.fill("12.5");
  await page.getByLabel("Change the sign of total").tap();
  await expect(total).toHaveValue("-12.5");
  await page.close();
});

test("runs inside the documentation", async ({ page }) => {
  await page.goto("/iframe.html?viewMode=docs&id=ts-query-studio-overview--docs");
  await expect(page.getByText("Rows 1–25")).toBeVisible();
});
