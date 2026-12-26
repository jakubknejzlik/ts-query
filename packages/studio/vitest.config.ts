import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      // The library of this repository, without building it first.
      "@jakub.knejzlik/ts-query": fileURLToPath(
        new URL("../../src/index.ts", import.meta.url)
      ),
    },
  },
  test: {
    // The databases need Docker and run with `npm run test:databases`.
    include: process.env.DATABASES
      ? ["test/databases/*.test.ts"]
      : ["test/*.test.{ts,tsx}"],
  },
});
