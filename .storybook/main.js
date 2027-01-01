import { fileURLToPath } from "node:url";
import remarkGfm from "remark-gfm";

/** @type { import('@storybook/react-vite').StorybookConfig } */
const config = {
  stories: [
    "../src/**/*.mdx",
    "../src/**/*.stories.@(js|jsx|mjs|ts|tsx)",
    "../packages/studio/stories/**/*.mdx",
    "../packages/studio/stories/**/*.stories.tsx",
  ],
  addons: [
    "@storybook/addon-links",
    "@storybook/addon-essentials",
    {
      // Markdown tables in MDX need the GFM plugin.
      name: "@storybook/addon-docs",
      options: {
        mdxPluginOptions: {
          mdxCompileOptions: { remarkPlugins: [remarkGfm] },
        },
      },
    },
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
        // The longer path first: an alias also matches the paths below it.
        "@jakub.knejzlik/ts-query-migrations/sqlite": fileURLToPath(
          new URL(
            "../packages/migrations/src/targets/sqlite.ts",
            import.meta.url
          )
        ),
        "@jakub.knejzlik/ts-query-migrations": fileURLToPath(
          new URL("../packages/migrations/src/index.ts", import.meta.url)
        ),
      },
      // Studio has its own React for its tests; a page may hold only one.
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
