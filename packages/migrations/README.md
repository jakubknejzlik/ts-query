# ts-query migrations

Applies database migrations written with [ts-query](https://github.com/jakubknejzlik/ts-query) to Cloudflare D1, SQLite, PostgreSQL and MySQL.

```ts
import { migrate, migration } from "@jakub.knejzlik/ts-query-migrations";
import { d1 } from "@jakub.knejzlik/ts-query-migrations/d1";

const addOrderTotal = migration("20261226193000_add_order_total", [
  Q.alterTable("orders").addColumn("total", T.int32(), { nullable: false, default: L.number(0) }),
]);

await migrate(d1(env.DB), [addOrderTotal]);
```

It needs ts-query 0.17 or newer. The rules and the whole documentation are in [Migrations](https://jakubknejzlik.github.io/ts-query/?path=/docs/10-migrations--docs), a small example is in [test/example](https://github.com/jakubknejzlik/ts-query/tree/main/packages/migrations/test/example).

## Development

The package has its own lockfile. Its type check reads the build of ts-query, so build the root first.

```sh
npm ci && npm run build   # in the root
cd packages/migrations
npm ci
npm run typecheck
npm test                  # SQLite and local D1, needs Node 24
npm run test:databases    # also PostgreSQL and MySQL, needs Docker
```

`test:databases` leaves its containers running, so the next run is quick. Stop them with `docker compose -f test/compose.yaml down`.

## Release

The package has its own version and its own tags. A tag must start with `migrations-v`: every tag that starts with `v` releases ts-query itself.

1. Change `version` in `package.json` and `package-lock.json` in a pull request and merge it.
2. Push the tag from main, for example `git tag migrations-v0.2.0 && git push origin migrations-v0.2.0`.

[release-migrations.yml](https://github.com/jakubknejzlik/ts-query/blob/main/.github/workflows/release-migrations.yml) then compares the tag with the version, runs all tests, installs the package next to ts-query from npm, runs a migration with it and publishes it.

npm accepts a release from GitHub only for a package that already exists, so the first version is published by hand, after ts-query 0.17 is on npm:

```sh
npm ci && npm run build   # in the root, on main
cd packages/migrations
npm ci
node test/package.mjs
npm login
npm publish --access public
npx npm@latest trust github @jakub.knejzlik/ts-query-migrations \
  --file release-migrations.yml --repo jakubknejzlik/ts-query --allow-publish
```
