import React from 'react';
import { Modal } from '../ui/Modal';

const SHORTCUTS = [
  { group: 'Navigation', items: [
    { keys: 'Ctrl / Cmd + K', desc: 'Open quick-jump command palette & global search' },
    { keys: '↑ / ↓', desc: 'Switch between the 5 sidebar sections' },
    { keys: '← / →', desc: 'Cycle sub-tabs inside the active section' },
    { keys: '?', desc: 'Show this keyboard shortcut guide' },
    { keys: 'Esc', desc: 'Close the active dropdown, palette, or modal' },
  ] },
  { group: 'Floor Data Entry', items: [
    { keys: '↑ / ↓ (in qty)', desc: 'Step quantity by ±1 piece' },
    { keys: 'Shift + ↑ / ↓', desc: 'Step quantity by ±12 pieces (1 dozen)' },
    { keys: '=12*20 + Enter', desc: 'Evaluate inline math inside numeric inputs' },
    { keys: 'Ctrl / Cmd + Enter', desc: 'Submit the active form or modal' },
  ] },
  { group: 'Dropdowns & Selectors', items: [
    { keys: 'Enter / Space / ↓', desc: 'Open searchable picker menu' },
    { keys: '↑ / ↓ + Enter', desc: 'Highlight and select option' },
  ] },
];

export function ShortcutHelpModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Keyboard Shortcuts"
      subtitle="Navigate and enter production data faster without leaving the keyboard."
      maxWidth="max-w-lg"
    >
      <div className="space-y-4">
        {SHORTCUTS.map((section) => (
          <div key={section.group}>
            <h3 className="text-[11px] font-medium uppercase tracking-wider text-[#9aa5b4] mb-2">
              {section.group}
            </h3>
            <div className="divide-y divide-[#262d38] border border-[#262d38] rounded-md overflow-hidden">
              {section.items.map((row) => (
                <div key={row.keys} className="px-3 py-2 flex items-center justify-between gap-4 text-xs bg-[#0e1116]">
                  <span className="text-[#c9d1d9]">{row.desc}</span>
                  <kbd className="font-mono text-[11px] text-[#93c5fd] whitespace-nowrap shrink-0 px-1.5 py-0.5 border border-[#262d38] rounded bg-[#151921]">
                    {row.keys}
                  </kbd>
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    </Modal>
  );
}
