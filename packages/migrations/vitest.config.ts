import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      // The library of this repository, without building it first.
      "@jakub.knejzlik/ts-query": fileURLToPath(new URL("../../src/index.ts", import.meta.url)),
    },
  },
  test: {
    // Not named *.test.ts, so that the Jest run of the library does not pick them up.
    include: ["test/*.scenario.ts"],
    testTimeout: 20_000,
    hookTimeout: 20_000,
  },
});
