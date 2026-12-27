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

const TOAST_TIME = 7000;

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
        error = "the row has changed since it was loaded.";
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

  /** Deletes a row. Resolves to what went wrong, or `null`. */
  const remove = async (
    table: string,
    columns: StudioColumn[],
    row: StudioRow
  ): Promise<string | null> => {
    setToast(null);
    const { error, done } = await send(table, () =>
      source.deleteRow(buildRowDelete(table, columns, row))
    );
    if (!error && done) notify("Row deleted");
    return error;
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
