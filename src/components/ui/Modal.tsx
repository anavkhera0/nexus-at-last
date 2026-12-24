import React, { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';

interface ModalProps {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  maxWidth?: string;
  printFriendly?: boolean;
  children: React.ReactNode;
}

export function Modal({
  open,
  onClose,
  title,
  subtitle,
  maxWidth = 'max-w-2xl',
  printFriendly = false,
  children,
}: ModalProps) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  useEffect(() => {
    if (!open || !printFriendly) return;
    document.body.classList.add('printing-modal');
    return () => {
      document.body.classList.remove('printing-modal');
    };
  }, [open, printFriendly]);

  if (!open) return null;

  const modalContent = (
    <div
      className={`${printFriendly ? 'print-modal-root ' : ''}fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4`}
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className={`${printFriendly ? 'print-modal-dialog ' : ''}w-full ${maxWidth} max-h-[90vh] flex flex-col bg-[#151921] border border-[#262d38] rounded-lg shadow-2xl`}
      >
        <div className="print-modal-header flex items-start justify-between gap-4 px-5 py-4 border-b border-[#262d38] shrink-0">
          <div className="min-w-0">
            <h2 className="text-base font-semibold text-[#e6edf3] truncate">{title}</h2>
            {subtitle && <p className="mt-0.5 text-xs text-[#9aa5b4]">{subtitle}</p>}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={`Close ${title}`}
            className="no-print p-1.5 text-[#9aa5b4] hover:text-[#e6edf3] hover:bg-[#1b2029] rounded transition-colors shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="print-modal-body scroll-pane flex-1 overflow-y-auto px-5 py-4">{children}</div>
      </div>
    </div>
  );

  if (printFriendly && typeof document !== 'undefined') {
    return createPortal(modalContent, document.body);
  }
  return modalContent;
}
