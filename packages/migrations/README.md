# ts-query migrations

Applies database migrations written with [ts-query](https://github.com/jakubknejzlik/ts-query) to Cloudflare D1, SQLite, PostgreSQL, MySQL, MariaDB and DuckDB. Apache Iceberg, including Amazon S3 Tables, is experimental and has not been verified on a real S3 table bucket.

```sh
npm install @jakub.knejzlik/ts-query @jakub.knejzlik/ts-query-migrations
```

It needs ts-query 0.17 or newer and your own database driver.

**[Documentation](https://jakubknejzlik.github.io/ts-query/?path=/docs/10-migrations--docs)** · **[Small example](https://github.com/jakubknejzlik/ts-query/tree/main/packages/migrations/test/example)**

## Write a migration

```ts
// migrations/20261226193000_add_order_total.ts
import { migration } from "@jakub.knejzlik/ts-query-migrations";
import { L, Q, T } from "@jakub.knejzlik/ts-query";

export default migration("20261226193000_add_order_total", [
  Q.alterTable("orders").addColumn("total", T.int32(), { nullable: false, default: L.number(0) }),
]);
```

The key is a UTC time and a short description. Once a migration is on the main branch, it never changes. On MySQL and MariaDB, each migration contains a single schema change. On Iceberg, it changes a single table.

## Run the migrations

```ts
import { migrate } from "@jakub.knejzlik/ts-query-migrations";
import { d1 } from "@jakub.knejzlik/ts-query-migrations/d1";
import addOrderTotal from "./migrations/20261226193000_add_order_total";

await migrate(d1(env.DB), [addOrderTotal]);
```

Run it in every deployment, before the new version of the application starts. It applies the migrations that the database does not have yet. For other databases, import `sqlite`, `postgres`, `mysql` (also for MariaDB), `duckdb` or `iceberg` (also for Amazon S3 Tables) from the path of the same name.

**Does the database already have tables?** Write its current schema as the first migrations and record them with `baseline`, which does not run them. Follow [Start in an existing project](https://jakubknejzlik.github.io/ts-query/?path=/docs/10-migrations--docs#start-in-an-existing-project).

## Also in the package

- `composeMigrations` [joins migrations of several packages](https://jakubknejzlik.github.io/ts-query/?path=/docs/10-migrations--docs#migrations-from-several-packages), for example shared and local ones.
- `schemaJson` computes the final schema from the migrations without a database, as [one file](https://jakubknejzlik.github.io/ts-query/?path=/docs/10-migrations--docs#the-current-schema-in-one-file) for people and agents to read.
- `verify` [checks in CI](https://jakubknejzlik.github.io/ts-query/?path=/docs/10-migrations--docs#check-in-ci) that new and existing databases end with the same schema.

## Development

The package has its own lockfile. Its type check reads the build of ts-query, so build the root first.

```sh
npm ci && npm run build   # in the root
cd packages/migrations
npm ci
npm run typecheck
npm test                  # SQLite, DuckDB and local D1, needs Node 24
npm run test:databases    # also PostgreSQL, MySQL, MariaDB and Iceberg, needs Docker
```

`test:databases` leaves its containers running, so the next run is quick. Stop them with `docker compose -f test/compose.yaml down`.

## Release

The package has its own version. To release it, change `version` in `package.json` and `package-lock.json` in a pull request (`npm version 0.2.0 --no-git-tag-version`). **Merging that pull request publishes the version.**

[release-migrations.yml](https://github.com/jakubknejzlik/ts-query/blob/main/.github/workflows/release-migrations.yml) sees a version that is not on npm yet, runs all tests, installs the package next to ts-query from npm, runs a migration with it, publishes it and tags the commit as `migrations-v0.2.0`. If a step fails, run the failed jobs again in GitHub Actions.

npm accepts the release because this workflow is a trusted publisher of the package. A new trusted publisher expires unless it publishes successfully within 2 days. If it has expired, remove it (`npx npm@latest trust list` shows its id) and add it again shortly before a release:

```sh
npx npm@latest trust github @jakub.knejzlik/ts-query-migrations \
  --file release-migrations.yml --repo jakubknejzlik/ts-query --allow-publish
```
