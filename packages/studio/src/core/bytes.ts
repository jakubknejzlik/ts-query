import type { StudioColumn } from "./types.js";

/** The value of a binary column, which prints as `0x…`. */
export class Bytes {
  constructor(readonly hex: string) {}
  toString() {
    return `0x${this.hex}`;
  }
  toJSON() {
    return this.toString();
  }
}

export const isBinary = (column: StudioColumn) =>
  /^(bytea|(var)?binary|(tiny|medium|long)?blob)\b(?!.*\[\])/i.test(
    column.type.trim()
  );

/** The numbers in what a driver returns for bytes, also after it became JSON. */
function numbersOf(value: object): unknown[] | null {
  if (value instanceof ArrayBuffer) return [...new Uint8Array(value)];
  if (value instanceof Uint8Array || Array.isArray(value)) return [...value];
  // A Buffer of Node.
  if ("type" in value && value.type === "Buffer" && "data" in value)
    return Array.isArray(value.data) ? value.data : null;
  // A Uint8Array becomes {"0": 1, "1": 2}. An ArrayBuffer becomes {}, which has
  // lost its content and must not pass for no bytes.
  const entries = Object.entries(value);
  return entries.length && entries.every(([key], index) => key === String(index))
    ? entries.map(([, item]) => item)
    : null;
}

/** Reads bytes, or returns `null` when the value is something else. */
export function toBytes(value: unknown): Bytes | null {
  if (value instanceof Bytes) return value;
  if (typeof value !== "object" || value === null) return null;
  const numbers = numbersOf(value);
  if (
    !numbers?.every(
      (item) => Number.isInteger(item) && Number(item) >= 0 && Number(item) < 256
    )
  )
    return null;
  return new Bytes(
    numbers.map((item) => Number(item).toString(16).padStart(2, "0")).join("")
  );
}
