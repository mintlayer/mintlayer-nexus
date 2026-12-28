import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ModalOverlay } from './ModalOverlay';
import { TotpField } from './TotpField';

type Result = { ok: true } | { ok: false; error: string; code_consumed?: boolean; outcome_unknown?: boolean };

interface Props {
  title: string;
  children: ReactNode;
  destructive?: boolean;
  reviewKey?: string;
  submitBlocked?: boolean;
  onClose: () => void;
  onSubmit: (fields: FormData, code: string) => Promise<Result>;
}

/** Mount only for the chosen action. Closing discards all fields, including the code. */
export function AuthenticatedActionDialog({ title, children, destructive, onClose, onSubmit, reviewKey, submitBlocked = false }: Props) {
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [uncertain, setUncertain] = useState(false);
  const codeRef = useRef<HTMLInputElement>(null);
  const submitting = useRef(false);

  // Programmatic field updates do not trigger the fieldset change handler.
  const [reviewed, setReviewed] = useState(reviewKey);
  if (reviewKey !== reviewed) {
    setReviewed(reviewKey);
    setCode('');
    setError('');
  }

  useEffect(() => {
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = previous; };
  }, []);

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current || submitBlocked || uncertain || code.length !== 6) return;
    const fields = new FormData(event.currentTarget);
    submitting.current = true;
    setBusy(true);
    setError('');
    try {
      const result = await onSubmit(fields, code);
      if (result.ok) {
        onClose();
        return;
      }
      setError(result.error);
      if (result.outcome_unknown) setUncertain(true);
      if (result.code_consumed || result.outcome_unknown) {
        setCode('');
        if (!result.outcome_unknown) window.setTimeout(() => codeRef.current?.focus(), 0);
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  // Render outside scroll containers and stacking contexts in individual cards.
  return createPortal(
    <ModalOverlay label={title} onClose={onClose} dismissible={!busy} maxHeight="max-h-[90dvh]">
      <form onSubmit={submit} aria-busy={busy} className="overflow-y-auto overscroll-contain p-5 sm:p-6 space-y-5">
        <h2 className="text-lg font-semibold text-gray-100">{title}</h2>
        <fieldset disabled={busy || uncertain} className="min-w-0 space-y-4" onChange={event => {
          if (event.nativeEvent.target !== codeRef.current) { setCode(''); setError(''); }
        }}>
          {children}
          <TotpField value={code} onChange={setCode} inputRef={codeRef} disabled={busy || uncertain} />
        </fieldset>
        {error && <p className="text-sm text-red-300 break-words" role="alert">{error}</p>}
        <div className="flex flex-wrap justify-end gap-3">
          <button type="button" onClick={onClose} disabled={busy}
            className="min-h-11 rounded-lg border border-gray-700 px-4 text-sm text-gray-200 hover:bg-gray-800 disabled:opacity-50">
            {uncertain ? 'Close' : 'Cancel'}
          </button>
          {!uncertain && <button type="submit" disabled={busy || submitBlocked || code.length !== 6}
            className={`min-h-11 rounded-lg px-4 text-sm font-semibold text-white disabled:opacity-50 ${destructive ? 'bg-red-700 hover:bg-red-600' : 'bg-mint-700 hover:bg-mint-600'}`}>
            {busy ? 'Submitting…' : title}
          </button>}
        </div>
      </form>
    </ModalOverlay>, document.body,
  );
}
