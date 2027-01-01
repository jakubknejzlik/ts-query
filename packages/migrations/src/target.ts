import type { Q } from "@jakub.knejzlik/ts-query";
import type { Migration } from "./migration.js";

export type Flavor = (typeof Q.flavors)[keyof typeof Q.flavors];

export interface LedgerRow {
  name: string;
  checksum: string;
  /** NULL only on MySQL: the migration started and nobody knows how it ended. */
  applied_at: string | null;
}

export type NewLedgerRow = Pick<LedgerRow, "name" | "checksum">;

/** One column, key or index, as text that can be compared. */
export interface SchemaItem {
  table: string;
  kind: string;
  item: string;
}

/** A database that migrations can run on. Use `d1`, `sqlite`, `postgres`, `mysql`, `duckdb` or `iceberg` to get one. */
export interface Target {
  readonly flavor: Flavor;
  createLedger(): Promise<void>;
  readLedger(): Promise<LedgerRow[]>;
  /**
   * Runs the statements of one migration and records it, or only records several.
   * When it fails, neither the statements nor any of the rows may stay, except for
   * a schema change on MySQL. On Iceberg both may stay, and `readLedger` finds out.
   */
  apply(rows: readonly NewLedgerRow[], statements: readonly string[]): Promise<void>;
  /**
   * Prepares a migration whose SQL depends on the database. The call itself throws on an invalid
   * definition, the returned function runs right before the migration. `render` by default.
   */
  prepare?(migration: Migration): () => Promise<string[]>;
  /** Keeps other runs out while `run` works, where the database can do it. */
  exclusively<T>(run: () => Promise<T>): Promise<T>;
  /** Everything but the ledger, sorted. */
  readSchema(): Promise<SchemaItem[]>;
}

export const now = () => new Date().toISOString();
export const READ_LEDGER = "SELECT name, checksum, applied_at FROM _migrations ORDER BY name";
export const INSERT_LEDGER = "INSERT INTO _migrations (name, checksum, applied_at) VALUES (?, ?, ?)";
