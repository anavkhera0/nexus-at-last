import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowLeftRight,
  Bell,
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
import { apiRequest } from '../../lib/api';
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
import { ArchivedCompaniesModal } from '../company/ArchivedCompaniesModal';
import { CompanySwitcher } from '../company/CompanySwitcher';
import { CreateCompanyWizard } from '../company/CreateCompanyWizard';
import { Modal } from '../ui/Modal';
import { ToastStack } from '../ui/Toast';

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

export function AppShell({ children }: { children: React.ReactNode }) {
  const {
    session,
    activeView,
    setActiveView,
    companyEpoch,
    pendingSwitch,
    confirmPendingSwitch,
    cancelPendingSwitch,
    reconnectSession,
    signOutUser,
  } = useNexusStore();
  const { effectiveTheme, toggleTheme } = useTheme();

  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<SearchResults | null>(null);
  const [notifOpen, setNotifOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const [notifications, setNotifications] = useState<Array<{ id: string; title: string; detail: string; level: string }>>([]);
  const [lastTabByGroup, setLastTabByGroup] = useState<LastTabByGroup>({});
  const searchRef = useRef<HTMLDivElement>(null);
  const notifRef = useRef<HTMLDivElement>(null);
  const profileRef = useRef<HTMLDivElement>(null);

  const activeGroupInfo = findNavGroupByView(activeView);
  const activeGroup = activeGroupInfo.group;

  // Reset remembered sub-tabs when switching company
  useEffect(() => {
    setLastTabByGroup({});
  }, [session?.active_company?.company_id]);

  // Remember the most recently visited sub-tab for each section
  useEffect(() => {
    setLastTabByGroup((prev) =>
      prev[activeGroup.id] === activeView ? prev : { ...prev, [activeGroup.id]: activeView }
    );
  }, [activeGroup.id, activeView]);

  // Safe global Arrow-key navigation: Up/Down for 5 sidebar sections, Left/Right for sub-tabs
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const modalOpen = Boolean(document.querySelector('[aria-modal="true"]'));
      const overlayOpen = Boolean(modalOpen || pendingSwitch || notifOpen || profileOpen || searchResults || mobileNavOpen);
      if (
        shouldIgnoreGlobalArrowNav(
          {
            key: e.key,
            defaultPrevented: e.defaultPrevented,
            ctrlKey: e.ctrlKey,
            metaKey: e.metaKey,
            altKey: e.altKey,
            shiftKey: e.shiftKey,
            target: e.target instanceof HTMLElement ? e.target : null,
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
  }, [activeView, lastTabByGroup, setActiveView, pendingSwitch, notifOpen, profileOpen, searchResults, mobileNavOpen]);

  useEffect(() => {
    const onOutside = (e: MouseEvent) => {
      if (searchRef.current && !searchRef.current.contains(e.target as Node)) setSearchResults(null);
      if (notifRef.current && !notifRef.current.contains(e.target as Node)) setNotifOpen(false);
      if (profileRef.current && !profileRef.current.contains(e.target as Node)) setProfileOpen(false);
    };
    document.addEventListener('mousedown', onOutside);
    return () => document.removeEventListener('mousedown', onOutside);
  }, []);

  useEffect(() => {
    if (!session?.active_company) return;
    apiRequest<{ notifications: Array<{ id: string; title: string; detail: string; level: string }> }>('/dashboard')
      .then((d) => setNotifications(d.notifications ?? []))
      .catch(() => setNotifications([]));
  }, [session?.active_company?.company_id, companyEpoch]);

  useEffect(() => {
    const q = searchQuery.trim();
    if (q.length < 2) {
      setSearchResults(null);
      return;
    }
    const timer = window.setTimeout(() => {
      apiRequest<SearchResults>(`/search?q=${encodeURIComponent(q)}`)
        .then(setSearchResults)
        .catch(() => setSearchResults(null));
    }, 180);
    return () => window.clearTimeout(timer);
  }, [searchQuery, companyEpoch]);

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
        </div>
        <button
          type="button"
          onClick={() => setMobileNavOpen(false)}
          aria-label="Close navigation menu"
          className="md:hidden h-8 w-8 flex items-center justify-center rounded text-[#9aa5b4] hover:text-[#e6edf3]"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <nav className="flex-1 overflow-y-auto px-2.5 py-3 space-y-1" aria-label="Primary navigation">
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
        <div className="hidden md:flex items-center justify-between text-[10px] font-mono text-[#6b7685]">
          <span>↑↓ Section</span>
          <span>←→ Tab</span>
        </div>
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
              className="md:hidden h-9 w-9 flex items-center justify-center rounded-md text-[#9aa5b4] hover:text-[#e6edf3] hover:bg-[#1b2029] shrink-0"
            >
              <Menu className="w-4 h-4" />
            </button>
            <CompanySwitcher />

            {/* Global Search */}
            <div ref={searchRef} className="relative hidden md:block w-64 lg:w-72">
              <Search className="w-3.5 h-3.5 text-[#6b7685] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search lots, workers, products..."
                aria-label="Global company search"
                className="w-full h-9 pl-8 pr-3 bg-[#0e1116] border border-[#262d38] rounded-md text-xs text-[#e6edf3] placeholder-[#6b7685] focus:outline-none focus:border-[#3b82f6]"
              />
              {searchResults && (
                <div className="absolute left-0 right-0 mt-1.5 bg-[#151921] border border-[#262d38] rounded-md shadow-2xl z-50 max-h-80 overflow-y-auto text-xs divide-y divide-[#262d38]">
                  {searchResults.lots.length > 0 && (
                    <div className="p-2">
                      <p className="px-2 pb-1 text-[11px] text-[#6b7685]">Lots</p>
                      {searchResults.lots.map((l) => (
                        <button key={l.lot_id} type="button" onClick={() => { setActiveView('lots'); setSearchResults(null); setSearchQuery(''); }} className="w-full flex justify-between px-2 py-1.5 hover:bg-[#1b2029] rounded">
                          <span className="font-mono">{l.lot_number}</span>
                          <span className="text-[#9aa5b4]">{l.status}</span>
                        </button>
                      ))}
                    </div>
                  )}
                  {searchResults.workers.length > 0 && (
                    <div className="p-2">
                      <p className="px-2 pb-1 text-[11px] text-[#6b7685]">Workers</p>
                      {searchResults.workers.map((w) => (
                        <button key={w.worker_id} type="button" onClick={() => { setActiveView('worker-pay'); setSearchResults(null); setSearchQuery(''); }} className="w-full flex justify-between px-2 py-1.5 hover:bg-[#1b2029] rounded">
                          <span>{w.name}</span>
                          <span className="text-[#9aa5b4] font-mono">{w.code}</span>
                        </button>
                      ))}
                    </div>
                  )}
                  {searchResults.products.length > 0 && (
                    <div className="p-2">
                      <p className="px-2 pb-1 text-[11px] text-[#6b7685]">Products</p>
                      {searchResults.products.map((p) => (
                        <button key={p.product_id} type="button" onClick={() => { setActiveView('masters'); setSearchResults(null); setSearchQuery(''); }} className="w-full flex justify-between px-2 py-1.5 hover:bg-[#1b2029] rounded">
                          <span>{p.name}</span>
                          <span className="text-[#9aa5b4] font-mono">{p.sku}</span>
                        </button>
                      ))}
                    </div>
                  )}
                  {!searchResults.lots.length && !searchResults.workers.length && !searchResults.products.length && (
                    <div className="p-4 text-center text-[#9aa5b4]">No matching records in {session.active_company?.display_name}.</div>
                  )}
                </div>
              )}
            </div>
          </div>

          <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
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
                aria-label={`Notifications (${notifications.length})`}
                className="relative h-9 w-9 flex items-center justify-center rounded-md text-[#9aa5b4] hover:text-[#e6edf3] hover:bg-[#1b2029] transition-colors"
              >
                <Bell className="w-4 h-4" />
                {notifications.length > 0 && (
                  <span className="absolute top-1.5 right-1.5 text-[9px] font-mono font-semibold text-amber-300">
                    {notifications.length}
                  </span>
                )}
              </button>
              {notifOpen && (
                <div className="absolute right-0 mt-2 w-80 bg-[#151921] border border-[#262d38] rounded-lg shadow-2xl z-50 overflow-hidden">
                  <div className="px-3.5 py-2.5 border-b border-[#262d38] text-xs font-medium text-[#e6edf3]">
                    Operational Notifications
                  </div>
                  <div className="divide-y divide-[#262d38]">
                    {notifications.length === 0 ? (
                      <div className="px-3.5 py-6 text-center text-xs text-[#9aa5b4]">No active alerts.</div>
                    ) : (
                      notifications.map((n) => (
                        <div key={n.id} className="px-3.5 py-2.5">
                          <p className="text-xs font-medium text-[#e6edf3]">{n.title}</p>
                          <p className="mt-0.5 text-[11px] text-[#9aa5b4]">{n.detail}</p>
                        </div>
                      ))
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
                        void reconnectSession();
                      }}
                      className="w-full flex items-center gap-2 px-2.5 py-2 text-xs text-[#c9d1d9] hover:bg-[#1b2029] rounded"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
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
                      <ArrowLeftRight className="w-3.5 h-3.5" />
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
        <main className="flex-1 overflow-y-auto px-4 sm:px-6 py-5 print:p-0 print:overflow-visible">
          <div className="max-w-[1440px] mx-auto print:max-w-none space-y-5">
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
            <div>{children}</div>
          </div>
        </main>
      </div>

      <div className="no-print">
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
