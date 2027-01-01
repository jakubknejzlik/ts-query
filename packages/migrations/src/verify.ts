import type { Migration } from "./migration.js";
import { migrate, type RawOptions } from "./migrate.js";
import type { SchemaItem, Target } from "./target.js";

export interface VerifyOptions<T extends Target> extends RawOptions {
  /** Returns a new empty database. It is called twice. */
  create: () => Promise<T> | T;
  /** The migrations of the main branch, which production already has. */
  base: readonly Migration[];
  /** All migrations of this branch. */
  migrations: readonly Migration[];
  /** Inserts typical rows after `base`, to catch what an empty database cannot. */
  seed?: (target: T) => Promise<unknown>;
}

const NOT_NEW = "`create` must return a new empty database each time";
async function assertNew(target: Target) {
  await target.createLedger();
  if ((await target.readLedger()).length) throw new Error(NOT_NEW);
}

const lines = (schema: SchemaItem[]) => schema.map(({ table, kind, item }) => `${table}: ${kind} ${item}`);

/**
 * The check for CI. Builds one database from zero and one the way production
 * gets there, and throws when a migration fails or the schemas differ.
 */
export async function verify<T extends Target>(options: VerifyOptions<T>): Promise<void> {
  const { create, base, migrations, seed, allowRaw } = options;
  const production = await create();
  const untouched = lines(await production.readSchema());
  await assertNew(production);
  await migrate(production, base, { allowRaw });
  await seed?.(production);
  await migrate(production, migrations, { allowRaw });

  const fromZero = await create();
  await assertNew(fromZero);
  // Something may already be there, such as the tables of an extension, but the same both times.
  if (lines(await fromZero.readSchema()).join() !== untouched.join()) throw new Error(NOT_NEW);
  await migrate(fromZero, migrations, { allowRaw });

  const a = lines(await production.readSchema());
  const b = lines(await fromZero.readSchema());
  const only = (from: string[], other: string[]) => from.filter((line) => !other.includes(line));
  const difference = [
    ...only(a, b).map((line) => `  only after main:  ${line}`),
    ...only(b, a).map((line) => `  only from zero:   ${line}`),
  ];
  if (difference.length)
    throw new Error(`The schema depends on the order of the migrations:\n${difference.join("\n")}`);
}
