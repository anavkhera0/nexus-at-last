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

export interface LotEstimateRateLike {
  stage: string;
  rate_basis: string;
  rate: number;
  worker_id?: string | null;
  size_code?: string | null;
}

export function estimateLotLabourCost(
  totalPieces: number,
  workflow: Record<string, boolean> | undefined,
  printingApplicable: number | boolean | undefined,
  rates: LotEstimateRateLike[]
): { total: number; perDozen: number; perPiece: number; missingStages: string[] } {
  const pcs = Math.max(0, Number(totalPieces) || 0);
  const stages: string[] = ['CUTTING', 'PRINTING', 'STITCHING', 'PACKING'].filter((st) => {
    if (workflow && workflow[st] === false) return false;
    if (st === 'PRINTING' && (printingApplicable === 0 || printingApplicable === false)) return false;
    return true;
  });

  let total = 0;
  const missingStages: string[] = [];

  for (const st of stages) {
    const baseRate =
      rates.find((r) => r.stage === st && !r.worker_id && !r.size_code) ??
      rates.find((r) => r.stage === st && !r.worker_id) ??
      rates.find((r) => r.stage === st);

    if (!baseRate) {
      missingStages.push(st);
      continue;
    }

    const r = Number(baseRate.rate) || 0;
    if (baseRate.rate_basis === 'PER_PIECE') {
      total += r * pcs;
    } else if (baseRate.rate_basis === 'PER_LOT') {
      total += pcs > 0 ? r : 0;
    } else {
      total += r * (pcs / 12);
    }
  }

  const roundedTotal = Math.round(total * 100) / 100;
  return {
    total: roundedTotal,
    perDozen: pcs > 0 ? Math.round((roundedTotal / (pcs / 12)) * 100) / 100 : 0,
    perPiece: pcs > 0 ? Math.round((roundedTotal / pcs) * 100) / 100 : 0,
    missingStages,
  };
}

export function computeLotAgeDays(createdAt: string | null | undefined, now = new Date()): number {
  if (!createdAt) return 0;
  const dt = new Date(createdAt);
  if (Number.isNaN(dt.getTime())) return 0;
  const diffMs = now.getTime() - dt.getTime();
  return Math.max(0, Math.floor(diffMs / 86_400_000));
}

export function isLotLockedStatus(status: string | null | undefined): boolean {
  return status === 'COMPLETED' || status === 'CLOSED';
}

export interface StitcherEntryLike {
  worker_id: string;
  worker_name: string;
  worker_code: string;
  qty: number;
}

export function aggregateStitcherTotals(entries: StitcherEntryLike[]): StitcherEntryLike[] {
  const map = new Map<string, StitcherEntryLike>();
  for (const e of entries) {
    if (!e.worker_id) continue;
    const qty = Math.max(0, Math.floor(Number(e.qty || 0)));
    const existing = map.get(e.worker_id);
    if (existing) {
      existing.qty += qty;
    } else {
      map.set(e.worker_id, {
        worker_id: e.worker_id,
        worker_name: e.worker_name,
        worker_code: e.worker_code,
        qty,
      });
    }
  }
  return Array.from(map.values()).sort((a, b) => b.qty - a.qty || a.worker_name.localeCompare(b.worker_name));
}

export interface SizeProgressRow {
  size: string;
  planned: number;
  logged: number;
  remaining: number;
  pct: number;
}

export function computeRemainingBySizeForStage(
  sizesQty: Record<string, number> | null | undefined,
  assignments: Array<{ stage: string; size_code: string; assigned_qty: number; status: string }>,
  stage: string
): { rows: SizeProgressRow[]; lotWideLogged: number } {
  const usedBySize: Record<string, number> = {};
  let lotWideLogged = 0;

  for (const a of assignments) {
    if (a.status === 'REVERSED' || a.stage !== stage) continue;
    const qty = Math.max(0, Math.floor(Number(a.assigned_qty || 0)));
    if (!a.size_code || a.size_code === 'ALL') {
      lotWideLogged += qty;
    } else {
      usedBySize[a.size_code] = (usedBySize[a.size_code] || 0) + qty;
    }
  }

  const rows: SizeProgressRow[] = Object.entries(sizesQty || {})
    .filter(([, planned]) => Number(planned) > 0)
    .map(([size, rawPlanned]) => {
      const planned = Math.max(0, Math.floor(Number(rawPlanned || 0)));
      const logged = usedBySize[size] || 0;
      const remaining = Math.max(0, planned - logged);
      const pct = planned > 0 ? Math.min(1, logged / planned) : 0;
      return { size, planned, logged, remaining, pct };
    });

  return { rows, lotWideLogged };
}

export function computeMaxFlaggableAlteration(
  outstandingQty: number,
  openAlterations: Array<{ qty: number; returned_qty?: number; status?: string }>
): { alreadyFlagged: number; maxAllowable: number } {
  const open = openAlterations.filter((a) => a.status !== 'CORRECTED_RETURNED');
  const alreadyFlagged = open.reduce(
    (sum, a) => sum + Math.max(0, Math.floor(Number(a.qty || 0)) - Math.floor(Number(a.returned_qty || 0))),
    0
  );
  const out = Math.max(0, Math.floor(Number(outstandingQty || 0)));
  return { alreadyFlagged, maxAllowable: Math.max(0, out - alreadyFlagged) };
}

export function validateCustomStitcherAllocations(
  allocs: Array<{ stitcher_id: string; qty: number }>,
  expectedQty: number
): { valid: boolean; total: number; error: string | null } {
  const target = Math.max(0, Math.floor(Number(expectedQty || 0)));
  let total = 0;
  for (const a of allocs) {
    if (!a.stitcher_id) return { valid: false, total, error: 'Every stitcher allocation must reference a valid stitcher.' };
    if (!Number.isInteger(a.qty) || a.qty < 0) {
      return { valid: false, total, error: 'Allocation quantities must be non-negative whole numbers.' };
    }
    total += a.qty;
  }
  if (total !== target) {
    return {
      valid: false,
      total,
      error: `Stitcher allocations total ${total} pcs, expected ${target} pcs.`,
    };
  }
  return { valid: true, total, error: null };
}

export interface LotNextActionInput {
  lot_id: string;
  lot_number: string;
  status: string;
  printing_applicable?: number | boolean;
  workflow?: Record<string, boolean>;
  snapshot_meta?: { workflow_json?: Record<string, boolean>; printing_applicable?: number | boolean } | null;
  stage_progress?: Record<string, number>;
  packer_outstanding?: number;
  pending_alteration?: number;
  completion_gate?: { eligible: boolean; blockers: string[] };
}

export function resolveLotNextAction(lot: LotNextActionInput): {
  label: string;
  view: AppNavView;
  lotId?: string;
  search?: string;
  stage?: 'CUTTING' | 'PRINTING' | 'STITCHING' | 'PACKING';
  kind: 'complete' | 'stage' | 'packer' | 'alteration' | 'view';
} {
  if (isLotLockedStatus(lot.status)) {
    return { label: 'View History', view: 'production', lotId: lot.lot_id, search: lot.lot_number, kind: 'view' };
  }
  const wf = lot.snapshot_meta?.workflow_json ?? lot.workflow;
  const printingOn = wf
    ? wf.PRINTING !== false
    : Number(lot.snapshot_meta?.printing_applicable ?? lot.printing_applicable ?? 1) === 1;
  const stages: Array<'CUTTING' | 'PRINTING' | 'STITCHING' | 'PACKING'> = printingOn
    ? ['CUTTING', 'PRINTING', 'STITCHING', 'PACKING']
    : ['CUTTING', 'STITCHING', 'PACKING'];

  for (const st of stages) {
    if ((lot.stage_progress?.[st] ?? 0) <= 0) {
      const label =
        st === 'CUTTING'
          ? 'Log Cutting'
          : st === 'PRINTING'
          ? 'Log Printing'
          : st === 'STITCHING'
          ? 'Log Stitching'
          : 'Log Packing';
      return { label, view: 'production', lotId: lot.lot_id, stage: st, kind: 'stage' };
    }
  }
  if ((lot.packer_outstanding ?? 0) > 0) {
    return { label: 'Clear Packer Bal', view: 'packer-balance', search: lot.lot_number, kind: 'packer' };
  }
  if ((lot.pending_alteration ?? 0) > 0) {
    return { label: 'Clear Alterations', view: 'alteration', search: lot.lot_number, kind: 'alteration' };
  }
  if (lot.completion_gate?.eligible) {
    return { label: 'Complete Lot', view: 'lots', lotId: lot.lot_id, kind: 'complete' };
  }
  return { label: 'Open Floor', view: 'production', lotId: lot.lot_id, kind: 'stage' };
}

export function getMissingBaseRateStages(product: {
  workflow?: Record<string, boolean>;
  printing_applicable?: number | boolean;
  rates?: LotEstimateRateLike[];
}): string[] {
  return estimateLotLabourCost(12, product.workflow, product.printing_applicable, product.rates || []).missingStages;
}

