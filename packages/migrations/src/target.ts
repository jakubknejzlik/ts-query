import type { Q } from "@jakub.knejzlik/ts-query";

export type Flavor = (typeof Q.flavors)[keyof typeof Q.flavors];

export interface LedgerRow {
  name: string;
  checksum: string;
  /** NULL only on MySQL: the migration started and nobody knows how it ended. */
  applied_at: string | null;
}

/** One column, key or index, as text that can be compared. */
export interface SchemaItem {
  table: string;
  kind: string;
  item: string;
}

/** A database that migrations can run on. Use `d1`, `sqlite`, `postgres` or `mysql` to get one. */
export interface Target {
  readonly flavor: Flavor;
  createLedger(): Promise<void>;
  readLedger(): Promise<LedgerRow[]>;
  /**
   * Runs the statements and records the migration. When it fails, neither the
   * statements nor the ledger row may stay, except for a schema change on MySQL.
   */
  apply(row: Pick<LedgerRow, "name" | "checksum">, statements: readonly string[]): Promise<void>;
  /** Keeps other runs out while `run` works, where the database can do it. */
  exclusively<T>(run: () => Promise<T>): Promise<T>;
  /** Everything but the ledger, sorted. */
  readSchema(): Promise<SchemaItem[]>;
}

export const now = () => new Date().toISOString();
export const READ_LEDGER = "SELECT name, checksum, applied_at FROM _migrations ORDER BY name";
export const INSERT_LEDGER = "INSERT INTO _migrations (name, checksum, applied_at) VALUES (?, ?, ?)";
