import { type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ModalOverlay } from './ModalOverlay';

export function ActionModal({ title, busy = false, onClose, children }: {
  title: string;
  busy?: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  return createPortal(
    <ModalOverlay label={title} onClose={onClose} dismissible={!busy} maxHeight="max-h-[90dvh]">
      <div className="overflow-y-auto overscroll-contain p-5 sm:p-6 space-y-4 text-sm text-gray-300" aria-busy={busy}>
        <h2 className="text-lg font-semibold text-gray-100">{title}</h2>
        {children}
        <button type="button" onClick={onClose} disabled={busy}
          className="min-h-11 w-full rounded-lg border border-gray-700 text-gray-200 hover:bg-gray-800 disabled:opacity-50">Cancel</button>
      </div>
    </ModalOverlay>, document.body,
  );
}
