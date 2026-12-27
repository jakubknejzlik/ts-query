import { useCallback, useEffect, useState } from "react";

export interface AsyncState<T> {
  data: T | undefined;
  error: unknown;
  loading: boolean;
  reload: () => void;
  /** Changes the loaded data until the next answer arrives. */
  patch: (change: (data: T) => T) => void;
}

/**
 * Runs `load` whenever `key` changes and aborts the previous run. Data of the
 * previous key stays available while the next answer is on its way.
 */
export function useAsync<T>(
  key: string | null,
  load: (signal: AbortSignal) => Promise<T>
): AsyncState<T> {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{
    run: string;
    data?: T;
    error?: unknown;
  }>();
  const run = key === null ? null : `${attempt}:${key}`;

  useEffect(() => {
    if (run === null) return;
    const controller = new AbortController();
    const { signal } = controller;
    // The adapter may throw before it returns a promise.
    Promise.resolve()
      .then(() => load(signal))
      .then(
        (data) => {
          if (!signal.aborted) setResult({ run, data });
        },
        (error: unknown) => {
          if (!signal.aborted)
            setResult({
              run,
              error: error ?? new Error("The data source did not answer."),
            });
        }
      );
    return () => controller.abort();
    // `key` stands for everything `load` depends on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [run]);

  const loading = run !== null && result?.run !== run;
  return {
    data: result?.data,
    error: loading ? undefined : result?.error,
    loading,
    reload: useCallback(() => setAttempt((value) => value + 1), []),
    patch: useCallback(
      (change) =>
        setResult((current) =>
          current?.data === undefined
            ? current
            : { ...current, data: change(current.data) }
        ),
      []
    ),
  };
}
