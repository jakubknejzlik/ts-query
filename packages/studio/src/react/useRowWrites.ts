import { useCallback, useEffect, useRef, useState } from "react";
import {
  AccessDeniedError,
  buildRowDelete,
  buildRowUpdate,
  ManyRowsChangedError,
  type RowUpdate,
  type Source,
  type StudioColumn,
  type StudioRow,
} from "../core/index.js";

/** Saves new values of a row. Resolves to what went wrong, or `null`. */
export type SaveRow = (
  row: StudioRow,
  set: StudioRow
) => Promise<string | null>;

export interface Toast {
  text: string;
  undo?: () => void;
}

export interface RemoveResult {
  deleted: StudioRow[];
  kept: StudioRow[];
  /** Why the first of the rows that were kept was not deleted. */
  error: string | null;
}

const TOAST_TIME = 7000;
export const CHANGED = "the row has changed since it was loaded.";

/** Says why a change was refused, to follow "Not saved: ". */
export const describeFailure = (reason: unknown) =>
  reason instanceof AccessDeniedError
    ? "you do not have access to change it."
    : (reason instanceof Error && reason.message) ||
      "the data source did not answer.";

/**
 * Writes rows through the source and offers to take the last change back.
 * `onSettled` runs after every answer, with the update when one was written.
 */
export function useRowWrites(
  source: Source,
  onSettled: (table: string, written: RowUpdate | null) => void
) {
  const [toast, setToast] = useState<Toast | null>(null);
  // Problems stay until the user dismisses them, whatever is saved meanwhile.
  const [warnings, setWarnings] = useState<string[]>([]);
  const dismiss = useCallback(() => setToast(null), []);
  const notify = useCallback((text: string) => setToast({ text }), []);
  const warn = useCallback(
    (text: string) => setWarnings((all) => [...all, text]),
    []
  );
  const dismissWarning = useCallback(
    (index: number) =>
      setWarnings((all) => all.filter((_, at) => at !== index)),
    []
  );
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

  /** `done` is false when the change reached rows that it was not meant for. */
  const send = async (
    table: string,
    write: () => Promise<boolean>,
    update: RowUpdate | null = null
  ): Promise<{ error: string | null; done: boolean }> => {
    let error: string | null = null;
    let done = true;
    try {
      if (!(await write()))
        error = CHANGED;
    } catch (reason) {
      done = false;
      if (reason instanceof ManyRowsChangedError)
        warn(`Check table ${table}: ${reason.message}`);
      else error = describeFailure(reason);
    }
    settled.current(table, error === null ? update : null);
    return { error, done };
  };

  const change = (update: RowUpdate) =>
    send(update.table, () => source.updateRow(update), update);

  const save = async (
    table: string,
    columns: StudioColumn[],
    row: StudioRow,
    set: StudioRow
  ): Promise<string | null> => {
    setToast(null);
    const names = Object.keys(set);
    const { error, done } = await change(
      buildRowUpdate(table, columns, row, set)
    );
    if (error) return error;
    if (!done) return null;
    const before = Object.fromEntries(names.map((name) => [name, row[name]]));
    const undo = async () => {
      setToast(null);
      const undone = await change(
        buildRowUpdate(table, columns, { ...row, ...set }, before)
      );
      if (undone.error) warn(`Not undone: ${undone.error}`);
      else if (undone.done) notify("Change undone");
    };
    setToast({
      text: names.length === 1 ? `Saved ${names[0]}` : "Row saved",
      undo: () => void undo(),
    });
    return null;
  };

  /**
   * Deletes rows, each with a statement of its own, so that a row somebody has
   * changed stays and one refused row does not keep the others.
   */
  const remove = async (
    table: string,
    columns: StudioColumn[],
    rows: StudioRow[],
    onProgress: (count: number) => void
  ): Promise<RemoveResult> => {
    setToast(null);
    const deleted: StudioRow[] = [];
    const kept: StudioRow[] = [];
    let error: string | null = null;
    for (const [index, row] of rows.entries()) {
      onProgress(index);
      try {
        if (await source.deleteRow(buildRowDelete(table, columns, row))) {
          deleted.push(row);
          continue;
        }
        error ??= CHANGED;
      } catch (reason) {
        if (reason instanceof ManyRowsChangedError) {
          // The key is not unique after all, so nothing else may be deleted.
          warn(`Check table ${table}: ${reason.message}`);
          deleted.push(row);
          kept.push(...rows.slice(index + 1));
          if (kept.length) error ??= "the primary key is not unique.";
          break;
        }
        error ??= describeFailure(reason);
        if (reason instanceof AccessDeniedError) {
          kept.push(...rows.slice(index));
          break;
        }
      }
      kept.push(row);
    }
    settled.current(table, null);
    if (deleted.length && !error)
      notify(
        deleted.length === 1 ? "Row deleted" : `${deleted.length} rows deleted`
      );
    return { deleted, kept, error };
  };

  /** Adds a row. Resolves to what went wrong, or `null`. */
  const add = async (
    table: string,
    values: StudioRow
  ): Promise<string | null> => {
    setToast(null);
    const { error } = await send(table, async () => {
      await source.insertRow(table, values);
      return true;
    });
    return error;
  };

  return {
    toast,
    dismiss,
    notify,
    warnings,
    warn,
    dismissWarning,
    save,
    remove,
    add,
  };
}
