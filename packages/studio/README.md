# ts-query Studio

A React component for browsing and editing a SQL database: tables, rows, filters, search, CSV export, and changes of the structure. It works with PostgreSQL, MySQL, MariaDB, SQLite and DuckDB.

It is only a frontend. Everything the user does becomes a [ts-query](https://github.com/jakubknejzlik/ts-query) statement, which Studio hands to your API, and your API decides what is allowed.

**[Live demo](https://jakubknejzlik.github.io/ts-query/?path=/story/ts-query-studio-demo--playground)** · **[Documentation](https://jakubknejzlik.github.io/ts-query/?path=/docs/ts-query-studio-overview--docs)**

```sh
npm install @jakub.knejzlik/ts-query @jakub.knejzlik/ts-query-studio
```

It needs React 18 or 19, and ts-query 0.17 or newer, also in the API.

## In your React app

```tsx
import { DataStudio, type DataAdapter } from "@jakub.knejzlik/ts-query-studio";
import "@jakub.knejzlik/ts-query-studio/styles.css";

// Outside the component: a new adapter loads everything again.
const adapter: DataAdapter = {
  dialect: "postgres",
  execute: async (query, { signal }) => {
    const response = await fetch("/api/query", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: query.serialize() }),
      signal,
    });
    if (!response.ok) throw new Error(await response.text());
    return response.json();
  },
};

// Studio fills its parent, so the parent needs a height.
export const Database = () => (
  <div style={{ height: "100vh" }}>
    <DataStudio adapter={adapter} readOnly />
  </div>
);
```

## In your API

The API turns the statement into SQL and runs it. This one, with [pg](https://node-postgres.com), only lets the user read:

```ts
import { Q } from "@jakub.knejzlik/ts-query";
import { Pool } from "pg";

const db = new Pool();

export async function runQuery(body: { query: string }) {
  const query = Q.deserialize(body.query, {
    allowRaw: false,
    allowedNodes: [
      "SelectQuery",
      "show_tables",
      "describe_table",
      "show_primary_key",
      "show_indexes",
      "show_foreign_keys",
    ],
  });
  // Check here who the user is and which tables they may read.
  const { sql, bindings } = query.toSQLWithBindings(Q.flavors.postgres);
  const { rows, rowCount } = await db.query(sql, bindings);
  return { rows, affectedRows: rowCount };
}
```

To let users edit rows, remove `readOnly` and allow `InsertMutation`, `UpdateMutation` and `DeleteMutation` too. Read [Adapter](https://jakubknejzlik.github.io/ts-query/?path=/docs/ts-query-studio-overview--docs#adapter) in the documentation first: it says what to check, and how to send dates and large numbers so that they can be saved back.

## Development

See [CONTRIBUTING.md](https://github.com/jakubknejzlik/ts-query/blob/main/packages/studio/CONTRIBUTING.md).
