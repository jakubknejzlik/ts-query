# Schema migrations: one procedure for every project

**Status: proposal.** Nothing here is part of the published package yet. The procedure is tested on SQLite, local Cloudflare D1, PostgreSQL 18 and MySQL 8.4 by the [scenarios](../scenarios/migrations/migrations.scenario.ts), which run in CI.

ts-query describes a schema change and turns it into SQL. This document defines everything around that SQL: how a migration is named, stored, recorded, applied and tested.

## The rules

1. **A migration is one committed SQL file.** Its file name is its unique key: `20261226193000_add_order_total.sql`, a UTC time and a short description.
2. **A migration runs when its key is not in the ledger.** Nothing else decides. A file that is older than the last applied one still runs.
3. **Missing migrations run in key order.** The time in the name only sorts them.
4. **A migration on the main branch never changes.** A mistake is fixed by a new migration. There are no down migrations.
5. **A migration and its ledger row are written together**, or not at all. MySQL cannot do this for schema changes, so there a migration contains [a single schema change](#mysql).
6. **When the history does not match the files, the run stops** before it changes anything.
7. **CI builds the database twice**: from zero, and from the state of the main branch. Both must end with the same schema.

## Writing a migration

Describe the change with ts-query, render it for the database of the project and commit the result:

```ts
import { L, Q, T } from "@jakub.knejzlik/ts-query";

Q.alterTable("orders")
  .addColumn("total", T.int32(), { nullable: false, default: L.number(0) })
  .toSQL(Q.flavors.sqlite);
```

```sql
-- migrations/20261226193000_add_order_total.sql
ALTER TABLE `orders` ADD COLUMN `total` INTEGER NOT NULL DEFAULT 0
```

**Commit the SQL and do not render it during the deployment.** A new version of ts-query may render the same change differently. The checksum of an applied migration would then no longer match, and a new database would get different SQL than the old one.

- **Several statements** are separated by a line with `--> statement-breakpoint`. The runner splits on this marker and never has to parse SQL, so semicolons in strings and triggers are safe.
- **Custom SQL** is a normal migration. Use it for anything that ts-query cannot describe, and for changes of data. It follows the same rules.
- **Leave out `IF NOT EXISTS` and `IF EXISTS`.** The ledger already prevents a second run. These options hide a conflict between two branches instead of reporting it.
- **Keep line endings stable**, because the checksum covers every byte: `migrations/*.sql text eol=lf` in `.gitattributes`.
- **The previous version of the application runs against the new schema** for a moment, and for longer after the application is rolled back. Add first, switch the application, and remove the old column in a later release.

Indexes, foreign keys and automatic IDs are waiting in #38, #52 and #56. Until they are released, write them as custom SQL.

## The ledger

```sql
CREATE TABLE _migrations (
  filename   TEXT PRIMARY KEY,
  checksum   TEXT NOT NULL,  -- SHA-256 of the file
  applied_at TEXT NOT NULL   -- UTC, for people only
)
```

The primary key also protects against two runners. On MySQL the columns are `VARCHAR` and `CHAR`, and `applied_at` can be `NULL`, which means *started, result unknown*.

Before the first missing migration runs, the runner compares the ledger with the files:

| Finding | What it means | What to do |
| --- | --- | --- |
| Checksum differs | An applied migration was edited | Restore the file and write a new migration |
| File is missing | The migration was deleted or renamed, or the database belongs to another branch | Restore the file, or use a separate database for each branch |
| `applied_at` is `NULL` | A MySQL run was interrupted | See [MySQL](#mysql) |

## Order and parallel branches

Two branches start from the same main. Branch A creates its migration on Monday, branch B on Tuesday. B is merged and deployed first.

A runner that only looks for migrations *newer than the last applied one* never runs A, and reports success. Drizzle ORM 0.45.4, the current stable release, [works this way](https://github.com/drizzle-team/drizzle-orm/blob/0.45.4/drizzle-orm/src/mysql-core/dialect.ts). Version 1, now a release candidate, [compares names instead](https://orm.drizzle.team/docs/v0-v1-changes), as this proposal does.

Rule 2 runs A. The price is that the order can differ: this database ran B and then A, while a new one runs A and then B. For independent changes the result is the same. Where it is not, rule 7 finds it, provided that the check runs on the merged state:

- run it on every push to main, starting from the previous commit of main, and
- require branches to be up to date before merging if the conflict must be found earlier.

The comparison covers the schema, not the data. Two migrations that change the same rows need a person to look at their order. When one migration depends on another, it needs a later key. Rename the file before it is merged if necessary.

## When a migration fails in the middle

| Database | How the migration and its ledger row stay together | After a failure |
| --- | --- | --- |
| PostgreSQL | One transaction, schema changes included | Nothing stays. Fix and run again |
| SQLite | One transaction, schema changes included | Nothing stays. Fix and run again |
| D1 | One `batch()`, because D1 [refuses `BEGIN` and `COMMIT`](https://developers.cloudflare.com/d1/worker-api/d1-database/) | Nothing stays. Fix and run again |
| MySQL, data only | One transaction | Nothing stays. Fix and run again |
| MySQL, schema change | Not possible, see below | Depends on the kind of failure |

A migration often fails on data that an empty database does not have, for example a unique index over duplicates. The failed file blocks everything after it, so the fix gets an **earlier** key than the failed migration and runs before it.

Statements that PostgreSQL does not allow in a transaction, such as `CREATE INDEX CONCURRENTLY`, are outside this procedure.

### MySQL

MySQL [commits before and after every schema change](https://docs.oracle.com/cd/E17952_01/mysql-8.4-en/implicit-commit.html). A transaction around a migration looks safe and does nothing: when the second `ALTER TABLE` fails, the first one stays and the ledger does not know about it.

A single schema change is [atomic](https://docs.oracle.com/cd/E17952_01/mysql-8.4-en/atomic-ddl.html), it either happens or it does not. Therefore a MySQL migration contains **either one schema change, or only data changes**, and the runner refuses anything else. A schema change runs in three steps:

1. Write the ledger row with `applied_at = NULL`.
2. Run the statement. If the server refuses it, nothing has changed, so the row is deleted.
3. Fill in `applied_at`.

If the connection is lost in between, the row stays and every further run stops. A person looks whether the change is in the database, and then either fills in `applied_at`, or deletes the row to run the migration again.

### Two runs at the same time

PostgreSQL and MySQL hold a lock for the whole run (`pg_advisory_lock`, `GET_LOCK`). SQLite and D1 write the ledger row as the first statement, so the slower run fails on the primary key before it changes anything, reads the ledger again and continues.

## Rebuilding a table on SQLite and D1

SQLite cannot change the type or the constraints of a column. The table has to be created again and the rows copied. **If another table refers to it with `ON DELETE CASCADE` or `SET NULL`, dropping the old table deletes those rows or clears their references, and the migration succeeds.** Switching foreign key checks off does not prevent it on D1. Details are in #53.

Until ts-query can refuse such a rebuild on its own, start the migration with this guard and replace `customers`:

```sql
CREATE TABLE rebuild_guard (tables TEXT CONSTRAINT rebuild_would_change_referencing_rows CHECK (tables IS NULL))
--> statement-breakpoint
INSERT INTO rebuild_guard
  SELECT group_concat(m.name) FROM sqlite_master m JOIN pragma_foreign_key_list(m.name) f
  WHERE m.type = 'table' AND m.name NOT LIKE '\_cf\_%' ESCAPE '\'
    AND lower(f."table") = 'customers' AND f.on_delete IN ('CASCADE', 'SET NULL', 'SET DEFAULT')
--> statement-breakpoint
DROP TABLE rebuild_guard
```

When nothing dangerous refers to the table, continue in the same file. This order keeps the rows of tables that refer to it without an action:

```sql
PRAGMA defer_foreign_keys = ON
--> statement-breakpoint
CREATE TABLE customers_copy AS SELECT * FROM customers
--> statement-breakpoint
DROP TABLE customers
--> statement-breakpoint
CREATE TABLE customers (id INTEGER PRIMARY KEY, email TEXT)
--> statement-breakpoint
INSERT INTO customers (id, email) SELECT id, email FROM customers_copy
--> statement-breakpoint
DROP TABLE customers_copy
```

Indexes and triggers of the table disappear with it and have to be created again.

## What CI checks in a project

1. **Nothing old changed.** This prints nothing: `git diff --name-only --diff-filter=MDRT origin/main...HEAD -- migrations`
2. **From zero.** All migrations run on an empty database.
3. **From main.** The migrations of the main branch run first, then a few typical rows are inserted, then the new migrations run. This is what production will do, and the rows catch what an empty database cannot.
4. **Same result.** The schemas from steps 2 and 3 are equal.

Use the same database engine and version as production.

## Scenarios

```bash
npm ci
cd scenarios/migrations
npm ci
npm test                 # SQLite and local D1, needs Node 24 and nothing else
npm run test:databases   # also PostgreSQL and MySQL, needs Docker
```

| Scenario | SQLite | D1 | PostgreSQL | MySQL |
| --- | --- | --- | --- | --- |
| From zero, second run | ✓ | ✓ | ✓ | ✓ |
| Branch merged late, branches whose order matters | ✓ | ✓ | ✓ | ✓ |
| Applied migration edited or missing | ✓ | ✓ | ✓ | ✓ |
| Failure on existing data and the fix | ✓ | ✓ | ✓ | ✓ |
| Failure in the middle, data only | ✓ | ✓ | ✓ | ✓ |
| Failure in the middle, schema changes | ✓ | ✓ | ✓ | refused in advance |
| Connection lost during a schema change | | | | ✓ |
| Two runs at the same time | ✓ | ✓ | ✓ | ✓ |
| Table rebuild and its guard | ✓ | ✓ | | |

The [runner](../scenarios/migrations/migrate.ts) in the scenarios is a test helper. D1 runs locally in Miniflare, a remote D1 database was not tested.

## Moving an existing project

- **Old file names stay.** `0001_initial.sql` sorts before every name that starts with a year. New files use the time.
- **Workbase SDK** already has committed SQL, checksums, a ledger with these three columns and one batch for each migration. It differs in the order: files are numbered without gaps, and a migration older than the last applied one stops the run. Two branches therefore get the same number and one of them has to be generated again. Its plugins have a second ledger with a position instead of a time.
- **A project with another tool or without a ledger** starts with a file that creates its current schema. On existing databases this file is only recorded as applied, after comparing it with the real schema. No scenario covers this step yet.

## Open questions

1. **Where does the runner live?** Recommendation: a small separate package in this repository, created once this procedure is agreed. ts-query itself only generates SQL, has no database drivers and also runs in the browser. If every project keeps its own runner, the rules will drift apart. The scenarios would become the tests of that package.
2. **Set or chain?** The proposal runs every missing migration and lets CI compare the results. Workbase SDK keeps one fixed order and makes the second branch regenerate its migration. The chain guarantees the same order everywhere, the set needs less work with parallel branches. Recommendation: the set, as long as the check in CI is mandatory.
3. **Is one schema change per file acceptable on MySQL?** It means more files. The alternative is to record progress after each statement, which makes both the ledger and the recovery harder to understand. Recommendation: one change per file.
