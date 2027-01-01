// Installs the packed package into an empty project, next to ts-query from npm, and runs a migration with it.
// To try it with another build of ts-query, pass its tarball: node test/package.mjs ../../some.tgz
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const project = mkdtempSync(join(tmpdir(), "migrations-package-"));
const run = (command, args, cwd) => execFileSync(command, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });

const consumer = `
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { Q, T } from "@jakub.knejzlik/ts-query";
import { migrate, migration } from "@jakub.knejzlik/ts-query-migrations";
import { sqlite } from "@jakub.knejzlik/ts-query-migrations/sqlite";
import "@jakub.knejzlik/ts-query-migrations/d1";
import "@jakub.knejzlik/ts-query-migrations/postgres";
import "@jakub.knejzlik/ts-query-migrations/mysql";
import "@jakub.knejzlik/ts-query-migrations/duckdb";
import "@jakub.knejzlik/ts-query-migrations/iceberg";

const database = new DatabaseSync(":memory:");
const migrations = [
  migration("20260101090000_create_customers", [
    Q.createTable("customers").column("id", T.int32(), { primaryKey: true }).column("email", T.string()),
    Q.createIndex("customers_email").on("customers").column("email"),
  ]),
];
await migrate(sqlite(database), migrations);
await migrate(sqlite(database), migrations);
assert.equal(database.prepare("SELECT COUNT(*) AS n FROM _migrations").get().n, 1);
assert.equal(database.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'customers_email'").get().n, 1);
`;

try {
  const [{ filename }] = JSON.parse(run("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", project], root));
  writeFileSync(join(project, "package.json"), JSON.stringify({ private: true, type: "module" }));
  writeFileSync(join(project, "index.js"), consumer);
  const library = process.argv[2] ? resolve(process.argv[2]) : "@jakub.knejzlik/ts-query";
  run("npm", ["install", "--no-audit", "--no-fund", library, `./${filename}`], project);
  run("node", ["index.js"], project);
  console.log(`${filename} works in an empty project`);
} finally {
  rmSync(project, { recursive: true, force: true });
}
