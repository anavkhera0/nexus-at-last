import React from 'react';
import { AlertCircle, CheckCircle2, Info, X } from 'lucide-react';
import { useNexusStore } from '../../hooks/useNexusStore';

export function ToastStack() {
  const { toasts, dismissToast } = useNexusStore();
  if (toasts.length === 0) return null;

  return (
    <div
      className="fixed bottom-4 right-4 left-4 sm:left-auto z-[80] flex flex-col gap-2 sm:max-w-sm pointer-events-none safe-bottom"
      aria-live="polite"
    >
      {toasts.map((t) => {
        const toneClass =
          t.tone === 'error'
            ? 'border-red-500/40 text-red-200'
            : t.tone === 'success'
            ? 'border-emerald-500/40 text-emerald-200'
            : 'border-[#3b82f6]/40 text-[#e6edf3]';
        const Icon = t.tone === 'error' ? AlertCircle : t.tone === 'success' ? CheckCircle2 : Info;
        const iconColor =
          t.tone === 'error'
            ? 'text-red-400'
            : t.tone === 'success'
            ? 'text-emerald-400'
            : 'text-[#60a5fa]';
        return (
          <div
            key={t.id}
            role={t.tone === 'error' ? 'alert' : 'status'}
            className={`pointer-events-auto flex items-start justify-between gap-2.5 px-3.5 py-2.5 bg-[#1b2029] border rounded-md shadow-xl text-xs ${toneClass}`}
          >
            <Icon className={`w-4 h-4 shrink-0 mt-0.5 ${iconColor}`} aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <span className="leading-relaxed block">{t.text}</span>
              {t.action && (
                <button
                  type="button"
                  onClick={() => {
                    t.action?.onClick();
                    dismissToast(t.id);
                  }}
                  className="mt-1.5 text-[11px] font-medium text-[#93c5fd] hover:underline"
                >
                  {t.action.label}
                </button>
              )}
            </div>
            <button
              type="button"
              onClick={() => dismissToast(t.id)}
              aria-label="Dismiss notification"
              className="text-[#9aa5b4] hover:text-[#e6edf3] shrink-0 p-0.5 rounded"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
