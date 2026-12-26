# ts-query-viewer

A React component for browsing a SQL database, built on [ts-query](../../README.md): a list of tables with their columns next to the rows of the open table, with sorting, filters, search and CSV export. Rows can be edited in a cell or in a form, when the adapter allows it.

The package is not on npm yet. The Storybook of this repository has a live demo and the documentation: run `npm run storybook` in the root and open _Data viewer_.

## Development

The viewer has its own lockfile. Its type check reads the build of ts-query, so build the root first.

```sh
npm ci && npm run build   # in the root
cd packages/viewer
npm ci
npm run typecheck
npm test
```

- `src/core` has no React: types, filters, the `SELECT` and `UPDATE` builders and CSV.
- `src/react` is the component. Its styles are in `src/styles.css`.
- `stories/demo` is the SQLite database of the demo. The tests use it too.
