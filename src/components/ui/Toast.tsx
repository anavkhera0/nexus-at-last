import React from 'react';
import { X } from 'lucide-react';
import { useNexusStore } from '../../hooks/useNexusStore';

export function ToastStack() {
  const { toasts, dismissToast } = useNexusStore();
  if (toasts.length === 0) return null;

  return (
    <div className="fixed bottom-4 right-4 z-[60] flex flex-col gap-2 max-w-sm" aria-live="polite">
      {toasts.map((t) => {
        const toneClass =
          t.tone === 'error'
            ? 'border-red-500/40 text-red-200'
            : t.tone === 'success'
            ? 'border-emerald-500/40 text-emerald-200'
            : 'border-[#3b82f6]/40 text-[#e6edf3]';
        return (
          <div
            key={t.id}
            className={`flex items-start justify-between gap-3 px-4 py-3 bg-[#1b2029] border rounded-md shadow-xl text-xs ${toneClass}`}
          >
            <span className="leading-relaxed">{t.text}</span>
            <button
              type="button"
              onClick={() => dismissToast(t.id)}
              aria-label="Dismiss notification"
              className="text-[#9aa5b4] hover:text-[#e6edf3] shrink-0"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
