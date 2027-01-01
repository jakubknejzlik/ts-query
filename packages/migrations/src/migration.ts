import type { Flavor } from "./target.js";

/** Anything built with ts-query, or a string with one SQL statement that it cannot describe. */
export type Statement =
  | string
  | {
      toSQL(flavor: Flavor): string;
      /** Since ts-query 0.20. Has more than one statement where a database cannot do the change at once. */
      toSQLStatements?(flavor: Flavor): string[];
      toJSON(): unknown;
    };

export interface Migration {
  /** Unique, starts with a UTC time: `yyyymmddhhmmss_what_changes` */
  readonly key: string;
  readonly statements: readonly Statement[];
  readonly allowReferencedDrop?: boolean;
}

export interface MigrationOptions {
  /**
   * SQLite and D1: let `DROP TABLE` delete or change rows of the tables that refer to the
   * dropped one. Not part of the checksum, so it can be added to an applied migration.
   */
  allowReferencedDrop?: boolean;
}

/** Defines one migration. Once it is on the main branch, it must not change. */
export function migration(key: string, statements: readonly Statement[], options: MigrationOptions = {}): Migration {
  if (!/^\d{14}_[a-z0-9_]+$/.test(key) || key.length > 200)
    throw new Error(`Invalid migration key "${key}", expected something like 20261226193000_add_order_total`);
  if (!statements.length) throw new Error(`Migration ${key} has no statements`);
  return { key, statements, ...options };
}

/** The SQL that a migration runs, for example to show it in a review. */
export const render = ({ statements }: Migration, flavor: Flavor): string[] =>
  statements.flatMap((statement) =>
    typeof statement === "string" ? statement : statement.toSQLStatements?.(flavor) ?? statement.toSQL(flavor)
  );

/**
 * Covers the definition, not the SQL. A new version of ts-query may render the
 * same definition differently, and that must not look like an edited migration.
 */
export async function checksum({ statements }: Migration): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(statements));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
