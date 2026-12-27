import { useEffect, useId, useRef, type ReactNode } from 'react';
import { useMeetLabels } from './MeetUi.js';

/** Asks before something that can't be undone. The native dialog keeps focus and Escape inside. */
export function ConfirmDialog({
  title,
  body,
  confirmLabel,
  onConfirm,
  onCancel,
}: {
  readonly title: string;
  readonly body: string;
  readonly confirmLabel: string;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}): ReactNode {
  const labels = useMeetLabels();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const id = useId();

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  return (
    <dialog
      ref={dialogRef}
      role="alertdialog"
      className="meet-dialog"
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-body`}
      data-confirm-dialog="true"
      onCancel={(ev) => {
        ev.preventDefault();
        onCancel();
      }}
    >
      <h2 id={`${id}-title`} className="meet-dialog__title">
        {title}
      </h2>
      <p id={`${id}-body`} className="meet-dialog__body">
        {body}
      </p>
      <div className="meet-dialog__actions">
        <button
          type="button"
          className="meet-btn meet-btn--subtle"
          data-action="cancel"
          onClick={onCancel}
        >
          {labels.cancel}
        </button>
        <button
          type="button"
          className="meet-btn meet-btn--danger"
          data-action="confirm"
          onClick={onConfirm}
        >
          {confirmLabel}
        </button>
      </div>
    </dialog>
  );
}
