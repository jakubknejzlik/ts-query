# ts-query migrations

Applies database migrations written with [ts-query](../../README.md) to Cloudflare D1, SQLite, PostgreSQL and MySQL.

```ts
import { migrate, migration } from "@jakub.knejzlik/ts-query-migrations";
import { d1 } from "@jakub.knejzlik/ts-query-migrations/d1";

const addOrderTotal = migration("20261226193000_add_order_total", [
  Q.alterTable("orders").addColumn("total", T.int32(), { nullable: false, default: L.number(0) }),
]);

await migrate(d1(env.DB), [addOrderTotal]);
```

The package is not on npm yet. The rules and the whole documentation are in the [Migrations](../../src/stories/10_Migrations.stories.mdx) story, a small example is in [test/example](test/example).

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
