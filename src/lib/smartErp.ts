import type { AppNavView } from '../types';

export interface SmartAlertItem {
  id: string;
  title: string;
  detail: string;
  level: 'critical' | 'warn' | 'warning' | 'info' | string;
  target_view?: AppNavView;
  target_id?: string;
  target_sub_tab?: string;
  target_search?: string;
  count?: number;
}

export interface CommandPaletteItem {
  id: string;
  group: 'Recent' | 'Quick Actions' | 'Screens' | 'Lots' | 'Workers' | 'Products';
  title: string;
  subtitle?: string;
  code?: string;
  keywords?: string;
  view?: AppNavView;
  subTab?: string;
  search?: string;
  lotId?: string;
  lotNumber?: string;
  workerId?: string;
  workerName?: string;
  actionId?: 'new-lot' | 'log-production' | 'new-alteration' | 'toggle-theme' | 'open-shortcuts' | 'open-wizard' | 'refresh-data';
}

export function companyScopedStorageKey(companyId: string | null | undefined, key: string): string {
  const safeCompany = (companyId || 'global').trim().replace(/[^a-zA-Z0-9_-]/g, '_');
  const safeKey = key.trim().replace(/[^a-zA-Z0-9_.-]/g, '_');
  return `nexus_c_${safeCompany}_${safeKey}`;
}

export function normalizeAlertLevel(level: string): 'critical' | 'warn' | 'info' {
  const lower = (level || '').toLowerCase();
  if (lower === 'critical' || lower === 'error' || lower === 'danger' || lower === 'high') return 'critical';
  if (lower === 'warn' || lower === 'warning' || lower === 'medium') return 'warn';
  return 'info';
}

export function alertSignature(alert: Pick<SmartAlertItem, 'id' | 'title' | 'detail' | 'count'>): string {
  return `${alert.id}|${alert.count ?? ''}|${alert.title}`;
}

export function rankSmartAlerts(alerts: SmartAlertItem[]): SmartAlertItem[] {
  const weight: Record<'critical' | 'warn' | 'info', number> = {
    critical: 0,
    warn: 1,
    info: 2,
  };
  return [...alerts].sort((a, b) => {
    const wa = weight[normalizeAlertLevel(a.level)];
    const wb = weight[normalizeAlertLevel(b.level)];
    if (wa !== wb) return wa - wb;
    return (b.count ?? 0) - (a.count ?? 0);
  });
}

export function inferAlertTarget(alert: SmartAlertItem): {
  view: AppNavView;
  subTab?: string;
  search?: string;
  lotId?: string;
  workerId?: string;
} {
  if (alert.target_view) {
    return {
      view: alert.target_view,
      subTab: alert.target_sub_tab,
      search: alert.target_search,
      lotId: alert.target_view === 'lots' || alert.target_view === 'production' ? alert.target_id : undefined,
      workerId: alert.target_view === 'worker-pay' || alert.target_view === 'payroll' ? alert.target_id : undefined,
    };
  }
  const hay = `${alert.id} ${alert.title} ${alert.detail}`.toLowerCase();
  if (hay.includes('alteration') || hay.includes('defect')) return { view: 'alteration' };
  if (hay.includes('packer') || hay.includes('fifo') || hay.includes('balance')) return { view: 'packer-balance' };
  if (hay.includes('hold')) return { view: 'worker-pay', subTab: 'holds' };
  if (hay.includes('advance') || hay.includes('payout') || hay.includes('payroll') || hay.includes('payable')) {
    return { view: 'payroll' };
  }
  if (hay.includes('rate') || hay.includes('product') || hay.includes('master')) return { view: 'masters', subTab: 'products' };
  if (hay.includes('worker')) return { view: 'worker-pay' };
  if (hay.includes('lot') || hay.includes('delay') || hay.includes('stage')) return { view: 'lots' };
  return { view: 'dashboard' };
}

export function scoreCommandItem(item: CommandPaletteItem, rawQuery: string): number {
  const q = rawQuery.trim().toLowerCase();
  if (!q) {
    if (item.group === 'Recent') return 120;
    if (item.group === 'Quick Actions') return 100;
    if (item.group === 'Screens') return 80;
    return 50;
  }
  const title = item.title.toLowerCase();
  const code = (item.code || '').toLowerCase();
  const sub = (item.subtitle || '').toLowerCase();
  const kw = (item.keywords || '').toLowerCase();
  const haystack = `${code} ${title} ${sub} ${kw}`;

  if (code && code === q) return 300;
  if (title === q) return 260;
  if (code && code.startsWith(q)) return 230;
  if (title.startsWith(q)) return 200;

  const tokens = q.split(/\s+/).filter(Boolean);
  if (tokens.every((t) => haystack.includes(t))) {
    let score = 140;
    if (tokens.every((t) => title.includes(t) || code.includes(t))) score += 40;
    return score;
  }
  return 0;
}

export function filterAndRankCommands(items: CommandPaletteItem[], query: string, limit = 24): CommandPaletteItem[] {
  return items
    .map((item) => ({ item, score: scoreCommandItem(item, query) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((entry) => entry.item);
}

export function computeSteppedNumber(
  current: number,
  delta: number,
  min = 0,
  max?: number,
  integerOnly = false
): number {
  const base = Number.isFinite(current) ? current : min;
  let next = base + delta;
  next = integerOnly ? Math.round(next) : Math.round(next * 100) / 100;
  if (next < min) next = min;
  if (max !== undefined && next > max) next = max;
  return next;
}

export function formatDozenHint(qty: number): string | null {
  if (!Number.isFinite(qty) || qty < 12) return null;
  const dz = Math.floor(qty / 12);
  const rem = Math.round(qty % 12);
  if (rem === 0) return `${dz} dz`;
  return `${dz} dz ${rem} pc`;
}

export function sanitizeCsvCell(value: unknown): string {
  const str = value === null || value === undefined ? '' : String(value);
  const dangerous = /^[=+\-@\t\r]/.test(str);
  const safe = dangerous ? `'${str}` : str;
  if (/[",\n\r]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

export function buildExportFilename(
  companyCode: string | null | undefined,
  reportTab: string,
  fromDate?: string,
  toDate?: string
): string {
  const cleanCode = (companyCode || 'nexus').toLowerCase().replace(/[^a-z0-9_-]/g, '-');
  const cleanTab = reportTab.toLowerCase().replace(/[^a-z0-9_-]/g, '-');
  const range =
    fromDate && toDate
      ? `${fromDate}_to_${toDate}`
      : fromDate
      ? `from_${fromDate}`
      : toDate
      ? `to_${toDate}`
      : new Date().toISOString().slice(0, 10);
  return `${cleanCode}-${cleanTab}-${range}.csv`;
}

export function suggestCompanyShortCode(displayName: string): string {
  const words = displayName
    .trim()
    .replace(/[^a-zA-Z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return '';
  if (words.length === 1) return words[0].slice(0, 6).toUpperCase();
  const initials = words.map((w) => w[0]).join('').toUpperCase();
  if (initials.length >= 3) return initials.slice(0, 8);
  return `${words[0].slice(0, 4)}${words[1].slice(0, 2)}`.toUpperCase().slice(0, 8);
}

export type DatePresetId = 'today' | '7d' | '30d' | 'month' | 'all';

function toIsoDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function buildDatePresetRange(preset: DatePresetId, now = new Date()): { from: string; to: string } {
  if (preset === 'all') return { from: '', to: '' };
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (preset === 'today') {
    const iso = toIsoDate(today);
    return { from: iso, to: iso };
  }
  if (preset === '7d') {
    const start = new Date(today);
    start.setDate(start.getDate() - 6);
    return { from: toIsoDate(start), to: toIsoDate(today) };
  }
  if (preset === '30d') {
    const start = new Date(today);
    start.setDate(start.getDate() - 29);
    return { from: toIsoDate(start), to: toIsoDate(today) };
  }
  const monthStart = new Date(today.getFullYear(), today.getMonth(), 1);
  return { from: toIsoDate(monthStart), to: toIsoDate(today) };
}

export function computeEvenSizeSplit(total: number, count: number): number[] {
  const n = Math.max(0, Math.floor(count));
  const qty = Math.max(0, Math.floor(total));
  if (n === 0) return [];
  const base = Math.floor(qty / n);
  let rem = qty - base * n;
  return Array.from({ length: n }, () => {
    const v = base + (rem > 0 ? 1 : 0);
    if (rem > 0) rem -= 1;
    return v;
  });
}

export function buildWorkerSummaryText(input: {
  companyName: string;
  workerName: string;
  workerCode?: string;
  gross: number;
  held: number;
  advances: number;
  paid: number;
  netPayable: number;
  dateLabel?: string;
}): string {
  const fmt = (n: number) => `₹${(Number.isFinite(n) ? n : 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
  const header = `${input.companyName} — Worker Pay Summary${input.dateLabel ? ` (${input.dateLabel})` : ''}`;
  const who = input.workerCode ? `${input.workerName} (${input.workerCode})` : input.workerName;
  return [
    header,
    `Worker: ${who}`,
    `Gross Earned: ${fmt(input.gross)}`,
    `Held Wages: ${fmt(input.held)}`,
    `Open Advances: ${fmt(input.advances)}`,
    `Already Paid: ${fmt(input.paid)}`,
    `Net Payable: ${fmt(input.netPayable)}`,
  ].join('\n');
}

export function createIdempotencyKey(prefix = 'nx'): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}_${rand}`;
}
