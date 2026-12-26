# ts-query Studio

A React component for browsing a SQL database, built on [ts-query](../../README.md): a list of tables with their columns next to the rows of the open table, with sorting, filters, search and CSV export. Rows can be edited in a cell or in a form, and tables, columns, indexes and foreign keys can be created, changed and dropped. It is only a frontend: it sends ts-query statements to your API.

The package is not on npm yet. The Storybook of this repository has a live demo and the documentation: run `npm run storybook` in the root and open _ts-query Studio_.

## Development

Studio has its own lockfile. Its type check reads the build of ts-query, so build the root first.

```sh
npm ci && npm run build   # in the root
cd packages/studio
npm ci
npm run typecheck
npm test
npm run test:databases                        # MySQL and PostgreSQL, needs Docker
(cd ../.. && npm run build-storybook) && npm run test:browser   # needs Chrome
```

`test:databases` leaves its containers running, so the next run is quick. Stop them with `docker compose -f test/databases/compose.yaml down`. To use another Chromium for `test:browser`, set `CHROMIUM_PATH`.

- `src/core` has no React: it turns what the user does into ts-query statements (`source.ts`, and `structure.ts` for tables, columns, indexes and foreign keys).
- `src/react` is the component. Its styles are in `src/styles.css`.
- `stories/demo` is the SQLite database of the demo. The tests use it too.
