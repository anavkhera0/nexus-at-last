import type { AppNavView } from '../types';

export type NavGroupId = 'dashboard' | 'operations' | 'quality' | 'pay' | 'admin';

export interface NavSubTab {
  id: AppNavView;
  label: string;
}

export interface NavGroupConfig {
  id: NavGroupId;
  label: string;
  defaultView: AppNavView;
  tabs: NavSubTab[];
}

/**
 * Single source of truth mapping the 5 top-level sidebar sections
 * to all 10 existing Nexus WLO views so deep links remain 100% compatible.
 */
export const NAV_GROUPS: NavGroupConfig[] = [
  {
    id: 'dashboard',
    label: 'Dashboard',
    defaultView: 'dashboard',
    tabs: [{ id: 'dashboard', label: 'Dashboard' }],
  },
  {
    id: 'operations',
    label: 'Operations',
    defaultView: 'lots',
    tabs: [
      { id: 'lots', label: 'Lots' },
      { id: 'production', label: 'Production' },
    ],
  },
  {
    id: 'quality',
    label: 'Quality & Balance',
    defaultView: 'alteration',
    tabs: [
      { id: 'alteration', label: 'Alteration & Defects' },
      { id: 'packer-balance', label: 'Packer Balance' },
    ],
  },
  {
    id: 'pay',
    label: 'Pay',
    defaultView: 'worker-pay',
    tabs: [
      { id: 'worker-pay', label: 'Worker Pay' },
      { id: 'payroll', label: 'Payroll & Payments' },
    ],
  },
  {
    id: 'admin',
    label: 'Admin',
    defaultView: 'masters',
    tabs: [
      { id: 'masters', label: 'Masters' },
      { id: 'reports', label: 'Reports' },
      { id: 'settings', label: 'Settings' },
    ],
  },
];

export type LastTabByGroup = Partial<Record<NavGroupId, AppNavView>>;

export function findNavGroupByView(view: AppNavView): {
  group: NavGroupConfig;
  groupIndex: number;
  tabIndex: number;
} {
  for (let gi = 0; gi < NAV_GROUPS.length; gi += 1) {
    const group = NAV_GROUPS[gi];
    const ti = group.tabs.findIndex((t) => t.id === view);
    if (ti !== -1) {
      return { group, groupIndex: gi, tabIndex: ti };
    }
  }
  return { group: NAV_GROUPS[0], groupIndex: 0, tabIndex: 0 };
}

export function resolveGroupView(groupId: NavGroupId, lastTabByGroup: LastTabByGroup): AppNavView {
  const group = NAV_GROUPS.find((g) => g.id === groupId) ?? NAV_GROUPS[0];
  const remembered = lastTabByGroup[group.id];
  if (remembered && group.tabs.some((t) => t.id === remembered)) {
    return remembered;
  }
  return group.defaultView;
}

export function getNextGroupView(
  activeView: AppNavView,
  lastTabByGroup: LastTabByGroup,
  delta: -1 | 1
): AppNavView {
  const { groupIndex } = findNavGroupByView(activeView);
  const nextIndex = (groupIndex + delta + NAV_GROUPS.length) % NAV_GROUPS.length;
  return resolveGroupView(NAV_GROUPS[nextIndex].id, lastTabByGroup);
}

export function getNextSubTabView(activeView: AppNavView, delta: -1 | 1): AppNavView | null {
  const { group, tabIndex } = findNavGroupByView(activeView);
  if (group.tabs.length <= 1) return null;
  const nextIndex = (tabIndex + delta + group.tabs.length) % group.tabs.length;
  return group.tabs[nextIndex].id;
}

export interface KeyEventTargetLike {
  tagName?: string;
  isContentEditable?: boolean;
  role?: string | null;
  getAttribute?: (name: string) => string | null;
  closest?: (selector: string) => unknown;
}

export interface ArrowKeyEventLike {
  key: string;
  defaultPrevented?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  target?: KeyEventTargetLike | null;
}

const EDITABLE_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);
const INTERACTIVE_CONTAINER_SELECTOR =
  'input, textarea, select, [contenteditable="true"], [role="dialog"], [role="listbox"], [role="menu"], [role="combobox"], [data-arrow-nav="ignore"]';

export function shouldIgnoreGlobalArrowNav(event: ArrowKeyEventLike, overlayOpen = false): boolean {
  if (event.defaultPrevented) return true;
  if (overlayOpen) return true;
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return true;
  if (
    event.key !== 'ArrowUp' &&
    event.key !== 'ArrowDown' &&
    event.key !== 'ArrowLeft' &&
    event.key !== 'ArrowRight'
  ) {
    return true;
  }

  const target = event.target;
  if (!target) return false;
  if (target.isContentEditable) return true;
  const tag = (target.tagName || '').toUpperCase();
  if (EDITABLE_TAGS.has(tag)) return true;
  const role = target.getAttribute?.('role') ?? target.role ?? null;
  if (role === 'dialog' || role === 'listbox' || role === 'menu' || role === 'combobox') return true;
  if (target.closest && target.closest(INTERACTIVE_CONTAINER_SELECTOR)) return true;

  return false;
}
