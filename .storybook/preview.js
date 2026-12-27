/** @type { import('@storybook/react').Preview } */
const preview = {
  parameters: {
    options: {
      storySort: {
        // Compares numbers by value, so "10." comes after "9.".
        method: "alphabetical",
        order: ["*", "ts-query Studio", ["Overview", "Demo"]],
      },
    },
    actions: { argTypesRegex: "^on[A-Z].*" },
    controls: {
      matchers: {
        color: /(background|color)$/i,
        date: /Date$/i,
      },
    },
  },
};

export default preview;
