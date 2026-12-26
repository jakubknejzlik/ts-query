import { useCallback, useEffect, useRef, useState } from "react";
import {
  AccessDeniedError,
  buildRowUpdate,
  type DataAdapter,
  type RowUpdate,
  type ViewerColumn,
  type ViewerRow,
} from "../core/index.js";

/** Saves new values of a row. Resolves to what went wrong, or `null`. */
export type SaveRow = (
  row: ViewerRow,
  set: ViewerRow
) => Promise<string | null>;

export interface Toast {
  text: string;
  undo?: () => void;
}

const TOAST_TIME = 7000;

/**
 * Writes rows through the adapter and offers to take the last change back.
 * `onSettled` runs after every answer, with the values that were written.
 */
export function useRowWrites(
  adapter: DataAdapter,
  onSettled: (update: RowUpdate, written: boolean) => void
) {
  const [toast, setToast] = useState<Toast | null>(null);
  const dismiss = useCallback(() => setToast(null), []);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(dismiss, TOAST_TIME);
    return () => clearTimeout(timer);
  }, [toast, dismiss]);

  // An answer may arrive after the user has moved on to another table.
  const settled = useRef(onSettled);
  useEffect(() => {
    settled.current = onSettled;
  });

  const send = async (update: RowUpdate): Promise<string | null> => {
    let error: string | null;
    try {
      error = (await adapter.updateRow!(update))
        ? null
        : "the row has changed since it was loaded.";
    } catch (reason) {
      error =
        reason instanceof AccessDeniedError
          ? "you do not have access to change it."
          : (reason instanceof Error && reason.message) ||
            "the data source did not answer.";
    }
    settled.current(update, error === null);
    return error;
  };

  const save = async (
    table: string,
    columns: ViewerColumn[],
    row: ViewerRow,
    set: ViewerRow
  ): Promise<string | null> => {
    setToast(null);
    const names = Object.keys(set);
    const error = await send(buildRowUpdate(table, columns, row, set));
    if (error) return `Not saved: ${error}`;
    const before = Object.fromEntries(names.map((name) => [name, row[name]]));
    const undo = async () => {
      setToast(null);
      const failed = await send(
        buildRowUpdate(table, columns, { ...row, ...set }, before)
      );
      setToast({ text: failed ? `Not undone: ${failed}` : "Change undone" });
    };
    setToast({
      text: names.length === 1 ? `Saved ${names[0]}` : "Row saved",
      undo: () => void undo(),
    });
    return null;
  };

  return { toast, dismiss, save };
}
