import { expect, test, type Page } from "@playwright/test";

const errors = new WeakMap<Page, string[]>();
test.beforeEach(async ({ page }) => {
  const found: string[] = [];
  errors.set(page, found);
  page.on("pageerror", (error) => found.push(error.message));
  await page.goto("/iframe.html?viewMode=story&id=11-migrations-playground--playground");
  await expect(page.getByText("Rows 1–3")).toBeVisible();
});
test.afterEach(({ page }) => {
  expect(errors.get(page)).toEqual([]);
});

const header = (page: Page, name: string) =>
  page.getByRole("columnheader", { name: new RegExp(`^${name}`) });

test("shows the database and schema.json after each migration", async ({ page }) => {
  await expect(header(page, "quantity")).toBeVisible();
  await expect(header(page, "status")).toHaveCount(0);
  await page.getByLabel("Add the order status", { exact: true }).check();
  await expect(header(page, "status")).toBeVisible();

  await page.getByRole("button", { name: "All", exact: true }).click();
  await expect(page.getByText("applied", { exact: true })).toHaveCount(7);
  await page.getByRole("button", { name: /^customers/ }).click();
  await expect(page.getByRole("cell", { name: "ann@example.com" })).toBeVisible();

  const schema = page.getByLabel("schema.json", { exact: true });
  await page.getByRole("button", { name: "schema.json" }).click();
  await expect(schema).toContainText("orders_customer");
  await expect(schema).toContainText("LOWER(email)");
  await page.getByRole("button", { name: "Run up to Create orders" }).click();
  await expect(schema).not.toContainText("orders_customer");
  await expect(schema).toContainText('"notApplied": []');

  // The open table stays open.
  await page.getByRole("button", { name: "Database" }).click();
  await expect(page.getByRole("cell", { name: "Ann@example.com" })).toBeVisible();
});

test("explains a migration whose predecessor is missing", async ({ page }) => {
  await page.getByLabel("Close small orders", { exact: true }).check();
  await page.getByLabel("Index orders by customer", { exact: true }).check();
  await expect(page.getByRole("alert")).toContainText(
    "20260104090000_close_small_orders failed"
  );
  await expect(page.getByText("failed", { exact: true })).toBeVisible();
  await expect(page.getByText("not run", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "None", exact: true }).click();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^orders/ })).toHaveCount(0);
});

test("runs inside the documentation", async ({ page }) => {
  await page.goto("/iframe.html?viewMode=docs&id=10-migrations--docs");
  await expect(page.getByText("Rows 1–3")).toBeVisible();
});
