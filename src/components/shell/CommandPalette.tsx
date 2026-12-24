import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  Clock,
  Keyboard,
  Layers,
  LayoutDashboard,
  Moon,
  Plus,
  RefreshCw,
  Search,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Sun,
  Wallet,
  Wrench,
  X,
} from 'lucide-react';
import { apiRequest } from '../../lib/api';
import { NAV_GROUPS } from '../../lib/navigation';
import {
  companyScopedStorageKey,
  filterAndRankCommands,
  type CommandPaletteItem,
} from '../../lib/smartErp';
import type { AppNavView } from '../../types';

interface SearchResults {
  products: Array<{ product_id: string; sku: string; product_code?: string; name: string }>;
  workers: Array<{ worker_id: string; code: string; name: string; primary_category: string }>;
  lots: Array<{ lot_id: string; lot_number: string; status: string }>;
}

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  companyId: string | null | undefined;
  companyName: string | null | undefined;
  effectiveTheme: 'dark' | 'light';
  onNavigate: (target: {
    view: AppNavView;
    lotId?: string;
    lotNumber?: string;
    workerId?: string;
    workerName?: string;
    subTab?: string;
    search?: string;
  }) => void;
  onToggleTheme: () => void;
  onOpenShortcuts: () => void;
  onOpenWizard: () => void;
  onRefreshData: () => void;
}

const SCREEN_ICONS: Record<string, React.ComponentType<{ className?: string }>> = {
  dashboard: LayoutDashboard,
  lots: Layers,
  production: Layers,
  alteration: ShieldCheck,
  'packer-balance': ShieldCheck,
  'worker-pay': Wallet,
  payroll: Wallet,
  masters: SlidersHorizontal,
  reports: SlidersHorizontal,
  settings: Settings,
};

function readRecents(companyId: string | null | undefined): CommandPaletteItem[] {
  if (typeof localStorage === 'undefined') return [];
  try {
    const raw = localStorage.getItem(companyScopedStorageKey(companyId, 'cmd_recents'));
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.slice(0, 4) : [];
  } catch {
    return [];
  }
}

function saveRecent(companyId: string | null | undefined, item: CommandPaletteItem): void {
  if (typeof localStorage === 'undefined' || !item.view) return;
  try {
    const existing = readRecents(companyId).filter((r) => r.id !== item.id);
    const next: CommandPaletteItem[] = [{ ...item, group: 'Recent' as const }, ...existing].slice(0, 4);
    localStorage.setItem(companyScopedStorageKey(companyId, 'cmd_recents'), JSON.stringify(next));
  } catch {
    // ignore quota errors
  }
}

export function CommandPalette({
  open,
  onClose,
  companyId,
  companyName,
  effectiveTheme,
  onNavigate,
  onToggleTheme,
  onOpenShortcuts,
  onOpenWizard,
  onRefreshData,
}: CommandPaletteProps) {
  const [query, setQuery] = useState('');
  const [activeIdx, setActiveIdx] = useState(0);
  const [remote, setRemote] = useState<SearchResults | null>(null);
  const [searching, setSearching] = useState(false);
  const [recents, setRecents] = useState<CommandPaletteItem[]>([]);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setActiveIdx(0);
    setRemote(null);
    setRecents(readRecents(companyId));
    window.setTimeout(() => inputRef.current?.focus(), 10);
  }, [open, companyId]);

  useEffect(() => {
    if (!open) return;
    const q = query.trim();
    if (q.length < 2) {
      setRemote(null);
      setSearching(false);
      return;
    }
    let cancelled = false;
    setSearching(true);
    const timer = window.setTimeout(() => {
      apiRequest<SearchResults>(`/search?q=${encodeURIComponent(q)}`, { skipCache: true })
        .then((res) => {
          if (!cancelled) setRemote(res);
        })
        .catch(() => {
          if (!cancelled) setRemote(null);
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 150);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, query]);

  const allItems = useMemo<CommandPaletteItem[]>(() => {
    const actions: CommandPaletteItem[] = [
      {
        id: 'act-new-lot',
        group: 'Quick Actions',
        title: 'Create New Lot',
        subtitle: 'Open Lots & start a fresh production batch',
        keywords: 'add batch create lot',
        actionId: 'new-lot',
        view: 'lots',
      },
      {
        id: 'act-log-prod',
        group: 'Quick Actions',
        title: 'Log Production / Packing',
        subtitle: 'Record Cutting, Stitching, Pressing, or 3-Way Packing',
        keywords: 'stage output entry pack stitch cut',
        actionId: 'log-production',
        view: 'production',
      },
      {
        id: 'act-new-alt',
        group: 'Quick Actions',
        title: 'Open Alteration Queue',
        subtitle: 'Assign or return pending rework pieces',
        keywords: 'defect rework repair stitcher',
        actionId: 'new-alteration',
        view: 'alteration',
      },
      {
        id: 'act-refresh',
        group: 'Quick Actions',
        title: 'Refresh Workspace Data',
        subtitle: 'Force-reload latest figures from database',
        keywords: 'sync reload cache',
        actionId: 'refresh-data',
      },
      {
        id: 'act-theme',
        group: 'Quick Actions',
        title: `Switch to ${effectiveTheme === 'dark' ? 'Light' : 'Dark'} Theme`,
        subtitle: 'Toggle workspace contrast mode',
        keywords: 'color mode appearance',
        actionId: 'toggle-theme',
      },
      {
        id: 'act-wizard',
        group: 'Quick Actions',
        title: 'Create New Company',
        subtitle: 'Provision a separate factory workspace',
        keywords: 'factory branch organization',
        actionId: 'open-wizard',
      },
      {
        id: 'act-shortcuts',
        group: 'Quick Actions',
        title: 'Keyboard Shortcuts',
        subtitle: 'View navigation, calculator & submit keys',
        keywords: 'keys help hotkeys ?',
        actionId: 'open-shortcuts',
      },
    ];

    const screens: CommandPaletteItem[] = NAV_GROUPS.flatMap((g) =>
      g.tabs.map((tab) => ({
        id: `view-${tab.id}`,
        group: 'Screens' as const,
        title: tab.label,
        subtitle: g.label,
        keywords: `${g.label} ${tab.id}`,
        view: tab.id,
      }))
    );

    const entityItems: CommandPaletteItem[] = [];
    if (remote) {
      for (const l of remote.lots) {
        entityItems.push({
          id: `lot-${l.lot_id}`,
          group: 'Lots',
          code: l.lot_number,
          title: l.lot_number,
          subtitle: `Status: ${l.status}`,
          lotId: l.lot_id,
          lotNumber: l.lot_number,
          search: l.lot_number,
          view: 'lots',
        });
      }
      for (const w of remote.workers) {
        entityItems.push({
          id: `worker-${w.worker_id}`,
          group: 'Workers',
          code: w.code,
          title: w.name,
          subtitle: `${w.primary_category} · Open Worker Pay`,
          workerId: w.worker_id,
          workerName: w.name,
          search: w.name,
          view: 'worker-pay',
        });
      }
      for (const p of remote.products) {
        entityItems.push({
          id: `product-${p.product_id}`,
          group: 'Products',
          code: p.sku,
          title: p.name,
          subtitle: p.product_code ? `Code: ${p.product_code}` : 'Open in Masters',
          subTab: 'products',
          search: p.sku || p.name,
          view: 'masters',
        });
      }
    }

    const base = query.trim() ? [...entityItems, ...actions, ...screens] : [...recents, ...actions, ...screens];
    return filterAndRankCommands(base, query, 28);
  }, [effectiveTheme, query, recents, remote]);

  useEffect(() => {
    setActiveIdx(0);
  }, [query, remote]);

  useEffect(() => {
    if (!open) return;
    const el = listRef.current?.querySelector<HTMLElement>(`[data-cmd-idx="${activeIdx}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [activeIdx, open]);

  if (!open) return null;

  const execute = (item: CommandPaletteItem) => {
    if (item.actionId === 'toggle-theme') {
      onToggleTheme();
      onClose();
      return;
    }
    if (item.actionId === 'open-shortcuts') {
      onClose();
      onOpenShortcuts();
      return;
    }
    if (item.actionId === 'open-wizard') {
      onClose();
      onOpenWizard();
      return;
    }
    if (item.actionId === 'refresh-data') {
      onRefreshData();
      onClose();
      return;
    }
    if (item.view) {
      saveRecent(companyId, item);
      onNavigate({
        view: item.view,
        lotId: item.lotId,
        lotNumber: item.lotNumber,
        workerId: item.workerId,
        workerName: item.workerName,
        subTab: item.subTab,
        search: item.search,
      });
    }
    onClose();
  };

  const renderIcon = (item: CommandPaletteItem) => {
    if (item.group === 'Recent') return <Clock className="w-3.5 h-3.5 text-[#9aa5b4] shrink-0" />;
    if (item.actionId === 'toggle-theme') {
      return effectiveTheme === 'dark' ? (
        <Sun className="w-3.5 h-3.5 text-[#93c5fd] shrink-0" />
      ) : (
        <Moon className="w-3.5 h-3.5 text-[#93c5fd] shrink-0" />
      );
    }
    if (item.actionId === 'open-shortcuts') return <Keyboard className="w-3.5 h-3.5 text-[#93c5fd] shrink-0" />;
    if (item.actionId === 'refresh-data') return <RefreshCw className="w-3.5 h-3.5 text-[#93c5fd] shrink-0" />;
    if (item.actionId === 'new-lot' || item.actionId === 'open-wizard') {
      return <Plus className="w-3.5 h-3.5 text-[#93c5fd] shrink-0" />;
    }
    if (item.actionId === 'new-alteration') return <Wrench className="w-3.5 h-3.5 text-[#93c5fd] shrink-0" />;
    const Icon = (item.view && SCREEN_ICONS[item.view]) || ArrowRight;
    return <Icon className="w-3.5 h-3.5 text-[#9aa5b4] shrink-0" />;
  };

  const groups: CommandPaletteItem['group'][] = ['Recent', 'Lots', 'Workers', 'Products', 'Quick Actions', 'Screens'];
  let runningIdx = 0;

  return (
    <div
      className="no-print fixed inset-0 z-[70] flex items-start justify-center pt-[10vh] px-3 bg-black/65"
      role="dialog"
      aria-modal="true"
      aria-label="Command palette"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-xl bg-[#151921] border border-[#262d38] rounded-lg shadow-2xl overflow-hidden flex flex-col max-h-[76vh]">
        <div className="px-3.5 py-2.5 border-b border-[#262d38] flex items-center gap-2.5 bg-[#12161d]">
          <Search className="w-4 h-4 text-[#9aa5b4] shrink-0" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                onClose();
              } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                setActiveIdx((i) => Math.min(Math.max(0, allItems.length - 1), i + 1));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setActiveIdx((i) => Math.max(0, i - 1));
              } else if (e.key === 'Enter') {
                e.preventDefault();
                const target = allItems[activeIdx];
                if (target) execute(target);
              }
            }}
            placeholder={`Jump to lots, workers, products, screens in ${companyName ?? 'company'}...`}
            aria-label="Search commands and records"
            className="flex-1 bg-transparent text-sm text-[#e6edf3] placeholder-[#6b7685] focus:outline-none"
          />
          {searching && <span className="text-[11px] font-mono text-[#9aa5b4]">Searching…</span>}
          <button
            type="button"
            onClick={onClose}
            aria-label="Close command palette"
            className="h-7 w-7 flex items-center justify-center rounded text-[#9aa5b4] hover:text-[#e6edf3] hover:bg-[#1b2029]"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>

        <div ref={listRef} className="scroll-pane flex-1 overflow-y-auto py-1.5" role="listbox">
          {allItems.length === 0 ? (
            <div className="px-4 py-8 text-center text-xs text-[#9aa5b4]">
              No matching commands or records for “{query}”.
            </div>
          ) : (
            groups.map((group) => {
              const rows = allItems.filter((it) => it.group === group);
              if (rows.length === 0) return null;
              return (
                <div key={group} className="px-2 pb-1">
                  <div className="px-2.5 pt-2 pb-1 text-[10px] font-medium uppercase tracking-wider text-[#6b7685]">
                    {group}
                  </div>
                  {rows.map((item) => {
                    const idx = runningIdx++;
                    const active = idx === activeIdx;
                    return (
                      <button
                        key={`${group}-${item.id}`}
                        type="button"
                        role="option"
                        aria-selected={active}
                        data-cmd-idx={idx}
                        onMouseEnter={() => setActiveIdx(idx)}
                        onClick={() => execute(item)}
                        className={`w-full px-2.5 py-2 rounded-md text-left flex items-center justify-between gap-3 transition-colors ${
                          active ? 'bg-[#1f2633] text-[#e6edf3]' : 'text-[#c9d1d9] hover:bg-[#1b2029]'
                        }`}
                      >
                        <span className="min-w-0 flex items-center gap-2.5">
                          {renderIcon(item)}
                          <span className="min-w-0">
                            <span className="flex items-center gap-2 text-xs font-medium truncate">
                              {item.code && <span className="font-mono text-[#93c5fd] shrink-0">{item.code}</span>}
                              <span className="truncate">{item.title}</span>
                            </span>
                            {item.subtitle && (
                              <span className="block text-[11px] text-[#9aa5b4] truncate">{item.subtitle}</span>
                            )}
                          </span>
                        </span>
                        {active && <ArrowRight className="w-3.5 h-3.5 text-[#93c5fd] shrink-0" />}
                      </button>
                    );
                  })}
                </div>
              );
            })
          )}
        </div>

        <div className="px-3.5 py-2 border-t border-[#262d38] bg-[#12161d] flex items-center justify-between text-[11px] text-[#9aa5b4]">
          <div className="flex items-center gap-3 font-mono text-[10px]">
            <span>↑↓ Move</span>
            <span>↵ Open</span>
            <span>Esc Close</span>
          </div>
          <span className="text-[10px] font-mono text-[#6b7685] truncate max-w-[180px]">
            {companyName ?? 'No company'}
          </span>
        </div>
      </div>
    </div>
  );
}
