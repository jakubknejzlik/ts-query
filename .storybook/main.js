import { fileURLToPath } from "node:url";

/** @type { import('@storybook/react-vite').StorybookConfig } */
const config = {
  stories: [
    "../src/**/*.mdx",
    "../src/**/*.stories.@(js|jsx|mjs|ts|tsx)",
    "../packages/viewer/stories/**/*.mdx",
    "../packages/viewer/stories/**/*.stories.tsx",
  ],
  addons: [
    "@storybook/addon-links",
    "@storybook/addon-essentials",
    "@storybook/addon-onboarding",
    "@storybook/addon-interactions",
  ],
  framework: {
    name: "@storybook/react-vite",
    options: {},
  },
  docs: {
    autodocs: "tag",
  },
  viteFinal: (config) => ({
    ...config,
    resolve: {
      ...config.resolve,
      alias: {
        ...config.resolve?.alias,
        "@jakub.knejzlik/ts-query": fileURLToPath(
          new URL("../src/index.ts", import.meta.url)
        ),
      },
      // The viewer has its own React for its tests; a page may hold only one.
      dedupe: [...(config.resolve?.dedupe ?? []), "react", "react-dom"],
    },
    optimizeDeps: {
      ...config.optimizeDeps,
      // Bundling would break the path to its .wasm file.
      exclude: [
        ...(config.optimizeDeps?.exclude ?? []),
        "@sqlite.org/sqlite-wasm",
      ],
    },
  }),
};
export default config;
