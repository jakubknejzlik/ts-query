import React, { useEffect, useMemo, useRef, useState } from "react";
import { DataStudio } from "../../src/react/index.js";
import "../../src/styles.css";
import { sqliteAdapter } from "../demo/sqlite-adapter.js";
import { run, type Result } from "./run.js";
import { steps } from "./steps.js";
import "./guide.css";

const all = steps.map((step) => step.migration.key);

/** Switch migrations on and off and see the database and schema.json they make. */
export function MigrationGuide({ height = 680 }: { height?: number | string }) {
  const [enabled, setEnabled] = useState(() => new Set(all.slice(0, 2)));
  const [result, setResult] = useState<Result>();
  const [broken, setBroken] = useState(false);
  const [view, setView] = useState<"database" | "schema">("database");
  const table = useRef("orders");

  // Every change starts from an empty database, as a new developer would.
  useEffect(() => {
    let active = true;
    run(
      steps.map((step) => step.migration).filter(({ key }) => enabled.has(key))
    ).then(
      (next) => (active ? setResult(next) : next.db.close()),
      () => active && setBroken(true)
    );
    return () => {
      active = false;
    };
  }, [enabled]);
  useEffect(() => () => void result?.db.close(), [result]);
  const adapter = useMemo(() => result && sqliteAdapter(result.db), [result]);

  const toggle = (key: string) =>
    setEnabled((before) => {
      const next = new Set(before);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  const status = (key: string) => {
    if (!enabled.has(key) || !result) return undefined;
    if (result.applied.includes(key)) return "applied";
    return result.failed?.key === key ? "failed" : "not run";
  };
  const open = [table.current, "orders", "customers"].find((name) =>
    result?.tables.includes(name)
  );

  return (
    <div className="guide sb-unstyled">
      <div className="guide-steps">
        <div className="guide-bar">
          <strong>Migrations</strong>
          <button type="button" onClick={() => setEnabled(new Set(all))}>
            All
          </button>
          <button type="button" onClick={() => setEnabled(new Set())}>
            None
          </button>
        </div>
        <ol>
          {steps.map(({ migration: { key }, title, note, source }, index) => (
            <li key={key} data-status={status(key)}>
              <div className="guide-step">
                <label>
                  <input
                    type="checkbox"
                    checked={enabled.has(key)}
                    onChange={() => toggle(key)}
                  />
                  {title}
                </label>
                {status(key) && <span>{status(key)}</span>}
                <button
                  type="button"
                  aria-label={`Run up to ${title}`}
                  title="Switch on everything up to this migration, and nothing after it"
                  onClick={() => setEnabled(new Set(all.slice(0, index + 1)))}
                >
                  Run up to here
                </button>
              </div>
              <p>{note}</p>
              <details>
                <summary>{key}.ts</summary>
                <pre>{source}</pre>
              </details>
            </li>
          ))}
        </ol>
      </div>
      <div className="guide-result" style={{ height }}>
        <div className="guide-bar">
          {(["database", "schema"] as const).map((name) => (
            <button
              key={name}
              type="button"
              aria-pressed={view === name}
              onClick={() => setView(name)}
            >
              {name === "database" ? "Database" : "schema.json"}
            </button>
          ))}
        </div>
        {result?.failed && (
          <p role="alert">
            <strong>{result.failed.message}</strong>
            <br />
            Nothing of this migration stays, and the ones after it did not run.
            Below is the state before it.
          </p>
        )}
        {broken && <p role="alert">SQLite could not start in this browser.</p>}
        {!result && !broken && <p>Starting the database…</p>}
        {result && view === "schema" && (
          // biome-ignore lint/a11y/noNoninteractiveTabindex: the keyboard needs focus to scroll it
          <pre className="guide-schema" tabIndex={0} aria-label="schema.json">
            {result.schema}
          </pre>
        )}
        {adapter && view === "database" && (
          <div className="guide-studio">
            <DataStudio
              adapter={adapter}
              defaultTable={open}
              onTableChange={(name) => {
                if (name) table.current = name;
              }}
              readOnly
            />
          </div>
        )}
      </div>
    </div>
  );
}
