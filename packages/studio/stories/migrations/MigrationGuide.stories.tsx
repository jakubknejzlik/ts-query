import { MigrationGuide } from "./MigrationGuide.js";

export default {
  title: "11. Migrations playground",
  component: MigrationGuide,
  args: { height: "calc(100vh - 2px)" },
  argTypes: { height: { table: { disable: true } } },
  parameters: { layout: "fullscreen", controls: { disable: true } },
};

export const Playground = {};
