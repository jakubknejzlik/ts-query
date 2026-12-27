import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";

const story = (name: string) =>
  `/iframe.html?viewMode=story&id=ts-query-studio-demo--${name}`;

/** One cell of the grid, by row number and column name. */
async function cell(page: Page, row: number, column: string) {
  // The row actions come first, so more than one header means loaded columns.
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
  await page.getByLabel("Value").fill("ship");
  await page.keyboard.press("Enter");
  await expect(page.getByText("status contains ship")).toBeVisible();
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
  const status = await cell(page, 2, "status");
  await expect(status).toHaveText("shipped");
  await status.dblclick();
  await page.keyboard.type("refunded");
  await page.keyboard.press("Enter");
  await expect(page.getByText("Saved status")).toBeVisible();
  await expect(status).toHaveText("refunded");
  // Enter must not also press the button that gets the focus next.
  await expect(page.getByRole("complementary")).toHaveCount(0);
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(status).toHaveText("shipped");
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
  await expect(page.getByText("Read only: no primary key")).toBeVisible();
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
  });
});

test("runs inside the documentation", async ({ page }) => {
  await page.goto("/iframe.html?viewMode=docs&id=ts-query-studio-overview--docs");
  await expect(page.getByText("Rows 1–25")).toBeVisible();
});
