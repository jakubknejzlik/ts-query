import { defineConfig } from "vitest/config";

// Not named *.test.ts, so that the Jest run of the library does not pick them up.
export default defineConfig({
  test: { include: ["**/*.scenario.ts"], testTimeout: 20_000, hookTimeout: 20_000 },
});
