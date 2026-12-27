# ts-query Studio

A React component for browsing a SQL database, built on [ts-query](https://github.com/jakubknejzlik/ts-query): a list of tables with their columns next to the rows of the open table, with sorting, filters, search and CSV export. Rows can be edited in a cell or in a form, and tables, columns, indexes and foreign keys can be created, changed and dropped. It is only a frontend: it sends ts-query statements to your API.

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

The package has its own version and its own tags. A tag must start with `studio-v`: every tag that starts with `v` releases ts-query itself.

1. Change `version` in `package.json` and `package-lock.json` in a pull request and merge it.
2. Push the tag from main, for example `git tag studio-v0.2.0 && git push origin studio-v0.2.0`.

[release-studio.yml](https://github.com/jakubknejzlik/ts-query/blob/main/.github/workflows/release-studio.yml) then compares the tag with the version, runs all tests, installs the package next to ts-query from npm, checks its types, renders it and publishes it.

npm accepts a release from GitHub only for a package that already exists, so the first version is published by hand, after ts-query 0.17 is on npm:

```sh
npm ci && npm run build   # in the root, on main
cd packages/studio
npm ci && npm run build
node test/package.mjs
npm login
npm publish --access public
npx npm@latest trust github @jakub.knejzlik/ts-query-studio \
  --file release-studio.yml --repo jakubknejzlik/ts-query --allow-publish
```
