// Installs the packed package into an empty project, next to ts-query from npm, checks its types and renders it.
// To try it with another build of ts-query, pass its tarball: node test/package.mjs ../../some.tgz
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const project = mkdtempSync(join(tmpdir(), "studio-package-"));
const run = (command, args, cwd) =>
  execFileSync(command, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });

const consumer = `
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Q } from "@jakub.knejzlik/ts-query";
import { DataStudio, type DataAdapter } from "@jakub.knejzlik/ts-query-studio";
import { createElement } from "react";
import { renderToString } from "react-dom/server";

const adapter: DataAdapter = {
  dialect: "postgres",
  async execute(query) {
    const { sql } = Q.deserialize(query.serialize()).toSQLWithBindings(Q.flavors.postgres);
    return { rows: [{ sql }] };
  },
};
const html = renderToString(createElement(DataStudio, { adapter, defaultTable: "orders" }));
assert.match(html, /class="tsqs"/);
assert.match(html, /orders/);
const styles = import.meta.resolve("@jakub.knejzlik/ts-query-studio/styles.css");
assert.match(readFileSync(fileURLToPath(styles), "utf8"), /\\.tsqs/);
`;

try {
  const [{ filename }] = JSON.parse(
    run("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", project], root)
  );
  writeFileSync(join(project, "package.json"), JSON.stringify({ private: true, type: "module" }));
  writeFileSync(join(project, "index.ts"), consumer);
  const library = process.argv[2] ? resolve(process.argv[2]) : "@jakub.knejzlik/ts-query";
  const others = ["react", "react-dom", "typescript", "@types/node", "@types/react", "@types/react-dom"];
  run("npm", ["install", "--no-audit", "--no-fund", library, `./${filename}`, ...others], project);
  run("npx", ["tsc", "--strict", "--module", "nodenext", "--target", "es2022", "--types", "node", "index.ts"], project);
  run("node", ["index.js"], project);
  console.log(`${filename} works in an empty project`);
} finally {
  rmSync(project, { recursive: true, force: true });
}
