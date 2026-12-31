import { useEffect, useRef, useState } from "react";

export interface ConfirmDialogProps {
  title: string;
  text: string;
  /** The button that does it, and what it says meanwhile. */
  action: string;
  running: string;
  /** Goes before what went wrong, e.g. "Not dropped". */
  failed: string;
  /** A name the user has to type first. */
  typeToConfirm?: string;
  /** Another way to do it, which the user can turn on. */
  option?: {
    label: string;
    checked: boolean;
    onChange: (checked: boolean) => void;
  };
  code?: string;
  /** Why it cannot be done at all. */
  problem?: string | null;
  /** Resolves to what went wrong, or to `null`, after which the dialog closes. */
  onConfirm?: () => Promise<string | null>;
  onClose: () => void;
}

/** Asks before something is done that cannot be undone. */
export function ConfirmDialog(props: ConfirmDialogProps) {
  const { typeToConfirm, option, onConfirm, onClose } = props;
  const dialog = useRef<HTMLDialogElement>(null);
  const [typed, setTyped] = useState("");
  const [running, setRunning] = useState(false);
  const [failure, setFailure] = useState<{
    code?: string;
    text: string;
  } | null>(null);
  // The browser keeps the focus inside. Studio gives it back afterwards.
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  const ready =
    onConfirm &&
    !running &&
    (typeToConfirm === undefined || typed === typeToConfirm);
  // What went wrong with one statement says nothing about another.
  const problem =
    failure && failure.code === props.code ? failure.text : props.problem;

  return (
    <dialog
      ref={dialog}
      className="tsqs-dialog"
      role="alertdialog"
      aria-label={props.title}
      onCancel={(event) => {
        event.preventDefault();
        if (!running) onClose();
      }}
    >
      <form
        onSubmit={async (event) => {
          event.preventDefault();
          event.stopPropagation();
          if (!ready) return;
          setRunning(true);
          const failed = await onConfirm();
          // Without an error the dialog is gone by now.
          if (failed === null) return;
          setRunning(false);
          setFailure({
            code: props.code,
            text: `${props.failed}: ${failed}`,
          });
        }}
      >
        <h2>{props.title}</h2>
        <p>{props.text}</p>
        {option && (
          <label className="tsqs-check">
            <input
              type="checkbox"
              checked={option.checked}
              disabled={running}
              onChange={(event) => option.onChange(event.target.checked)}
            />
            <span>{option.label}</span>
          </label>
        )}
        {typeToConfirm !== undefined && (
          <label className="tsqs-field">
            <span>
              Type <strong>{typeToConfirm}</strong> to confirm
            </span>
            <input
              className="tsqs-input"
              value={typed}
              autoComplete="off"
              autoFocus
              onChange={(event) => setTyped(event.target.value)}
            />
          </label>
        )}
        {props.code && <pre className="tsqs-code">{props.code}</pre>}
        {problem && (
          <p className="tsqs-error" role="alert">
            {problem}
          </p>
        )}
        <div className="tsqs-form-actions">
          <button
            type="button"
            className="tsqs-button"
            disabled={running}
            onClick={onClose}
          >
            Cancel
          </button>
          <button
            type="submit"
            className="tsqs-button tsqs-danger"
            disabled={!ready}
          >
            {running ? props.running : props.action}
          </button>
        </div>
      </form>
    </dialog>
  );
}
