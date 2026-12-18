import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { cx } from '../lib/cx.ts';
import { Button, IconButton } from './Button.tsx';
import { Field, TextInput } from './Field.tsx';
import { IconClose } from './icons.ts';

export interface DialogProps {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  /** Buttons, right-aligned. */
  footer?: ReactNode;
  /** Wrap body and footer in a form with this submit handler (Enter submits). */
  onSubmit?: () => void;
  wide?: boolean;
}

/**
 * Modal built on the native <dialog>: it traps focus, closes on Escape and
 * returns focus to the control that opened it.
 */
export function Dialog({ open, onClose, title, children, footer, onSubmit, wide }: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  const body = (
    <>
      <div className="max-h-[70dvh] overflow-y-auto px-5 py-4">{children}</div>
      {footer ? <div className="flex flex-wrap justify-end gap-2 border-t border-line px-5 py-3">{footer}</div> : null}
    </>
  );

  return (
    <dialog
      ref={ref}
      onClose={onClose}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onMouseDown={(event) => {
        // A press on the backdrop (the dialog element itself) closes it.
        if (event.target === ref.current) onClose();
      }}
      aria-labelledby={titleId}
      className={cx(
        'm-auto w-[calc(100vw-2rem)] rounded-xl border border-line bg-surface p-0 text-ink shadow-pop backdrop:bg-black/55',
        'open:animate-[pop-in_140ms_ease-out]',
        wide ? 'max-w-2xl' : 'max-w-md',
      )}
    >
      {open ? (
        <>
          <div className="flex items-center justify-between gap-3 border-b border-line px-5 py-3">
            <h2 id={titleId} className="text-base">
              {title}
            </h2>
            <IconButton label="Close" size="sm" onClick={onClose}>
              <IconClose />
            </IconButton>
          </div>
          {onSubmit ? (
            <form
              onSubmit={(event: FormEvent) => {
                event.preventDefault();
                onSubmit();
              }}
            >
              {body}
            </form>
          ) : (
            body
          )}
        </>
      ) : null}
    </dialog>
  );
}

export interface ConfirmProps {
  open: boolean;
  onClose: () => void;
  onConfirm: () => void | Promise<void>;
  title: string;
  children: ReactNode;
  confirmLabel: string;
  danger?: boolean;
  /** Ask the operator to type this text first. For actions that take a station off air for good. */
  typeToConfirm?: string;
}

export function ConfirmDialog({ open, onClose, onConfirm, title, children, confirmLabel, danger, typeToConfirm }: ConfirmProps) {
  const [busy, setBusy] = useState(false);
  const [typed, setTyped] = useState('');
  useEffect(() => {
    if (open) {
      setTyped('');
      setBusy(false);
    }
  }, [open]);
  const ready = !typeToConfirm || typed.trim() === typeToConfirm;

  const run = async () => {
    if (!ready || busy) return;
    setBusy(true);
    try {
      await onConfirm();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={title}
      onSubmit={run}
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" variant={danger ? 'danger' : 'primary'} loading={busy} disabled={!ready}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      <div className="space-y-3 text-sm text-ink-2">{children}</div>
      {typeToConfirm ? (
        <Field label={`Type "${typeToConfirm}" to confirm`} className="mt-4">
          <TextInput value={typed} onChange={setTyped} autoComplete="off" spellCheck={false} mono />
        </Field>
      ) : null}
    </Dialog>
  );
}
