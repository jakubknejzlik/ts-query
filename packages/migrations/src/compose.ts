import { MetadataOperationType, Q, summarize, type GuardQuery } from "@jakub.knejzlik/ts-query";
import { MigrationError, ordered } from "./migrate.js";
import type { Migration, Statement } from "./migration.js";
import { allowedNodes } from "./raw.js";

export interface MigrationPackage {
  readonly name: string;
  readonly migrations: readonly Migration[];
  /** Names of the packages whose tables these migrations use. Each has to be in the list too. */
  readonly requires?: readonly string[];
}

const { CREATE_TABLE, CREATE_TABLE_AS, CREATE_VIEW_AS, DROP_TABLE, CREATE_INDEX, DROP_INDEX } = MetadataOperationType;
const CREATES: MetadataOperationType[] = [CREATE_TABLE, CREATE_TABLE_AS, CREATE_VIEW_AS];

interface Usage {
  kind: MetadataOperationType;
  /** The created, changed or dropped table is the first one. */
  tables: string[];
  index?: string;
}

/** `undefined` for raw SQL and for statements of a newer ts-query. */
function usage(statement: Statement): Usage | undefined {
  if (typeof statement === "string") return undefined;
  const json = JSON.stringify(statement);
  let query: GuardQuery;
  try {
    // A package may bring its own copy of ts-query, whose classes `summarize` does not recognize.
    query = Q.deserialize(json, { allowedNodes }) as GuardQuery;
  } catch {
    return undefined;
  }
  const { kind, tables } = summarize(query);
  return { kind, tables, index: JSON.parse(json).indexName };
}

function checkPackages(packages: readonly MigrationPackage[]): void {
  const byName = new Map<string, MigrationPackage>();
  for (const p of packages) {
    if (byName.has(p.name)) throw new Error(`Package "${p.name}" is in the list twice`);
    byName.set(p.name, p);
  }
  const checked = new Set<string>();
  const visit = ({ name, requires = [] }: MigrationPackage, path: string[]): void => {
    if (path.includes(name))
      throw new Error(`Packages require each other: ${[...path.slice(path.indexOf(name)), name].join(" → ")}`);
    if (checked.has(name)) return;
    for (const required of requires) {
      const next = byName.get(required);
      if (!next) throw new Error(`Package "${name}" requires "${required}", which is not in the list`);
      visit(next, [...path, name]);
    }
    checked.add(name);
  };
  for (const p of packages) visit(p, []);
}

/**
 * Joins the migrations of several packages into one list for `migrate`, `verify` and `schemaJson`,
 * in the order in which they run. Needs no database. Throws when two packages use the same key, and
 * when a package uses a table of another one that it does not require or that is created later.
 */
export function composeMigrations(packages: readonly MigrationPackage[]): Migration[] {
  checkPackages(packages);
  const sources = new Map<string, MigrationPackage>();
  for (const source of packages)
    for (const { key } of source.migrations) {
      const other = sources.get(key);
      if (other && other !== source)
        throw new MigrationError("duplicate", key, {
          cause: new Error(`once in "${other.name}" and once in "${source.name}"`),
        });
      sources.set(key, source);
    }
  const list = ordered(
    packages.flatMap((p) => p.migrations),
    {}
  );

  const steps = list.flatMap(({ key, statements }) =>
    statements.map((statement, i) => ({ key, number: i + 1, source: sources.get(key)!, ...usage(statement) }))
  );
  const owners = new Map<string, MigrationPackage>();
  const indexes = new Map<string, string>();
  // Raw SQL may have created any table, so a missing one is not reported after it.
  let unknown = false;

  steps.forEach(({ key, number, source, kind, tables = [], index }, position) => {
    if (!kind) {
      unknown = true;
      return;
    }
    const fail = (reason: string) =>
      new MigrationError("dependency", key, { cause: new Error(`statement ${number}: ${reason}`) });
    const creates = CREATES.includes(kind);
    const indexTable = kind === DROP_INDEX && !tables.length ? indexes.get(index!) : undefined;

    for (const table of indexTable ? [indexTable] : tables) {
      const owner = owners.get(table);
      if (owner) {
        if (owner === source || source.requires?.includes(owner.name)) continue;
        throw fail(
          `"${source.name}" ${creates && table === tables[0] ? "creates" : "uses"} table ${table} of "${
            owner.name
          }", ` + `but does not require that package`
        );
      }
      if (unknown || (creates && table === tables[0])) continue;
      const later = steps.slice(position).find((s) => s.kind && CREATES.includes(s.kind) && s.tables![0] === table);
      if (later && later.source !== source)
        throw fail(`"${source.name}" uses table ${table}, which "${later.source.name}" creates later, in ${later.key}`);
    }

    const [table] = tables;
    if (creates) owners.set(table!, source);
    if (kind === DROP_TABLE) owners.delete(table!);
    if (kind === CREATE_INDEX) indexes.set(index!, table!);
  });
  return list;
}
