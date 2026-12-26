import sqlite3InitModule from "@sqlite.org/sqlite-wasm";
import { seed } from "./seed.js";

/** Opens an in-memory SQLite database, compiled to WebAssembly, with samples. */
export async function openDemoDatabase() {
  const sqlite3 = await sqlite3InitModule();
  const db = new sqlite3.oo1.DB(":memory:");
  seed(db);
  return db;
}
