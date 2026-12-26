import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeftRight,
  Bell,
  CheckCheck,
  Keyboard,
  Layers,
  LayoutDashboard,
  LogOut,
  Menu,
  Moon,
  RefreshCw,
  Search,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Sun,
  Wallet,
  X,
} from 'lucide-react';
import { useNexusStore } from '../../hooks/useNexusStore';
import { useTheme } from '../../hooks/useTheme';
import { apiRequest, getCachedApi } from '../../lib/api';
import {
  NAV_GROUPS,
  findNavGroupByView,
  getNextGroupView,
  getNextSubTabView,
  resolveGroupView,
  shouldIgnoreGlobalArrowNav,
  type LastTabByGroup,
  type NavGroupId,
} from '../../lib/navigation';
import {
  alertSignature,
  companyScopedStorageKey,
  inferAlertTarget,
  normalizeAlertLevel,
  rankSmartAlerts,
  type SmartAlertItem,
} from '../../lib/smartErp';
import { ArchivedCompaniesModal } from '../company/ArchivedCompaniesModal';
import { CompanySwitcher } from '../company/CompanySwitcher';
import { CreateCompanyWizard } from '../company/CreateCompanyWizard';
import { Modal } from '../ui/Modal';
import { ToastStack } from '../ui/Toast';
import { CommandPalette } from './CommandPalette';
import { ShortcutHelpModal } from './ShortcutHelpModal';

const GROUP_ICONS: Record<NavGroupId, React.ComponentType<{ className?: string }>> = {
  dashboard: LayoutDashboard,
  operations: Layers,
  quality: ShieldCheck,
  pay: Wallet,
  admin: SlidersHorizontal,
};

interface SearchResults {
  products: Array<{ product_id: string; sku: string; product_code?: string; name: string }>;
  workers: Array<{ worker_id: string; code: string; name: string; primary_category: string }>;
  lots: Array<{ lot_id: string; lot_number: string; status: string }>;
}

function readDismissedAlerts(companyId: string | null | undefined): string[] {
  if (typeof localStorage === 'undefined') return [];
  try {
    const raw = localStorage.getItem(companyScopedStorageKey(companyId, 'dismissed_alerts'));
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

export function AppShell({ children }: { children: React.ReactNode }) {
  const {
    session,
    activeView,
    setActiveView,
    navigateTo,
    companyEpoch,
    pendingSwitch,
    confirmPendingSwitch,
    cancelPendingSwitch,
    reconnectSession,
    forceRefreshWorkspace,
    setWizardOpen,
    signOutUser,
    isOfflineMode,
  } = useNexusStore();
  const { effectiveTheme, toggleTheme } = useTheme();
  const activeCompanyId = session?.active_company?.company_id ?? null;

  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<SearchResults | null>(null);
  const [searchIdx, setSearchIdx] = useState(-1);
  const [notifOpen, setNotifOpen] = useState(false);
  const [notifFilter, setNotifFilter] = useState<'all' | 'critical' | 'warn'>('all');
  const [notifUpdatedAt, setNotifUpdatedAt] = useState<string>('');
  const [dismissedSigs, setDismissedSigs] = useState<string[]>(() => readDismissedAlerts(activeCompanyId));
  const [profileOpen, setProfileOpen] = useState(false);
  const [notifications, setNotifications] = useState<SmartAlertItem[]>(
    () => getCachedApi<{ notifications: SmartAlertItem[] }>('/dashboard')?.notifications ?? []
  );
  const [lastTabByGroup, setLastTabByGroup] = useState<LastTabByGroup>({});
  const searchRef = useRef<HTMLDivElement>(null);
  const notifRef = useRef<HTMLDivElement>(null);
  const profileRef = useRef<HTMLDivElement>(null);

  const activeGroupInfo = findNavGroupByView(activeView);
  const activeGroup = activeGroupInfo.group;

  // Reset remembered sub-tabs, dismissed alert list & cached notifications when switching company
  useEffect(() => {
    setLastTabByGroup({});
    setDismissedSigs(readDismissedAlerts(activeCompanyId));
    const cached = getCachedApi<{ notifications: SmartAlertItem[] }>('/dashboard')?.notifications ?? [];
    setNotifications(cached);
    setNotifFilter('all');
  }, [activeCompanyId]);

  // Remember the most recently visited sub-tab for each section
  useEffect(() => {
    setLastTabByGroup((prev) =>
      prev[activeGroup.id] === activeView ? prev : { ...prev, [activeGroup.id]: activeView }
    );
  }, [activeGroup.id, activeView]);

  // Global keyboard shortcuts: Ctrl/Cmd+K palette, ? cheat sheet, Esc layer ordering, Arrow section/tab nav
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setNotifOpen(false);
        setProfileOpen(false);
        setSearchResults(null);
        setPaletteOpen((open) => !open);
        return;
      }

      if (e.key === 'Escape') {
        if (paletteOpen) {
          e.preventDefault();
          setPaletteOpen(false);
          return;
        }
        if (shortcutsOpen) {
          e.preventDefault();
          setShortcutsOpen(false);
          return;
        }
        if (searchResults) {
          setSearchResults(null);
          return;
        }
        if (notifOpen) {
          setNotifOpen(false);
          return;
        }
        if (profileOpen) {
          setProfileOpen(false);
          return;
        }
        if (mobileNavOpen) {
          setMobileNavOpen(false);
          return;
        }
      }

      const target = e.target instanceof HTMLElement ? e.target : null;
      const inEditable = Boolean(
        target &&
          (target.isContentEditable ||
            ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) ||
            target.closest('input, textarea, select, [contenteditable="true"]'))
      );

      if (e.key === '?' && !inEditable && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const modalOpen = Boolean(document.querySelector('[aria-modal="true"]'));
        if (!modalOpen) {
          e.preventDefault();
          setShortcutsOpen(true);
          return;
        }
      }

      const modalOpen = Boolean(document.querySelector('[aria-modal="true"]'));
      const overlayOpen = Boolean(
        modalOpen || pendingSwitch || paletteOpen || shortcutsOpen || notifOpen || profileOpen || searchResults || mobileNavOpen
      );
      if (
        shouldIgnoreGlobalArrowNav(
          {
            key: e.key,
            defaultPrevented: e.defaultPrevented,
            ctrlKey: e.ctrlKey,
            metaKey: e.metaKey,
            altKey: e.altKey,
            shiftKey: e.shiftKey,
            target,
          },
          overlayOpen
        )
      ) {
        return;
      }

      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        const nextView = getNextGroupView(activeView, lastTabByGroup, e.key === 'ArrowDown' ? 1 : -1);
        e.preventDefault();
        setActiveView(nextView);
      } else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        const nextView = getNextSubTabView(activeView, e.key === 'ArrowRight' ? 1 : -1);
        if (nextView) {
          e.preventDefault();
          setActiveView(nextView);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    activeView,
    lastTabByGroup,
    setActiveView,
    pendingSwitch,
    paletteOpen,
    shortcutsOpen,
    notifOpen,
    profileOpen,
    searchResults,
    mobileNavOpen,
  ]);

  useEffect(() => {
    const onOutside = (e: MouseEvent) => {
      if (searchRef.current && !searchRef.current.contains(e.target as Node)) setSearchResults(null);
      if (notifRef.current && !notifRef.current.contains(e.target as Node)) setNotifOpen(false);
      if (profileRef.current && !profileRef.current.contains(e.target as Node)) setProfileOpen(false);
    };
    document.addEventListener('mousedown', onOutside);
    return () => document.removeEventListener('mousedown', onOutside);
  }, []);

  const refreshAlerts = (fresh = false) => {
    if (!activeCompanyId) return;
    apiRequest<{ notifications: SmartAlertItem[] }>('/dashboard', { fresh })
      .then((d) => {
        setNotifications(d.notifications ?? []);
        setNotifUpdatedAt(new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' }));
      })
      .catch(() => {
        // Keep last cached list if network hiccups
      });
  };

  useEffect(() => {
    refreshAlerts(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeCompanyId, companyEpoch]);

  useEffect(() => {
    const q = searchQuery.trim();
    if (q.length < 2) {
      setSearchResults(null);
      setSearchIdx(-1);
      return;
    }
    const timer = window.setTimeout(() => {
      apiRequest<SearchResults>(`/search?q=${encodeURIComponent(q)}`)
        .then((res) => {
          setSearchResults(res);
          setSearchIdx(-1);
        })
        .catch(() => setSearchResults(null));
    }, 170);
    return () => window.clearTimeout(timer);
  }, [searchQuery, companyEpoch]);

  const rankedAlerts = useMemo(() => rankSmartAlerts(notifications), [notifications]);
  const activeAlerts = useMemo(
    () => rankedAlerts.filter((a) => !dismissedSigs.includes(alertSignature(a))),
    [rankedAlerts, dismissedSigs]
  );
  const filteredAlerts = useMemo(() => {
    if (notifFilter === 'all') return activeAlerts;
    return activeAlerts.filter((a) => normalizeAlertLevel(a.level) === notifFilter);
  }, [activeAlerts, notifFilter]);
  const criticalCount = useMemo(
    () => activeAlerts.filter((a) => normalizeAlertLevel(a.level) === 'critical').length,
    [activeAlerts]
  );

  const dismissAlert = (alert: SmartAlertItem) => {
    const sig = alertSignature(alert);
    const next = Array.from(new Set([...dismissedSigs, sig])).slice(-40);
    setDismissedSigs(next);
    try {
      localStorage.setItem(companyScopedStorageKey(activeCompanyId, 'dismissed_alerts'), JSON.stringify(next));
    } catch {
      // ignore
    }
  };

  const dismissAllAlerts = () => {
    const next = Array.from(new Set([...dismissedSigs, ...activeAlerts.map(alertSignature)])).slice(-40);
    setDismissedSigs(next);
    try {
      localStorage.setItem(companyScopedStorageKey(activeCompanyId, 'dismissed_alerts'), JSON.stringify(next));
    } catch {
      // ignore
    }
  };

  const flatSearchEntries = useMemo(() => {
    if (!searchResults) return [];
    const list: Array<{
      key: string;
      group: 'Lots' | 'Workers' | 'Products';
      primary: string;
      secondary: string;
      onSelect: () => void;
    }> = [];
    for (const l of searchResults.lots) {
      list.push({
        key: `l-${l.lot_id}`,
        group: 'Lots',
        primary: l.lot_number,
        secondary: l.status,
        onSelect: () => navigateTo({ view: 'lots', lotId: l.lot_id, lotNumber: l.lot_number, search: l.lot_number }),
      });
    }
    for (const w of searchResults.workers) {
      list.push({
        key: `w-${w.worker_id}`,
        group: 'Workers',
        primary: w.name,
        secondary: w.code,
        onSelect: () => navigateTo({ view: 'worker-pay', workerId: w.worker_id, workerName: w.name, search: w.name }),
      });
    }
    for (const p of searchResults.products) {
      list.push({
        key: `p-${p.product_id}`,
        group: 'Products',
        primary: p.name,
        secondary: p.sku,
        onSelect: () => navigateTo({ view: 'masters', subTab: 'products', search: p.sku || p.name }),
      });
    }
    return list;
  }, [searchResults, navigateTo]);

  if (!session) return null;

  const sidebarContent = (
    <>
      <div className="h-14 px-4 flex items-center justify-between gap-2.5 border-b border-[#262d38] shrink-0">
        <div className="flex items-center gap-2.5">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true" className="shrink-0">
            <rect x="2" y="2" width="9" height="9" rx="1.5" fill="#3b82f6" />
            <rect x="13" y="2" width="9" height="9" rx="1.5" fill="#4b5563" />
            <rect x="2" y="13" width="9" height="9" rx="1.5" fill="#4b5563" />
            <rect x="13" y="13" width="9" height="9" rx="1.5" fill="#60a5fa" />
          </svg>
          <span className="text-sm font-semibold tracking-tight text-[#e6edf3] whitespace-nowrap">Nexus WLO</span>
          {isOfflineMode && (
            <span className="px-1.5 py-0.5 text-[10px] font-mono font-medium rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
              OFFLINE
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={() => setMobileNavOpen(false)}
          aria-label="Close navigation menu"
          className="md:hidden h-9 w-9 flex items-center justify-center rounded text-[#9aa5b4] hover:text-[#e6edf3]"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <nav className="scroll-pane flex-1 overflow-y-auto px-2.5 py-3 space-y-1" aria-label="Primary navigation">
        {NAV_GROUPS.map((group) => {
          const Icon = GROUP_ICONS[group.id];
          const active = activeGroup.id === group.id;
          return (
            <button
              key={group.id}
              type="button"
              aria-current={active ? 'page' : undefined}
              onClick={() => {
                setActiveView(resolveGroupView(group.id, lastTabByGroup));
                setMobileNavOpen(false);
              }}
              className={`w-full flex items-center gap-2.5 h-10 px-3 rounded-md text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                active
                  ? 'bg-[#1f2633] text-[#e6edf3]'
                  : 'text-[#9aa5b4] hover:text-[#e6edf3] hover:bg-[#181d26]'
              }`}
            >
              <Icon className={`w-4 h-4 shrink-0 ${active ? 'text-[#3b82f6]' : 'text-[#6b7685]'}`} />
              <span className="truncate">{group.label}</span>
            </button>
          );
        })}
      </nav>

      <div className="p-3 border-t border-[#262d38] text-[11px] text-[#6b7685] space-y-2">
        <button
          type="button"
          onClick={() => setShortcutsOpen(true)}
          className="hidden md:flex w-full items-center justify-between text-[10px] font-mono text-[#9aa5b4] hover:text-[#e6edf3] py-0.5 transition-colors"
        >
          <span>↑↓←→ Nav</span>
          <span>? Keys</span>
        </button>
        <div>
          <div className="truncate text-[#9aa5b4] font-medium">{session.active_company?.display_name ?? 'No company'}</div>
          <div className="mt-0.5 font-mono truncate">
            {session.active_company?.company_short_code ?? '—'} · {session.active_company?.role ?? '—'}
          </div>
        </div>
      </div>
    </>
  );

  return (
    <div className="h-screen flex bg-[#0e1116] text-[#e6edf3] overflow-hidden print:h-auto print:overflow-visible print:block">
      {/* Desktop Sidebar Navigation */}
      <aside className="no-print hidden md:flex w-56 shrink-0 bg-[#12161d] border-r border-[#262d38] flex-col">
        {sidebarContent}
      </aside>

      {/* Mobile Drawer Navigation */}
      {mobileNavOpen && (
        <div className="no-print fixed inset-0 z-50 md:hidden flex">
          <div className="fixed inset-0 bg-black/60" onClick={() => setMobileNavOpen(false)} />
          <aside className="relative w-64 max-w-[80vw] bg-[#12161d] border-r border-[#262d38] flex flex-col h-full z-10">
            {sidebarContent}
          </aside>
        </div>
      )}

      {/* Main Column */}
      <div className="flex-1 min-w-0 flex flex-col print:block">
        {/* Single-Row Top Header */}
        <header className="no-print h-14 px-3 sm:px-4 bg-[#12161d] border-b border-[#262d38] flex items-center justify-between gap-2 sm:gap-4 shrink-0">
          <div className="flex items-center gap-2 sm:gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              aria-label="Open navigation menu"
              className="md:hidden h-10 w-10 flex items-center justify-center rounded-md text-[#9aa5b4] hover:text-[#e6edf3] hover:bg-[#1b2029] shrink-0"
            >
              <Menu className="w-4 h-4" />
            </button>
            <CompanySwitcher />

            {/* Desktop Global Search + Ctrl+K hint */}
            <div ref={searchRef} className="relative hidden md:block w-64 lg:w-80">
              <Search className="w-3.5 h-3.5 text-[#6b7685] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (!searchResults || flatSearchEntries.length === 0) return;
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    setSearchIdx((i) => Math.min(flatSearchEntries.length - 1, i + 1));
                  } else if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    setSearchIdx((i) => Math.max(0, i - 1));
                  } else if (e.key === 'Enter' && searchIdx >= 0) {
                    e.preventDefault();
                    flatSearchEntries[searchIdx].onSelect();
                    setSearchResults(null);
                    setSearchQuery('');
                  }
                }}
                placeholder="Search lots, workers, products..."
                aria-label="Global company search"
                className="w-full h-9 pl-8 pr-14 bg-[#0e1116] border border-[#262d38] rounded-md text-xs text-[#e6edf3] placeholder-[#6b7685] focus:outline-none focus:border-[#3b82f6]"
              />
              <button
                type="button"
                onClick={() => setPaletteOpen(true)}
                aria-label="Open command palette"
                title="Open command palette (Ctrl+K)"
                className="absolute right-1.5 top-1/2 -translate-y-1/2 px-1.5 py-0.5 text-[10px] font-mono text-[#9aa5b4] hover:text-[#e6edf3] border border-[#262d38] rounded bg-[#151921]"
              >
                ⌘K
              </button>
              {searchResults && (
                <div className="absolute left-0 right-0 mt-1.5 bg-[#151921] border border-[#262d38] rounded-md shadow-2xl z-50 max-h-80 overflow-y-auto text-xs divide-y divide-[#262d38]">
                  {(['Lots', 'Workers', 'Products'] as const).map((grp) => {
                    const rows = flatSearchEntries.filter((e) => e.group === grp);
                    if (rows.length === 0) return null;
                    return (
                      <div key={grp} className="p-2">
                        <p className="px-2 pb-1 text-[11px] text-[#6b7685]">{grp}</p>
                        {rows.map((entry) => {
                          const globalIdx = flatSearchEntries.findIndex((f) => f.key === entry.key);
                          const active = globalIdx === searchIdx;
                          return (
                            <button
                              key={entry.key}
                              type="button"
                              onMouseEnter={() => setSearchIdx(globalIdx)}
                              onClick={() => {
                                entry.onSelect();
                                setSearchResults(null);
                                setSearchQuery('');
                              }}
                              className={`w-full flex justify-between gap-3 px-2 py-1.5 rounded text-left ${
                                active ? 'bg-[#1f2633] text-[#e6edf3]' : 'hover:bg-[#1b2029]'
                              }`}
                            >
                              <span className={grp === 'Lots' ? 'font-mono truncate' : 'truncate'}>{entry.primary}</span>
                              <span className="text-[#9aa5b4] font-mono shrink-0">{entry.secondary}</span>
                            </button>
                          );
                        })}
                      </div>
                    );
                  })}
                  {flatSearchEntries.length === 0 && (
                    <div className="p-4 text-center text-[#9aa5b4]">
                      No matching records in {session.active_company?.display_name}.
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>

          <div className="flex items-center gap-0.5 sm:gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => setPaletteOpen(true)}
              aria-label="Open quick search palette"
              className="md:hidden h-10 w-10 flex items-center justify-center rounded-md text-[#9aa5b4] hover:text-[#e6edf3] hover:bg-[#1b2029]"
            >
              <Search className="w-4 h-4" />
            </button>

            <button
              type="button"
              onClick={() => setShortcutsOpen(true)}
              aria-label="Keyboard shortcuts"
              title="Keyboard shortcuts (?)"
              className="hidden lg:flex h-9 w-9 items-center justify-center rounded-md text-[#9aa5b4] hover:text-[#e6edf3] hover:bg-[#1b2029] transition-colors"
            >
              <Keyboard className="w-3.5 h-3.5" />
            </button>

            <button
              type="button"
              onClick={toggleTheme}
              aria-label={`Switch to ${effectiveTheme === 'dark' ? 'light' : 'dark'} theme`}
              title={`Theme: ${effectiveTheme === 'dark' ? 'Dark' : 'Light'}`}
              className="h-9 px-2 sm:px-2.5 flex items-center gap-1.5 rounded-md text-xs text-[#9aa5b4] hover:text-[#e6edf3] hover:bg-[#1b2029] transition-colors whitespace-nowrap shrink-0"
            >
              {effectiveTheme === 'dark' ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
              <span className="hidden xl:inline">{effectiveTheme === 'dark' ? 'Light' : 'Dark'}</span>
            </button>

            <div ref={notifRef} className="relative">
              <button
                type="button"
                onClick={() => setNotifOpen((o) => !o)}
                aria-label={`Smart Alerts (${activeAlerts.length})`}
                className="relative h-9 w-9 flex items-center justify-center rounded-md text-[#9aa5b4] hover:text-[#e6edf3] hover:bg-[#1b2029] transition-colors"
              >
                <Bell className="w-4 h-4" />
                {activeAlerts.length > 0 && (
                  <span
                    className={`absolute top-1 right-1 min-w-[14px] h-[14px] px-0.5 rounded-sm text-[9px] font-mono font-semibold flex items-center justify-center ${
                      criticalCount > 0 ? 'bg-red-500/20 text-red-300' : 'bg-amber-500/20 text-amber-300'
                    }`}
                  >
                    {activeAlerts.length}
                  </span>
                )}
              </button>
              {notifOpen && (
                <div className="fixed sm:absolute right-3 sm:right-0 left-3 sm:left-auto top-14 sm:top-auto sm:mt-2 sm:w-96 bg-[#151921] border border-[#262d38] rounded-lg shadow-2xl z-50 overflow-hidden">
                  <div className="px-3.5 py-2.5 border-b border-[#262d38] flex items-center justify-between gap-2">
                    <div>
                      <p className="text-xs font-medium text-[#e6edf3]">Smart Alerts Center</p>
                      {notifUpdatedAt && (
                        <p className="text-[10px] font-mono text-[#6b7685] tabular-nums">Synced {notifUpdatedAt}</p>
                      )}
                    </div>
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => refreshAlerts(true)}
                        aria-label="Refresh alerts"
                        title="Refresh alerts"
                        className="h-7 w-7 flex items-center justify-center rounded text-[#9aa5b4] hover:text-[#e6edf3] hover:bg-[#1b2029]"
                      >
                        <RefreshCw className="w-3.5 h-3.5" />
                      </button>
                      {activeAlerts.length > 0 && (
                        <button
                          type="button"
                          onClick={dismissAllAlerts}
                          aria-label="Dismiss all alerts"
                          title="Mark all seen"
                          className="h-7 w-7 flex items-center justify-center rounded text-[#9aa5b4] hover:text-[#e6edf3] hover:bg-[#1b2029]"
                        >
                          <CheckCheck className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="px-3.5 py-2 border-b border-[#262d38] flex items-center gap-3 text-[11px]">
                    {([
                      ['all', `All (${activeAlerts.length})`],
                      ['critical', `Critical (${criticalCount})`],
                      ['warn', `Warnings (${activeAlerts.filter((a) => normalizeAlertLevel(a.level) === 'warn').length})`],
                    ] as const).map(([id, label]) => (
                      <button
                        key={id}
                        type="button"
                        onClick={() => setNotifFilter(id)}
                        className={`font-medium transition-colors ${
                          notifFilter === id ? 'text-[#93c5fd]' : 'text-[#9aa5b4] hover:text-[#e6edf3]'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <div className="max-h-80 overflow-y-auto divide-y divide-[#262d38]">
                    {filteredAlerts.length === 0 ? (
                      <div className="px-3.5 py-6 text-center text-xs text-[#9aa5b4]">
                        All clear — no active alerts in this filter.
                      </div>
                    ) : (
                      filteredAlerts.map((n) => {
                        const lvl = normalizeAlertLevel(n.level);
                        const lvlColor =
                          lvl === 'critical'
                            ? 'text-red-300'
                            : lvl === 'warn'
                            ? 'text-amber-300'
                            : 'text-[#93c5fd]';
                        return (
                          <div key={n.id} className="px-3.5 py-2.5 flex items-start justify-between gap-2 hover:bg-[#1b2029]/70 transition-colors">
                            <button
                              type="button"
                              onClick={() => {
                                const target = inferAlertTarget(n);
                                navigateTo(target);
                                setNotifOpen(false);
                              }}
                              className="min-w-0 flex-1 text-left"
                            >
                              <p className="text-xs font-medium text-[#e6edf3] flex items-center gap-1.5">
                                <span className={`text-[10px] font-mono uppercase shrink-0 ${lvlColor}`}>
                                  {lvl === 'critical' ? 'CRIT' : lvl === 'warn' ? 'WARN' : 'INFO'}
                                </span>
                                <span className="truncate">{n.title}</span>
                              </p>
                              <p className="mt-0.5 text-[11px] text-[#9aa5b4] leading-snug">{n.detail}</p>
                            </button>
                            <button
                              type="button"
                              onClick={() => dismissAlert(n)}
                              aria-label="Dismiss alert"
                              title="Acknowledge"
                              className="p-1 text-[#6b7685] hover:text-[#e6edf3] shrink-0 rounded"
                            >
                              <X className="w-3 h-3" />
                            </button>
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
              )}
            </div>

            <button
              type="button"
              onClick={() => setActiveView('settings')}
              aria-label="Application settings"
              className="hidden sm:flex h-9 w-9 items-center justify-center rounded-md text-[#9aa5b4] hover:text-[#e6edf3] hover:bg-[#1b2029] transition-colors"
            >
              <Settings className="w-4 h-4" />
            </button>

            <div ref={profileRef} className="relative">
              <button
                type="button"
                onClick={() => setProfileOpen((o) => !o)}
                aria-label="Current user profile"
                className="flex items-center gap-2 h-9 px-2 sm:px-2.5 rounded-md hover:bg-[#1b2029] transition-colors whitespace-nowrap shrink-0"
              >
                <span className="w-6 h-6 rounded bg-[#262d38] flex items-center justify-center text-[11px] font-medium text-[#e6edf3]">
                  {session.user.full_name.split(' ').map((p) => p[0]).join('').slice(0, 2).toUpperCase()}
                </span>
                <span className="hidden sm:inline text-xs font-medium text-[#e6edf3]">{session.user.full_name}</span>
              </button>
              {profileOpen && (
                <div className="absolute right-0 mt-2 w-64 bg-[#151921] border border-[#262d38] rounded-lg shadow-2xl z-50 overflow-hidden text-xs">
                  <div className="px-3.5 py-3 border-b border-[#262d38]">
                    <p className="font-medium text-[#e6edf3]">{session.user.full_name}</p>
                    <p className="mt-0.5 text-[11px] font-mono text-[#9aa5b4] truncate">{session.user.email || `@${session.user.username}`}</p>
                    <p className="mt-1 text-[11px] text-[#9aa5b4]">
                      Active role: <span className="text-[#e6edf3] font-mono">{session.active_company?.role ?? '—'}</span>
                    </p>
                  </div>
                  <div className="p-1.5 space-y-0.5">
                    <button
                      type="button"
                      onClick={() => {
                        setProfileOpen(false);
                        forceRefreshWorkspace();
                      }}
                      className="w-full flex items-center gap-2 px-2.5 py-2 text-xs text-[#c9d1d9] hover:bg-[#1b2029] rounded"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      <span>Sync Fresh Data</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setProfileOpen(false);
                        void reconnectSession();
                      }}
                      className="w-full flex items-center gap-2 px-2.5 py-2 text-xs text-[#c9d1d9] hover:bg-[#1b2029] rounded"
                    >
                      <ArrowLeftRight className="w-3.5 h-3.5" />
                      <span>Refresh Nexus Session</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setProfileOpen(false);
                        setActiveView('settings');
                      }}
                      className="w-full flex items-center gap-2 px-2.5 py-2 text-xs text-[#c9d1d9] hover:bg-[#1b2029] rounded"
                    >
                      <Settings className="w-3.5 h-3.5" />
                      <span>Manage Company Users</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setProfileOpen(false);
                        void signOutUser();
                      }}
                      className="w-full flex items-center gap-2 px-2.5 py-2 text-xs text-red-300 hover:bg-red-950/30 rounded"
                    >
                      <LogOut className="w-3.5 h-3.5" />
                      <span>Sign Out</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </header>

        {/* Main Scrollable Viewport */}
        <main className="scroll-pane flex-1 overflow-y-auto px-3 sm:px-6 py-4 sm:py-5 print:p-0 print:overflow-visible">
          <div className="max-w-[1440px] mx-auto print:max-w-none space-y-4 sm:space-y-5">
            {activeGroup.tabs.length > 1 && (
              <div
                role="tablist"
                aria-label={`${activeGroup.label} sections`}
                className="no-print flex items-center gap-1 border-b border-[#262d38] overflow-x-auto"
              >
                {activeGroup.tabs.map((tab) => {
                  const isTabActive = activeView === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={isTabActive}
                      onClick={() => setActiveView(tab.id)}
                      className={`px-3.5 py-2.5 text-xs font-medium whitespace-nowrap border-b-2 -mb-px transition-colors shrink-0 ${
                        isTabActive
                          ? 'border-[#3b82f6] text-[#e6edf3]'
                          : 'border-transparent text-[#9aa5b4] hover:text-[#e6edf3]'
                      }`}
                    >
                      {tab.label}
                    </button>
                  );
                })}
              </div>
            )}
            <div className="view-contain">{children}</div>
          </div>
        </main>
      </div>

      <div className="no-print">
        <CommandPalette
          open={paletteOpen}
          onClose={() => setPaletteOpen(false)}
          companyId={activeCompanyId}
          companyName={session.active_company?.display_name}
          effectiveTheme={effectiveTheme}
          onNavigate={navigateTo}
          onToggleTheme={toggleTheme}
          onOpenShortcuts={() => setShortcutsOpen(true)}
          onOpenWizard={() => setWizardOpen(true)}
          onRefreshData={forceRefreshWorkspace}
        />
        <ShortcutHelpModal open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
        <CreateCompanyWizard />
        <ArchivedCompaniesModal />
        <ToastStack />
      </div>

      <Modal
        open={Boolean(pendingSwitch)}
        onClose={cancelPendingSwitch}
        title="Unsaved Changes"
        subtitle={`Switching to ${pendingSwitch?.companyName ?? 'another company'} will discard unsaved form edits.`}
        maxWidth="max-w-md"
      >
        <div className="flex justify-end gap-2 pt-2">
          <button
            type="button"
            onClick={cancelPendingSwitch}
            className="px-3.5 py-2 text-xs text-[#c9d1d9] bg-[#1b2029] border border-[#262d38] rounded"
          >
            Stay Here
          </button>
          <button
            type="button"
            onClick={() => void confirmPendingSwitch()}
            className="px-3.5 py-2 text-xs font-medium text-white bg-[#2563eb] hover:bg-[#1d4ed8] rounded"
          >
            Discard & Switch
          </button>
        </div>
      </Modal>
    </div>
  );
}
