import React, { useEffect, useRef, useState } from 'react';
import { Archive, Building2, Check, ChevronDown, Plus, X } from 'lucide-react';
import { useNexusStore } from '../../hooks/useNexusStore';
import { formatDate } from '../../lib/validation';

export function CompanySwitcher() {
  const {
    session,
    requestCompanySwitch,
    setWizardOpen,
    setArchivedModalOpen,
  } = useNexusStore();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [activeIdx, setActiveIdx] = useState(0);
  const ref = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onOutside = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onOutside);
    return () => document.removeEventListener('mousedown', onOutside);
  }, []);

  useEffect(() => {
    if (!open) return;
    setActiveIdx(0);
    setQuery('');
    window.setTimeout(() => searchRef.current?.focus(), 10);
  }, [open]);

  if (!session) return null;
  const active = session.active_company;
  const companies = session.authorized_companies.filter(
    (c) =>
      !query.trim() ||
      c.display_name.toLowerCase().includes(query.toLowerCase()) ||
      c.company_short_code.toLowerCase().includes(query.toLowerCase())
  );

  return (
    <div
      ref={ref}
      className="relative"
      onKeyDown={(e) => {
        if (!open) return;
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          setOpen(false);
        } else if (e.key === 'ArrowDown') {
          e.preventDefault();
          setActiveIdx((i) => Math.min(Math.max(0, companies.length - 1), i + 1));
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          setActiveIdx((i) => Math.max(0, i - 1));
        } else if (e.key === 'Enter' && companies[activeIdx]) {
          e.preventDefault();
          setOpen(false);
          requestCompanySwitch(companies[activeIdx]);
        }
      }}
    >
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-label="Select active company"
        className="flex items-center gap-2 h-9 px-2.5 sm:px-3 bg-[#1b2029] hover:bg-[#222834] border border-[#262d38] rounded-md text-left transition-colors whitespace-nowrap shrink-0 max-w-[200px] sm:max-w-[300px]"
      >
        <span className="flex items-center justify-center w-5 h-5 rounded bg-[#2563eb]/20 text-[#93c5fd] text-[10px] font-mono font-semibold shrink-0">
          {active ? active.company_short_code.slice(0, 2) : 'NX'}
        </span>
        <span className="text-xs font-medium text-[#e6edf3] truncate">
          {active ? active.display_name : 'No Active Company'}
        </span>
        {active && (
          <span className="hidden sm:inline text-[11px] font-mono text-[#9aa5b4] shrink-0">
            · {active.role}
          </span>
        )}
        <ChevronDown className="w-3.5 h-3.5 text-[#9aa5b4] shrink-0" />
      </button>

      {open && (
        <div
          className="absolute left-0 mt-2 w-[min(20rem,calc(100vw-1.5rem))] bg-[#151921] border border-[#262d38] rounded-lg shadow-2xl z-50 overflow-hidden"
          role="menu"
          aria-label="Authorized companies"
        >
          <div className="px-3 py-2.5 border-b border-[#262d38]">
            <p className="text-[11px] text-[#9aa5b4]">Authorized Companies</p>
            {session.authorized_companies.length > 2 && (
              <div className="relative mt-2">
                <input
                  ref={searchRef}
                  type="text"
                  value={query}
                  onChange={(e) => {
                    setQuery(e.target.value);
                    setActiveIdx(0);
                  }}
                  placeholder="Filter companies..."
                  className="w-full h-8 pl-2.5 pr-7 bg-[#0e1116] border border-[#262d38] rounded text-xs text-[#e6edf3] placeholder-[#6b7685] focus:outline-none focus:border-[#3b82f6]"
                />
                {query && (
                  <button
                    type="button"
                    aria-label="Clear company filter"
                    onClick={() => setQuery('')}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-[#9aa5b4] hover:text-[#e6edf3]"
                  >
                    <X className="w-3 h-3" />
                  </button>
                )}
              </div>
            )}
          </div>

          <div className="max-h-64 overflow-y-auto divide-y divide-[#262d38]/60">
            {companies.map((company, idx) => {
              const isCurrent = active?.company_id === company.company_id;
              const isActive = idx === activeIdx;
              return (
                <button
                  key={company.company_id}
                  type="button"
                  role="menuitem"
                  onMouseEnter={() => setActiveIdx(idx)}
                  onClick={() => {
                    setOpen(false);
                    requestCompanySwitch(company);
                  }}
                  className={`w-full flex items-center gap-3 px-3 py-2.5 text-left transition-colors ${
                    isCurrent || isActive ? 'bg-[#1b2029]' : 'hover:bg-[#1b2029]/70'
                  }`}
                >
                  <div className="flex items-center justify-center w-8 h-8 rounded bg-[#0e1116] border border-[#262d38] font-mono text-xs font-semibold text-[#e6edf3] shrink-0">
                    {company.company_short_code.slice(0, 2)}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="text-xs font-medium text-[#e6edf3] truncate">{company.display_name}</span>
                      {isCurrent && <Check className="w-3.5 h-3.5 text-[#3b82f6] shrink-0" />}
                    </div>
                    <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-[#9aa5b4] truncate">
                      <span className="font-mono text-[#c9d1d9]">{company.role}</span>
                      <span aria-hidden="true">·</span>
                      <span>{company.business_type}</span>
                      {company.last_accessed_at && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="tabular-nums">{formatDate(company.last_accessed_at)}</span>
                        </>
                      )}
                    </div>
                  </div>
                </button>
              );
            })}
            {companies.length === 0 && (
              <div className="px-3 py-6 text-center text-xs text-[#9aa5b4]">
                No authorized active companies match.
              </div>
            )}
          </div>

          <div className="border-t border-[#262d38] p-1.5 flex flex-col gap-0.5 bg-[#12161d]">
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                setWizardOpen(true);
              }}
              className="flex items-center gap-2 w-full px-2.5 py-2 text-xs text-[#e6edf3] hover:bg-[#1b2029] rounded transition-colors"
            >
              <Plus className="w-3.5 h-3.5 text-[#3b82f6]" />
              <span>Create New Company</span>
            </button>
            {session.archived_companies.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  setOpen(false);
                  setArchivedModalOpen(true);
                }}
                className="flex items-center justify-between w-full px-2.5 py-2 text-xs text-[#9aa5b4] hover:text-[#e6edf3] hover:bg-[#1b2029] rounded transition-colors"
              >
                <span className="flex items-center gap-2">
                  <Archive className="w-3.5 h-3.5" />
                  Archived Companies
                </span>
                <span className="font-mono tabular-nums text-[11px]">{session.archived_companies.length}</span>
              </button>
            )}
            <div className="flex items-center gap-2 px-2.5 py-1.5 text-[11px] text-[#6b7685]">
              <Building2 className="w-3 h-3 shrink-0" />
              <span>Creator automatically becomes Company Admin</span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
