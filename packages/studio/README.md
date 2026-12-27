# ts-query Studio

A React component for browsing a SQL database, built on [ts-query](https://github.com/jakubknejzlik/ts-query): a list of tables with their columns next to the rows of the open table, with sorting, filters, search and CSV export. Rows can be added, deleted, and edited in a cell or in a form, and tables, columns, indexes and foreign keys can be created, changed and dropped. It is only a frontend: it sends ts-query statements to your API.

It needs ts-query 0.17 or newer. See the [documentation](https://jakubknejzlik.github.io/ts-query/?path=/docs/ts-query-studio-overview--docs) and the [live demo](https://jakubknejzlik.github.io/ts-query/?path=/story/ts-query-studio-demo--playground).

```sh
npm install @jakub.knejzlik/ts-query @jakub.knejzlik/ts-query-studio
```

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

## Release

The package has its own version. To release it, change `version` in `package.json` and `package-lock.json` in a pull request (`npm version 0.2.0 --no-git-tag-version`). **Merging that pull request publishes the version.**

[release-studio.yml](https://github.com/jakubknejzlik/ts-query/blob/main/.github/workflows/release-studio.yml) sees a version that is not on npm yet, runs all tests, installs the package next to ts-query from npm, checks its types, renders it, publishes it and tags the commit as `studio-v0.2.0`. If a step fails, run the failed jobs again in GitHub Actions.

npm accepts the release because this workflow is a trusted publisher of the package. A new trusted publisher expires unless it publishes successfully within 2 days. If it has expired, remove it (`npx npm@latest trust list` shows its id) and add it again shortly before a release:

```sh
npx npm@latest trust github @jakub.knejzlik/ts-query-studio \
  --file release-studio.yml --repo jakubknejzlik/ts-query --allow-publish
```
