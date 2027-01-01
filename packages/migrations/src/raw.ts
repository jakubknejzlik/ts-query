import { OperationType, Q, schemaNodeKinds } from "@jakub.knejzlik/ts-query";
import type { Statement } from "./migration.js";

const { SELECT, INSERT, UPDATE, DELETE, CREATE_TABLE_AS, CREATE_VIEW_AS } = OperationType;
export const allowedNodes = [...schemaNodeKinds, SELECT, INSERT, UPDATE, DELETE, CREATE_TABLE_AS, CREATE_VIEW_AS];

/** Throws unless the statement is built only from what ts-query can describe, without strings and `Q.raw`. */
export function assertNoRaw(statement: Statement): void {
  if (typeof statement === "string") throw new Error("it is a string");
  // The safe mode of ts-query, so both places have one definition of raw SQL.
  Q.deserialize(JSON.stringify(statement), { allowRaw: false, allowedNodes });
}
