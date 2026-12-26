import { defineConfig } from "@playwright/test";

const port = 6107;

/** Clicks through the built Storybook: run `npm run build-storybook` in the root first. */
export default defineConfig({
  testDir: "test/browser",
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  reporter: "list",
  use: {
    baseURL: `http://localhost:${port}`,
    // The installed Chrome, so that nothing has to be downloaded.
    ...(process.env.CHROMIUM_PATH
      ? { launchOptions: { executablePath: process.env.CHROMIUM_PATH } }
      : { channel: "chrome" }),
    trace: "retain-on-failure",
  },
  webServer: {
    command: `vite preview --outDir ../../storybook-static --port ${port} --strictPort`,
    port,
  },
});
