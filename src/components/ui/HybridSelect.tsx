import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { ChevronDown, Plus, Search, X } from 'lucide-react';
import { useNexusStore } from '../../hooks/useNexusStore';
import { companyScopedStorageKey } from '../../lib/smartErp';

export interface HybridSelectOption {
  value: string;
  label: string;
  code?: string;
  meta?: string;
  disabled?: boolean;
}

interface HybridSelectProps {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  options: HybridSelectOption[];
  placeholder?: string;
  searchPlaceholder?: string;
  recentKey?: string;
  clearable?: boolean;
  disabled?: boolean;
  onCreateNew?: () => void;
  createLabel?: string;
  emptyText?: string;
  hintText?: string | null;
  className?: string;
}

export function HybridSelect({
  id,
  value,
  onChange,
  options,
  placeholder = 'Select option...',
  searchPlaceholder = 'Type name or code to filter...',
  recentKey,
  clearable = true,
  disabled = false,
  onCreateNew,
  createLabel = '+ Create New',
  emptyText = 'No matching items',
  hintText = null,
  className = '',
}: HybridSelectProps) {
  const { session } = useNexusStore();
  const activeCompanyId = session?.active_company?.company_id ?? null;
  const listboxId = useId();
  const [open, setOpen] = useState(false);
  const [dropUp, setDropUp] = useState(false);
  const [query, setQuery] = useState('');
  const [highlightIdx, setHighlightIdx] = useState(0);
  const containerRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const selected = useMemo(() => options.find((o) => o.value === value) ?? null, [options, value]);

  const storageKey = useMemo(
    () => (recentKey ? companyScopedStorageKey(activeCompanyId, `recent_${recentKey}`) : null),
    [activeCompanyId, recentKey]
  );

  const recentIds = useMemo<string[]>(() => {
    if (!storageKey || typeof localStorage === 'undefined') return [];
    try {
      const raw = localStorage.getItem(storageKey);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      return [];
    }
  }, [storageKey, open]);

  const recordRecent = (val: string) => {
    if (!storageKey || !val || typeof localStorage === 'undefined') return;
    try {
      const next = [val, ...recentIds.filter((r) => r !== val)].slice(0, 4);
      localStorage.setItem(storageKey, JSON.stringify(next));
    } catch {
      // ignore
    }
  };

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = !q
      ? options
      : options.filter((o) => {
          const hay = `${o.label} ${o.code ?? ''} ${o.meta ?? ''}`.toLowerCase();
          return hay.includes(q);
        });
    if (q || recentIds.length === 0) return list;
    const recentSet = new Set(recentIds);
    const recents = recentIds
      .map((rid) => list.find((o) => o.value === rid))
      .filter((x): x is HybridSelectOption => Boolean(x));
    const rest = list.filter((o) => !recentSet.has(o.value));
    return [...recents, ...rest];
  }, [options, query, recentIds]);

  useEffect(() => {
    if (!open) return;
    setHighlightIdx(0);
    if (containerRef.current) {
      const rect = containerRef.current.getBoundingClientRect();
      const spaceBelow = window.innerHeight - rect.bottom;
      setDropUp(spaceBelow < 270 && rect.top > spaceBelow);
    }
    window.setTimeout(() => searchInputRef.current?.focus(), 10);
  }, [open]);

  useEffect(() => {
    const onOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', onOutside);
    return () => document.removeEventListener('mousedown', onOutside);
  }, []);

  const choose = (opt: HybridSelectOption) => {
    if (opt.disabled) return;
    onChange(opt.value);
    recordRecent(opt.value);
    setOpen(false);
    setQuery('');
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (!open) {
      if (e.key === 'Enter' || e.key === 'ArrowDown' || e.key === ' ') {
        e.preventDefault();
        if (!disabled) setOpen(true);
      }
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setHighlightIdx((i) => Math.min(Math.max(0, filtered.length - 1), i + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setHighlightIdx((i) => Math.max(0, i - 1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const target = filtered[highlightIdx];
      if (target) choose(target);
    }
  };

  const activeOptionId = open && filtered[highlightIdx] ? `${listboxId}-opt-${highlightIdx}` : undefined;

  return (
    <div ref={containerRef} className={`relative ${className}`} onKeyDown={handleKeyDown}>
      <div className="flex items-center relative">
        <button
          id={id}
          type="button"
          disabled={disabled}
          onClick={() => !disabled && setOpen((o) => !o)}
          aria-expanded={open}
          aria-haspopup="listbox"
          aria-controls={open ? listboxId : undefined}
          className={`w-full h-9 pl-3 ${
            clearable && selected && !disabled ? 'pr-12' : 'pr-8'
          } bg-[#0e1116] border border-[#262d38] rounded text-xs text-left flex items-center justify-between gap-2 focus:outline-none focus:border-[#3b82f6] disabled:opacity-50 transition-colors`}
        >
          <span className="min-w-0 flex-1 truncate flex items-center gap-2">
            {selected ? (
              <>
                {selected.code && <span className="font-mono text-[#93c5fd] shrink-0">{selected.code}</span>}
                <span className="text-[#e6edf3] truncate">{selected.label}</span>
                {selected.meta && <span className="text-[11px] text-[#9aa5b4] truncate hidden sm:inline">· {selected.meta}</span>}
              </>
            ) : (
              <span className="text-[#6b7685] truncate">{placeholder}</span>
            )}
          </span>
        </button>
        <div className="absolute right-2 flex items-center gap-0.5 pointer-events-none">
          {clearable && selected && !disabled && (
            <button
              type="button"
              aria-label="Clear selection"
              onClick={(e) => {
                e.stopPropagation();
                onChange('');
                setQuery('');
              }}
              className="pointer-events-auto p-1 text-[#9aa5b4] hover:text-[#e6edf3] rounded focus:outline-none focus:ring-1 focus:ring-[#3b82f6]"
            >
              <X className="w-3 h-3" />
            </button>
          )}
          <ChevronDown className="w-3.5 h-3.5 text-[#9aa5b4]" />
        </div>
      </div>
      {hintText && <p className="mt-1 text-[10px] text-[#9aa5b4]">{hintText}</p>}

      {open && (
        <div
          className={`absolute left-0 right-0 ${
            dropUp ? 'bottom-full mb-1' : 'mt-1'
          } bg-[#151921] border border-[#262d38] rounded-md shadow-2xl z-50 overflow-hidden`}
        >
          <div className="p-2 border-b border-[#262d38] flex items-center gap-2 bg-[#12161d]">
            <Search className="w-3.5 h-3.5 text-[#6b7685] shrink-0" />
            <input
              ref={searchInputRef}
              type="text"
              role="combobox"
              aria-expanded={open}
              aria-controls={listboxId}
              aria-activedescendant={activeOptionId}
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setHighlightIdx(0);
              }}
              placeholder={searchPlaceholder}
              className="w-full bg-transparent text-xs text-[#e6edf3] placeholder-[#6b7685] focus:outline-none"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery('')}
                className="text-[#9aa5b4] hover:text-[#e6edf3]"
                aria-label="Clear filter"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>

          <div id={listboxId} role="listbox" className="max-h-56 overflow-y-auto divide-y divide-[#262d38]/50">
            {filtered.length === 0 ? (
              <div className="px-3 py-4 text-center text-xs text-[#9aa5b4]">{emptyText}</div>
            ) : (
              filtered.map((opt, idx) => {
                const isRecent = !query.trim() && recentIds.includes(opt.value);
                const isSelected = opt.value === value;
                const isHi = idx === highlightIdx;
                return (
                  <button
                    key={opt.value}
                    id={`${listboxId}-opt-${idx}`}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    disabled={opt.disabled}
                    onMouseEnter={() => setHighlightIdx(idx)}
                    onClick={() => choose(opt)}
                    className={`w-full px-3 py-2 text-left text-xs flex items-center justify-between gap-2 transition-colors disabled:opacity-40 ${
                      isHi ? 'bg-[#1b2029]' : ''
                    } ${isSelected ? 'text-[#93c5fd] font-medium' : 'text-[#e6edf3]'}`}
                  >
                    <span className="min-w-0 truncate flex items-center gap-2">
                      {opt.code && <span className="font-mono text-[11px] text-[#9aa5b4] shrink-0">{opt.code}</span>}
                      <span className="truncate">{opt.label}</span>
                    </span>
                    <span className="flex items-center gap-2 shrink-0 text-[11px] text-[#9aa5b4]">
                      {isRecent && <span className="font-mono text-[10px] text-[#93c5fd]">RECENT</span>}
                      {opt.meta && <span className="truncate max-w-[140px]">{opt.meta}</span>}
                    </span>
                  </button>
                );
              })
            )}
          </div>

          {onCreateNew && (
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                onCreateNew();
              }}
              className="w-full px-3 py-2 border-t border-[#262d38] bg-[#12161d] hover:bg-[#1b2029] text-xs font-medium text-[#93c5fd] flex items-center gap-1.5"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>{createLabel}</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}
