'use client';

import { useCallback, useState } from 'react';

export type ToastKind = 'info' | 'ok' | 'err';

export interface ToastItem {
  id: number;
  message: string;
  kind: ToastKind;
}

let toastSeq = 1;

export function useToast() {
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  const pushToast = useCallback((message: string, kind: ToastKind = 'info') => {
    const id = toastSeq++;
    setToasts((prev) => [...prev, { id, message, kind }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 3500);
  }, []);

  const dismissToast = useCallback((id: number) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  return { toasts, pushToast, dismissToast };
}

export function ToastContainer({
  toasts,
  onDismiss,
}: {
  toasts: ToastItem[];
  onDismiss: (id: number) => void;
}) {
  if (toasts.length === 0) return null;

  return (
    <div className="pointer-events-none fixed bottom-5 right-5 z-50 flex flex-col gap-2">
      {toasts.map((t) => (
        <button
          key={t.id}
          type="button"
          onClick={() => onDismiss(t.id)}
          className={[
            'pointer-events-auto max-w-sm rounded-lg border px-4 py-2.5 text-left text-[0.875rem] shadow-[var(--shadow-modal)] transition-colors',
            t.kind === 'ok'
              ? 'border-ok/55 bg-elevated-2 text-ok-soft'
              : t.kind === 'err'
                ? 'border-danger/55 bg-elevated-2 text-danger-strong'
                : 'border-line bg-elevated-2 text-fg',
          ].join(' ')}
        >
          {t.message}
        </button>
      ))}
    </div>
  );
}
