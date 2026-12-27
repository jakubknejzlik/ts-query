export interface PanelFooterProps {
  failure: string | null;
  /** What the form holds, e.g. "2 changes". */
  status?: string;
  /** Asked when the user is about to lose what they typed. */
  question: string;
  leaving: boolean;
  saving: boolean;
  disabled: boolean;
  submit: string;
  onLeave: () => void;
  onStay: () => void;
  onClose: () => void;
}

/** Buttons of a form in the side panel, and the question before it is left. */
export function PanelFooter(props: PanelFooterProps) {
  const { failure, leaving, saving, onClose, onLeave, onStay } = props;
  return (
    <footer>
      {failure && (
        <p className="tsqs-error" role="alert">
          {failure}
        </p>
      )}
      <span className="tsqs-muted" role="status">
        {!leaving
          ? props.status
          : saving
          ? "Still saving. Leave now?"
          : props.question}
      </span>
      {leaving ? (
        <>
          <button
            key="stay"
            type="button"
            className="tsqs-button"
            autoFocus
            onClick={onStay}
          >
            {saving ? "Stay" : "Keep editing"}
          </button>
          <button
            key="discard"
            type="button"
            className="tsqs-button tsqs-error"
            onClick={onLeave}
          >
            {saving ? "Leave" : "Discard"}
          </button>
        </>
      ) : (
        <>
          <button
            key="cancel"
            type="button"
            className="tsqs-button"
            disabled={saving}
            onClick={onClose}
          >
            Cancel
          </button>
          <button
            key="save"
            type="submit"
            className="tsqs-button tsqs-primary"
            disabled={saving || props.disabled}
          >
            {saving ? "Saving…" : props.submit}
          </button>
        </>
      )}
    </footer>
  );
}
