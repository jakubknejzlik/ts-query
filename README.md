# @jakub.knejzlik/ts-query

[![Documentation](https://img.shields.io/badge/GitHub%20Pages-Documentation-blue)](https://jakubknejzlik.github.io/ts-query/)

A fluent, immutable SQL query builder for TypeScript. Build a query once, render it
for MySQL, MariaDB, PostgreSQL, SQLite, DuckDB or Amazon Timestream, and serialize it to send
it between a client and a server.

ts-query only builds SQL. It does not connect to a database or run anything. A separate
package [runs migrations](#run-migrations).

## Installation

```sh
npm install @jakub.knejzlik/ts-query
```

## Quick start

```ts
import { Q, Cond, Fn } from "@jakub.knejzlik/ts-query";

const query = Q.select()
  .field("u.id")
  .field(Fn.count("o.id"), "orders")
  .from("users", "u")
  .leftJoin(Q.table("orders", "o"), Cond.columnEqual("u.id", "o.user_id"))
  .where(Cond.equal("u.active", true))
  .groupBy("u.id")
  .limit(10);

const { sql, bindings } = query.toSQLWithBindings(Q.flavors.postgres);
// sql: SELECT "u"."id", COUNT("o"."id") AS "orders" FROM "users" AS "u"
//      LEFT JOIN "orders" AS "o" ON "u"."id" = "o"."user_id"
//      WHERE "u"."active" = $1 GROUP BY "u"."id" LIMIT $2
// bindings: [true, 10]
```

`query.toSQL(flavor)` returns a single string with the values escaped inline. Without
a flavor, both methods render MySQL.

### Change data

```ts
Q.insert("users").values([{ id: 1, name: "Alice" }]);
Q.update("users").set({ name: "Bob" }).where(Cond.equal("id", 1));
Q.delete("users").where(Cond.equal("id", 1));
```

### Define a schema

```ts
import { Q, T } from "@jakub.knejzlik/ts-query";

Q.createTable("members")
  .column("id", T.int64(), { primaryKey: true })
  .column("tenant_id", T.int64(), { nullable: false });

// Since version 0.17
Q.createIndex("members_tenant").on("members").column("tenant_id");
```

### Run migrations

A separate package, `@jakub.knejzlik/ts-query-migrations`, applies schema changes
written with ts-query to a database:

```ts
import { migrate, migration } from "@jakub.knejzlik/ts-query-migrations";
import { postgres } from "@jakub.knejzlik/ts-query-migrations/postgres";

const addNote = migration("20260105090000_add_note", [
  Q.alterTable("members").addColumn("note", T.string()),
]);

await migrate(postgres(client), [addNote]);
```

See [Migrations](https://jakubknejzlik.github.io/ts-query/?path=/docs/10-migrations--docs)
for the rules, a check for CI and how to start in an existing project.

### Accept queries from a client

```ts
// Client
const payload = query.serialize({ version: 1 });

// Server
const received = Q.deserialize(payload, {
  allowedNodes: ["SelectQuery"],
  allowRaw: false,
  functions: ["COUNT"],
  maxDepth: 0,
});
```

These guards check the structure of a query. They do not decide who may read which
table, so apply your own policy before you run it. See
[Guarding untrusted queries](https://jakubknejzlik.github.io/ts-query/?path=/docs/7-guarding-untrusted-queries--docs).

## Supported databases

| Database          | Flavor                    | Queries and mutations | Schema changes | Introspection |
| ----------------- | ------------------------- | --------------------- | -------------- | ------------- |
| MySQL             | `Q.flavors.mysql`         | Yes                   | Yes            | Partly        |
| MariaDB           | `Q.flavors.mariadb`       | Yes                   | Yes            | Partly        |
| PostgreSQL        | `Q.flavors.postgres`      | Yes                   | Yes            | Yes           |
| SQLite            | `Q.flavors.sqlite`        | Yes                   | Yes            | Partly        |
| DuckDB            | `Q.flavors.duckdb`        | Yes                   | Yes            | Yes           |
| Amazon Timestream | `Q.flavors.awsTimestream` | Yes                   | No             | No            |

Indexes, and introspection on MySQL and SQLite, are supported since version 0.17.
Databases differ in types and options. See the
[full support matrix](https://jakubknejzlik.github.io/ts-query/?path=/docs/9-database-support--docs).

## Documentation

The [documentation](https://jakubknejzlik.github.io/ts-query/) has examples you can
edit in the browser:

- [Query](https://jakubknejzlik.github.io/ts-query/?path=/docs/1-query--docs): select, joins, mutations, create table or view from a query
- [Conditions](https://jakubknejzlik.github.io/ts-query/?path=/docs/2-conditions--docs)
- [Functions](https://jakubknejzlik.github.io/ts-query/?path=/docs/3-functions--docs)
- [Dates and timezones](https://jakubknejzlik.github.io/ts-query/?path=/docs/4-dates-and-timezones--docs)
- [Serialization and SQL](https://jakubknejzlik.github.io/ts-query/?path=/docs/5-serialization-sql--docs): bindings, wire format, compression
- [Transformations](https://jakubknejzlik.github.io/ts-query/?path=/docs/6-transformations--docs): tenant filters, access rules
- [Guarding untrusted queries](https://jakubknejzlik.github.io/ts-query/?path=/docs/7-guarding-untrusted-queries--docs)
- [Schema and indexes](https://jakubknejzlik.github.io/ts-query/?path=/docs/8-schema-and-indexes--docs): tables, columns, keys, indexes, introspection
- [Database support](https://jakubknejzlik.github.io/ts-query/?path=/docs/9-database-support--docs): support matrix, database differences, [upgrade notes](https://jakubknejzlik.github.io/ts-query/?path=/docs/9-database-support--docs#upgrade-notes)
- [Migrations](https://jakubknejzlik.github.io/ts-query/?path=/docs/10-migrations--docs): running, existing projects, CI, `schema.json`

## Development

```sh
npm test           # run the test suite
npm run build      # compile to dist/
npm run storybook  # run the documentation locally on port 6006
```

The documentation source is in [`src/stories`](src/stories). It is published to GitHub
Pages from `main`.

## Contributing

Contributions are welcome. Please open a pull request or an
[issue](https://github.com/jakubknejzlik/ts-query/issues).

## License

[MIT](LICENSE)
