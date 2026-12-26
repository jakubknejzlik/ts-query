import React, { useEffect, useState } from "react";
import type { Database } from "@sqlite.org/sqlite-wasm";
import { DataStudio, type DataAdapter } from "../src/react/index.js";
import "../src/styles.css";
import { openDemoDatabase } from "./demo/database.js";
import { sqliteAdapter } from "./demo/sqlite-adapter.js";

// All stories share one database, which lives until the page is reloaded.
let opened: Promise<Database> | undefined;

interface DemoProps {
  theme: "light" | "dark";
  density: "compact" | "comfortable";
  defaultTable?: string;
  height: number | string;
  width?: number;
}

export function Demo({ height, width, ...props }: DemoProps) {
  const [adapter, setAdapter] = useState<DataAdapter>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    opened ??= openDemoDatabase();
    opened.then(
      (db) => active && setAdapter(sqliteAdapter(db)),
      () => active && setFailed(true)
    );
    return () => {
      active = false;
    };
  }, []);
  return (
    <div style={{ height, width, border: "1px solid #cfcfd4" }}>
      {adapter && <DataStudio adapter={adapter} {...props} />}
      {!adapter && (
        <p style={{ padding: 16, fontFamily: "sans-serif" }}>
          {failed
            ? "The demo database could not start in this browser."
            : "Starting the demo database…"}
        </p>
      )}
    </div>
  );
}

export default {
  title: "ts-query Studio/Demo",
  component: Demo,
  args: {
    theme: "light",
    density: "compact",
    defaultTable: "orders",
    height: "calc(100vh - 2px)",
  },
  argTypes: {
    theme: { control: "inline-radio", options: ["light", "dark"] },
    density: { control: "inline-radio", options: ["compact", "comfortable"] },
    defaultTable: { table: { disable: true } },
    height: { table: { disable: true } },
    width: { table: { disable: true } },
  },
  parameters: { layout: "fullscreen" },
};

export const Playground = {};
export const Dark = { args: { theme: "dark" } };
export const PickATable = { args: { defaultTable: undefined } };
export const Narrow = { args: { width: 390, height: 760 } };
