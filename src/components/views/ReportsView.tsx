import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Download,
  FileSpreadsheet,
  Printer,
  RotateCcw,
} from 'lucide-react';
import { useNexusStore } from '../../hooks/useNexusStore';
import { apiDownloadFile, apiRequest, getCachedApi } from '../../lib/api';
import { buildDatePresetRange, buildExportFilename, type DatePresetId } from '../../lib/smartErp';
import { categoryLabel, formatCurrency, formatDate, formatNumber, stageLabel } from '../../lib/validation';
import type { ProductGroup, WorkerCategory } from '../../types';
import { Modal } from '../ui/Modal';

type ReportTab =
  | 'lot-wip'
  | 'packing-quality'
  | 'worker-statement'
  | 'labour-variance'
  | 'holds'
  | 'advances';

interface ReconciliationMetrics {
  total_gross_earnings: number;
  total_penalties: number;
  total_net_earnings: number;
  total_held: number;
  total_payable: number;
  total_paid: number;
  outstanding_worker_liability: number;
  ledger_equation_balanced: boolean;
  ledger_diff: number;
  total_advances_outstanding: number;
  packer_outstanding_pieces: number;
  lots_with_holds: number;
  workers_with_holds: number;
  invariants: { non_packer_piece_balances: number; non_stitcher_alterations: number };
}

interface WorkerRow {
  worker_id: string;
  code: string;
  name: string;
  primary_category: WorkerCategory;
}

interface LotOption {
  lot_id: string;
  lot_number: string;
  product_name: string;
}

interface WorkerStatementRow {
  worker_id: string;
  worker_code: string;
  worker_name: string;
  primary_category: string;
  phone: string;
  total_pcs: number;
  entries_count: number;
  gross_earned: number;
  penalties: number;
  net_earned: number;
  per_piece_held: number;
  per_lot_held: number;
  effective_held: number;
  payable_balance: number;
  settled_total: number;
  advance_recovered: number;
  net_cash_paid: number;
  open_advance_balance: number;
  equation_balanced: boolean;
  lines: Array<{
    earning_id: string;
    date: string;
    lot_number: string;
    product_name: string;
    stage: string;
    source_type: string;
    size_code: string;
    qty: number;
    rate_basis: string;
    rate_snapshot: number;
    rate_explain: string;
    gross_amount: number;
    penalty_amount: number;
    net_amount: number;
    per_piece_held: number;
    per_lot_held: number;
    effective_held: number;
    payable_amount: number;
    paid_amount: number;
    status: string;
  }>;
  payments: Array<{
    payment_id: string;
    payment_date: string;
    payment_mode: string;
    reference: string;
    gross_settled: number;
    advance_recovered: number;
    net_cash_paid: number;
  }>;
}

interface VarianceRow {
  product_id: string;
  sku: string;
  name: string;
  product_group_name: string;
  lot_count: number;
  total_pieces: number;
  group_baseline_per_doz: number;
  snapshot_per_doz: number;
  variance_per_doz: number;
  stage_labour_cost: number;
  rework_alt_cost: number;
  total_labour_cost: number;
  effective_actual_per_doz: number;
  effective_actual_per_pc: number;
  has_per_lot_stage?: boolean;
  stages: Array<{
    stage: string;
    group_baseline_per_doz: number;
    snapshot_per_doz: number;
    delta_variance_per_doz: number;
    qty_processed: number;
    stage_labour_cost: number;
    rework_alt_cost: number;
    effective_actual_per_doz: number;
  }>;
  lots: Array<{
    lot_id: string;
    lot_number: string;
    status: string;
    planned_qty: number;
    snapshot_per_doz: number;
    variance_per_doz: number;
    stage_labour_cost: number;
    rework_alt_cost: number;
    total_labour_cost: number;
    effective_actual_per_doz: number;
  }>;
}

export function ReportsView() {
  const { session, companyEpoch, notify } = useNexusStore();
  const [tab, setTab] = useState<ReportTab>('lot-wip');
  const [loading, setLoading] = useState(true);

  // Filter options (hydrated from company-scoped cache for instant switching)
  const [workers, setWorkers] = useState<WorkerRow[]>(
    () => getCachedApi<{ workers: WorkerRow[] }>('/workers')?.workers ?? []
  );
  const [groups, setGroups] = useState<ProductGroup[]>(
    () => getCachedApi<{ groups: ProductGroup[] }>('/product-groups')?.groups ?? []
  );
  const [lots, setLots] = useState<LotOption[]>(
    () => getCachedApi<{ lots: LotOption[] }>('/lots')?.lots ?? []
  );

  // Active global filter state
  const [filters, setFilters] = useState({
    from: '',
    to: '',
    workerId: '',
    role: '',
    productGroupId: '',
    lotId: '',
  });

  // Report payloads
  const [recon, setRecon] = useState<ReconciliationMetrics | null>(null);
  const [reportData, setReportData] = useState<Record<string, unknown> | null>(null);

  // Drilldowns & Print Modals
  const [expandedProducts, setExpandedProducts] = useState<Record<string, boolean>>({});
  const [paySlipWorker, setPaySlipWorker] = useState<WorkerStatementRow | null>(null);
  const [bulkRegisterOpen, setBulkRegisterOpen] = useState(false);

  const queryString = useMemo(() => {
    const p = new URLSearchParams();
    if (filters.from) p.set('from', filters.from);
    if (filters.to) p.set('to', filters.to);
    if (filters.workerId) p.set('workerId', filters.workerId);
    if (filters.role) p.set('role', filters.role);
    if (filters.productGroupId) p.set('productGroupId', filters.productGroupId);
    if (filters.lotId) p.set('lotId', filters.lotId);
    return p.toString();
  }, [filters]);

  const loadMetadata = useCallback(async () => {
    const [wRes, gRes, lRes, sRes] = await Promise.all([
      apiRequest<{ workers: WorkerRow[] }>('/workers'),
      apiRequest<{ groups: ProductGroup[] }>('/product-groups'),
      apiRequest<{ lots: LotOption[] }>('/lots'),
      apiRequest<{ reconciliation: ReconciliationMetrics }>('/reports/summary'),
    ]);
    setWorkers(wRes.workers);
    setGroups(gRes.groups);
    setLots(lRes.lots);
    setRecon(sRes.reconciliation);
  }, []);

  const loadActiveReport = useCallback(async () => {
    setLoading(true);
    try {
      const qs = queryString ? `?${queryString}` : '';
      const data = await apiRequest<Record<string, unknown>>(`/reports/${tab}${qs}`);
      setReportData(data);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to load report');
    } finally {
      setLoading(false);
    }
  }, [tab, queryString, notify]);

  useEffect(() => {
    if (!session?.active_company) return;
    void loadMetadata();
  }, [session?.active_company?.company_id, companyEpoch, loadMetadata]);

  useEffect(() => {
    if (!session?.active_company) return;
    void loadActiveReport();
  }, [session?.active_company?.company_id, companyEpoch, loadActiveReport]);

  const applyPreset = (preset: 'today' | 'week' | 'month' | 'all') => {
    const mapped: DatePresetId = preset === 'week' ? '7d' : preset;
    const range = buildDatePresetRange(mapped);
    setFilters((f) => ({ ...f, from: range.from, to: range.to }));
  };

  const handleExportCsv = async () => {
    try {
      const qs = queryString ? `${queryString}&format=csv` : 'format=csv';
      const fname = buildExportFilename(session?.active_company?.company_short_code, tab, filters.from, filters.to);
      await apiDownloadFile(`/reports/${tab}?${qs}`, fname);
      notify('success', `Downloaded ${fname}`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'CSV export failed');
    }
  };

  const company = session?.active_company;
  const fieldCls = 'h-8 px-2.5 bg-[#0e1116] border border-[#262d38] rounded text-xs text-[#e6edf3] focus:outline-none focus:border-[#3b82f6]';
  const summary = (reportData?.summary ?? {}) as Record<string, unknown>;
  const rows = (Array.isArray(reportData?.rows) ? reportData.rows : []) as Array<Record<string, unknown>>;

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="no-print flex flex-wrap items-center justify-between gap-4 border-b border-[#262d38] pb-3">
        <div>
          <h1 className="text-lg font-semibold text-[#e6edf3]">Operational Reports & Printable Statements</h1>
          <p className="text-xs text-[#9aa5b4]">
            Lot WIP, 3-Way Packing Quality, Worker Wage Slips, Frozen Labour Variance, Financial Holds & Advance Exposure
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void handleExportCsv()}
            className="h-9 px-3 text-xs bg-[#1b2029] hover:bg-[#232935] border border-[#262d38] rounded flex items-center gap-1.5"
          >
            <Download className="w-3.5 h-3.5 text-emerald-300" />
            <span>Export CSV</span>
          </button>
          <button
            type="button"
            onClick={() => window.print()}
            className="h-9 px-3 text-xs bg-[#1b2029] hover:bg-[#232935] border border-[#262d38] rounded flex items-center gap-1.5"
          >
            <Printer className="w-3.5 h-3.5 text-[#93c5fd]" />
            <span>Print Report</span>
          </button>
        </div>
      </div>

      {/* Print Header (visible only when printing main report) */}
      <div className="hidden print:block border-b border-slate-300 pb-2 mb-3">
        <div className="flex justify-between items-baseline">
          <h2 className="text-base font-bold text-slate-900">{company?.company_name || company?.display_name}</h2>
          <span className="text-xs font-mono text-slate-700">Printed {formatDate(new Date().toISOString())}</span>
        </div>
        <p className="text-xs text-slate-600">Operational Report: {tab.toUpperCase()} · Currency: INR</p>
      </div>

      {/* Top KPI Summary Strip */}
      {recon && (
        <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
          <div className="p-3 bg-[#151921] border border-[#262d38] rounded print-surface">
            <div className="text-[11px] text-[#9aa5b4]">Net Worker Earned</div>
            <div className="mt-1 text-base font-semibold font-mono tabular-nums text-[#e6edf3]">
              {formatCurrency(recon.total_net_earnings)}
            </div>
            <div className="text-[10px] font-mono text-[#9aa5b4]">Penalties: {formatCurrency(recon.total_penalties)}</div>
          </div>
          <div className="p-3 bg-[#151921] border border-[#262d38] rounded print-surface">
            <div className="text-[11px] text-[#9aa5b4]">Active Financial Holds</div>
            <div className="mt-1 text-base font-semibold font-mono tabular-nums text-amber-300">
              {formatCurrency(recon.total_held)}
            </div>
            <div className="text-[10px] font-mono text-[#9aa5b4]">
              {recon.lots_with_holds} lot(s) · {recon.workers_with_holds} worker(s)
            </div>
          </div>
          <div className="p-3 bg-[#151921] border border-[#262d38] rounded print-surface">
            <div className="text-[11px] text-[#9aa5b4]">Net Payable Balance</div>
            <div className="mt-1 text-base font-semibold font-mono tabular-nums text-emerald-300">
              {formatCurrency(recon.total_payable)}
            </div>
            <div className="text-[10px] font-mono text-[#9aa5b4]">Paid: {formatCurrency(recon.total_paid)}</div>
          </div>
          <div className="p-3 bg-[#151921] border border-[#262d38] rounded print-surface">
            <div className="text-[11px] text-[#9aa5b4]">Open Advances</div>
            <div className="mt-1 text-base font-semibold font-mono tabular-nums text-[#93c5fd]">
              {formatCurrency(recon.total_advances_outstanding)}
            </div>
            <div className="text-[10px] font-mono text-[#9aa5b4]">Packer Held: {formatNumber(recon.packer_outstanding_pieces)} pcs</div>
          </div>
          <div className="p-3 bg-[#151921] border border-[#262d38] rounded print-surface">
            <div className="text-[11px] text-[#9aa5b4]">Ledger Tie-Out</div>
            <div className="mt-1 flex items-center gap-1.5 text-xs font-mono">
              {recon.ledger_equation_balanced && recon.invariants.non_packer_piece_balances === 0 ? (
                <>
                  <CheckCircle2 className="w-4 h-4 text-emerald-300 shrink-0" />
                  <span className="text-emerald-300 font-semibold">Balanced (Δ ₹0.00)</span>
                </>
              ) : (
                <>
                  <AlertTriangle className="w-4 h-4 text-red-300 shrink-0" />
                  <span className="text-red-300 font-semibold">Check Diff ({recon.ledger_diff})</span>
                </>
              )}
            </div>
            <div className="text-[10px] font-mono text-[#9aa5b4]">Net = Held + Payable + Paid</div>
          </div>
        </div>
      )}

      {/* Global Filter Bar */}
      <div className="no-print p-3 bg-[#151921] border border-[#262d38] rounded-md space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            <span className="text-[#9aa5b4] mr-1">Date Presets:</span>
            {(
              [
                ['today', 'Today'],
                ['week', 'This Week'],
                ['month', 'This Month'],
                ['all', 'All Time'],
              ] as const
            ).map(([k, lbl]) => (
              <button
                key={k}
                type="button"
                onClick={() => applyPreset(k)}
                className="px-2 py-1 bg-[#0e1116] hover:bg-[#1b2029] border border-[#262d38] rounded text-[#c9d1d9]"
              >
                {lbl}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={() => setFilters({ from: '', to: '', workerId: '', role: '', productGroupId: '', lotId: '' })}
            className="text-[11px] text-[#9aa5b4] hover:text-[#e6edf3] inline-flex items-center gap-1"
          >
            <RotateCcw className="w-3 h-3" /> Reset Filters
          </button>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2">
          <input
            type="date"
            aria-label="Filter from date"
            className={fieldCls}
            value={filters.from}
            onChange={(e) => setFilters({ ...filters, from: e.target.value })}
          />
          <input
            type="date"
            aria-label="Filter to date"
            className={fieldCls}
            value={filters.to}
            onChange={(e) => setFilters({ ...filters, to: e.target.value })}
          />
          <select
            aria-label="Filter by Worker"
            className={fieldCls}
            value={filters.workerId}
            onChange={(e) => setFilters({ ...filters, workerId: e.target.value })}
          >
            <option value="">All Workers</option>
            {workers.map((w) => (
              <option key={w.worker_id} value={w.worker_id}>
                {w.name} ({w.code})
              </option>
            ))}
          </select>
          <select
            aria-label="Filter by Role"
            className={fieldCls}
            value={filters.role}
            onChange={(e) => setFilters({ ...filters, role: e.target.value })}
          >
            <option value="">All Roles</option>
            {(['CUTTER', 'PRINTING_WORKER', 'STITCHER', 'PACKER'] as const).map((r) => (
              <option key={r} value={r}>
                {categoryLabel(r)}
              </option>
            ))}
          </select>
          <select
            aria-label="Filter by Product Group"
            className={fieldCls}
            value={filters.productGroupId}
            onChange={(e) => setFilters({ ...filters, productGroupId: e.target.value })}
          >
            <option value="">All Product Groups</option>
            {groups.map((g) => (
              <option key={g.product_group_id} value={g.product_group_id}>
                {g.name}
              </option>
            ))}
          </select>
          <select
            aria-label="Filter by Lot"
            className={fieldCls}
            value={filters.lotId}
            onChange={(e) => setFilters({ ...filters, lotId: e.target.value })}
          >
            <option value="">All Lots</option>
            {lots.map((l) => (
              <option key={l.lot_id} value={l.lot_id}>
                {l.lot_number} — {l.product_name}
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* 6 Report Navigation Tabs */}
      <div className="no-print flex flex-wrap gap-1 bg-[#151921] border border-[#262d38] rounded p-1 text-xs">
        {(
          [
            ['lot-wip', '1. Lot Pipeline WIP'],
            ['packing-quality', '2. Packing & Quality'],
            ['worker-statement', '3. Worker Statements & Slips'],
            ['labour-variance', '4. Labour Cost & Variance'],
            ['holds', '5. Financial Holds'],
            ['advances', '6. Advance Exposure'],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            onClick={() => setTab(id)}
            className={`px-3 py-1.5 rounded whitespace-nowrap transition-colors ${
              tab === id ? 'bg-[#262d38] text-white font-medium' : 'text-[#9aa5b4] hover:text-[#e6edf3]'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {loading && <div className="py-10 text-xs text-[#9aa5b4]">Calculating authoritative report totals...</div>}

      {/* ================================================================= */}
      {/* REPORT 1: LOT PIPELINE WIP & BOTTLENECK                           */}
      {/* ================================================================= */}
      {!loading && tab === 'lot-wip' && (
        <div className="border border-[#262d38] rounded-md bg-[#151921] overflow-x-auto print-surface">
          <div className="px-4 py-2.5 border-b border-[#262d38] flex flex-wrap justify-between gap-2 text-xs">
            <span className="font-medium text-[#e6edf3]">
              Lot Pipeline WIP ({Number(summary.total_lots ?? 0)} lots · {Number(summary.active_lots ?? 0)} active)
            </span>
            <span className="font-mono text-[#9aa5b4]">
              Planned: {formatNumber(Number(summary.total_planned_pcs ?? 0))} · Accepted:{' '}
              {formatNumber(Number(summary.total_packed_accepted_pcs ?? 0))} · Total Labour:{' '}
              <strong className="text-[#e6edf3]">{formatCurrency(Number(summary.total_labour_cost ?? 0))}</strong>
            </span>
          </div>
          <table className="w-full text-xs">
            <thead className="bg-[#12161d] text-[#9aa5b4] border-b border-[#262d38]">
              <tr>
                <th className="text-left font-medium px-3 py-2.5">Lot · Product</th>
                <th className="text-left font-medium px-3 py-2.5">Cutter</th>
                <th className="text-right font-medium px-3 py-2.5">Planned</th>
                <th className="text-right font-medium px-3 py-2.5">Cut</th>
                <th className="text-right font-medium px-3 py-2.5">Print</th>
                <th className="text-right font-medium px-3 py-2.5">Stitch</th>
                <th className="text-right font-medium px-3 py-2.5">Pack Acc.</th>
                <th className="text-right font-medium px-3 py-2.5">Alt / Packer</th>
                <th className="text-left font-medium px-3 py-2.5">Bottleneck</th>
                <th className="text-right font-medium px-3 py-2.5">Days</th>
                <th className="text-right font-medium px-3 py-2.5">Labour</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#262d38] tabular-nums">
              {rows.map((r) => (
                <tr key={String(r.lot_id)} className="hover:bg-[#1b2029]/60">
                  <td className="px-3 py-2.5">
                    <div className="font-mono font-medium text-[#e6edf3]">{String(r.lot_number)}</div>
                    <div className="text-[11px] text-[#9aa5b4]">{String(r.product_name)}</div>
                  </td>
                  <td className="px-3 py-2.5 text-[#c9d1d9]">{String(r.cutter_name)}</td>
                  <td className="px-3 py-2.5 text-right font-mono">{formatNumber(Number(r.planned_qty))}</td>
                  <td className="px-3 py-2.5 text-right font-mono">{formatNumber(Number(r.cutting_qty))}</td>
                  <td className="px-3 py-2.5 text-right font-mono text-[#9aa5b4]">
                    {r.printing_applicable ? formatNumber(Number(r.printing_qty)) : 'N/A'}
                  </td>
                  <td className="px-3 py-2.5 text-right font-mono">{formatNumber(Number(r.stitching_qty))}</td>
                  <td className="px-3 py-2.5 text-right font-mono text-emerald-300">
                    {formatNumber(Number(r.packing_accepted_qty))}
                  </td>
                  <td className="px-3 py-2.5 text-right font-mono text-amber-300">
                    {Number(r.open_alteration_qty)} / {Number(r.packer_outstanding)}
                  </td>
                  <td className="px-3 py-2.5 text-[11px]">
                    <span className={r.bottleneck === 'Completed' ? 'text-emerald-300' : 'text-amber-300'}>
                      {String(r.bottleneck)}
                    </span>
                  </td>
                  <td className="px-3 py-2.5 text-right font-mono text-[#9aa5b4]">{Number(r.days_open)}d</td>
                  <td className="px-3 py-2.5 text-right font-mono font-medium">{formatCurrency(Number(r.labour_cost))}</td>
                </tr>
              ))}
              {rows.length === 0 && (
                <tr>
                  <td colSpan={11} className="px-4 py-8 text-center text-[#9aa5b4]">
                    No lots match the active filters.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}

      {/* ================================================================= */}
      {/* REPORT 2: PACKING QUALITY, ALTERATION & DEFECT SCORECARD          */}
      {/* ================================================================= */}
      {!loading && tab === 'packing-quality' && (
        <div className="space-y-4">
          <div className="p-3 bg-[#151921] border border-[#262d38] rounded flex flex-wrap items-center justify-between gap-3 text-xs print-surface">
            <div className="flex flex-wrap items-center gap-4 font-mono">
              <span>Input: <strong>{formatNumber(Number(summary.total_input ?? 0))}</strong></span>
              <span className="text-emerald-300">Accepted: {formatNumber(Number(summary.total_accepted ?? 0))}</span>
              <span className="text-amber-300">
                Alteration: {formatNumber(Number(summary.total_alteration ?? 0))} ({Number(summary.alteration_pct ?? 0)}%)
              </span>
              <span className="text-red-300">
                Defective: {formatNumber(Number(summary.total_defective ?? 0))} ({Number(summary.defect_pct ?? 0)}%)
              </span>
              <span>Penalties: {formatCurrency(Number(summary.total_defect_penalty ?? 0))}</span>
            </div>
            <span className={`font-mono text-[11px] ${summary.split_balanced ? 'text-emerald-300' : 'text-red-300'}`}>
              {summary.split_balanced ? 'Input === Accepted + Alt + Defective ✓' : 'Split Imbalance Detected'}
            </span>
          </div>

          <div className="border border-[#262d38] rounded-md bg-[#151921] overflow-x-auto print-surface">
            <table className="w-full text-xs">
              <thead className="bg-[#12161d] text-[#9aa5b4] border-b border-[#262d38]">
                <tr>
                  <th className="text-left font-medium px-3 py-2.5">Date · Lot</th>
                  <th className="text-left font-medium px-3 py-2.5">Packer</th>
                  <th className="text-left font-medium px-3 py-2.5">Orig. Stitcher</th>
                  <th className="text-right font-medium px-3 py-2.5">Input</th>
                  <th className="text-right font-medium px-3 py-2.5">Accepted</th>
                  <th className="text-right font-medium px-3 py-2.5">Alt (%)</th>
                  <th className="text-right font-medium px-3 py-2.5">Defect (%)</th>
                  <th className="text-left font-medium px-3 py-2.5">Reasons</th>
                  <th className="text-right font-medium px-3 py-2.5">Penalty</th>
                  <th className="text-right font-medium px-3 py-2.5">Packer Wage</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#262d38] tabular-nums">
                {rows.map((r) => (
                  <tr key={String(r.split_id)} className="hover:bg-[#1b2029]/60">
                    <td className="px-3 py-2.5">
                      <div className="font-mono text-[#e6edf3]">{String(r.lot_number)} · {String(r.size_code)}</div>
                      <div className="text-[10px] text-[#9aa5b4]">{formatDate(String(r.date))}</div>
                    </td>
                    <td className="px-3 py-2.5">{String(r.packer_name)}</td>
                    <td className="px-3 py-2.5 text-[#9aa5b4]">{String(r.stitcher_name)}</td>
                    <td className="px-3 py-2.5 text-right font-mono">{formatNumber(Number(r.input_qty))}</td>
                    <td className="px-3 py-2.5 text-right font-mono text-emerald-300">{formatNumber(Number(r.accepted_qty))}</td>
                    <td className={`px-3 py-2.5 text-right font-mono ${r.high_alt_flag ? 'text-amber-300 font-semibold' : ''}`}>
                      {Number(r.alteration_qty)} ({Number(r.alteration_pct)}%)
                    </td>
                    <td className={`px-3 py-2.5 text-right font-mono ${r.high_defect_flag ? 'text-red-300 font-semibold' : ''}`}>
                      {Number(r.defective_qty)} ({Number(r.defect_pct)}%)
                    </td>
                    <td className="px-3 py-2.5 text-[11px] text-[#9aa5b4]">
                      {[r.alteration_reason, r.defect_reason].filter(Boolean).join(' · ') || '—'}
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono text-red-300">
                      {formatCurrency(Number(r.defect_penalty_amount))}
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono">{formatCurrency(Number(r.packer_wage))}</td>
                  </tr>
                ))}
                {rows.length === 0 && (
                  <tr>
                    <td colSpan={10} className="px-4 py-8 text-center text-[#9aa5b4]">No packing split entries recorded.</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ================================================================= */}
      {/* REPORT 3: WORKER STATEMENT, PAY SLIP & PAYOUT REGISTER            */}
      {/* ================================================================= */}
      {!loading && tab === 'worker-statement' && (
        <div className="space-y-3">
          <div className="no-print flex flex-wrap items-center justify-between gap-2 p-3 bg-[#151921] border border-[#262d38] rounded text-xs">
            <div className="font-mono">
              Net Earned: <strong>{formatCurrency(Number(summary.total_net_earned ?? 0))}</strong> = Held:{' '}
              <span className="text-amber-300">{formatCurrency(Number(summary.total_effective_held ?? 0))}</span> + Payable:{' '}
              <span className="text-emerald-300">{formatCurrency(Number(summary.total_payable ?? 0))}</span> + Paid:{' '}
              <span>{formatCurrency(Number(summary.total_paid ?? 0))}</span>
            </div>
            <button
              type="button"
              onClick={() => setBulkRegisterOpen(true)}
              className="h-8 px-3 bg-[#2563eb] hover:bg-[#1d4ed8] text-white rounded flex items-center gap-1.5"
            >
              <FileSpreadsheet className="w-3.5 h-3.5" />
              <span>Print Payroll Payout Register</span>
            </button>
          </div>

          <div className="border border-[#262d38] rounded-md bg-[#151921] overflow-x-auto print-surface">
            <table className="w-full text-xs">
              <thead className="bg-[#12161d] text-[#9aa5b4] border-b border-[#262d38]">
                <tr>
                  <th className="text-left font-medium px-3 py-2.5">Worker</th>
                  <th className="text-right font-medium px-3 py-2.5">Pcs</th>
                  <th className="text-right font-medium px-3 py-2.5">Gross</th>
                  <th className="text-right font-medium px-3 py-2.5">Penalties</th>
                  <th className="text-right font-medium px-3 py-2.5">Net Earned</th>
                  <th className="text-right font-medium px-3 py-2.5">Eff. Held</th>
                  <th className="text-right font-medium px-3 py-2.5">Payable</th>
                  <th className="text-right font-medium px-3 py-2.5">Settled</th>
                  <th className="text-right font-medium px-3 py-2.5">Open Adv.</th>
                  <th className="no-print text-right font-medium px-3 py-2.5">Pay Slip</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#262d38] tabular-nums">
                {(rows as unknown as WorkerStatementRow[]).map((w) => (
                  <tr key={w.worker_id} className="hover:bg-[#1b2029]/60">
                    <td className="px-3 py-2.5">
                      <div className="font-medium text-[#e6edf3]">{w.worker_name}</div>
                      <div className="text-[11px] font-mono text-[#9aa5b4]">
                        {w.worker_code} · {categoryLabel(w.primary_category)}
                      </div>
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono">{formatNumber(w.total_pcs)}</td>
                    <td className="px-3 py-2.5 text-right font-mono">{formatCurrency(w.gross_earned)}</td>
                    <td className="px-3 py-2.5 text-right font-mono text-red-300">{formatCurrency(w.penalties)}</td>
                    <td className="px-3 py-2.5 text-right font-mono font-medium">{formatCurrency(w.net_earned)}</td>
                    <td className="px-3 py-2.5 text-right font-mono text-amber-300">{formatCurrency(w.effective_held)}</td>
                    <td className="px-3 py-2.5 text-right font-mono text-emerald-300 font-semibold">
                      {formatCurrency(w.payable_balance)}
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono">{formatCurrency(w.settled_total)}</td>
                    <td className="px-3 py-2.5 text-right font-mono text-[#93c5fd]">{formatCurrency(w.open_advance_balance)}</td>
                    <td className="no-print px-3 py-2.5 text-right">
                      <button
                        type="button"
                        onClick={() => setPaySlipWorker(w)}
                        className="px-2.5 py-1 bg-[#1b2029] hover:bg-[#232935] border border-[#262d38] rounded text-[11px] text-[#93c5fd]"
                      >
                        Pay Slip (A4)
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ================================================================= */}
      {/* REPORT 4: PRODUCT & GROUP LABOUR COST VARIANCE (EXPANDABLE)       */}
      {/* ================================================================= */}
      {!loading && tab === 'labour-variance' && (
        <div className="space-y-3">
          <div className="p-3 bg-[#151921] border border-[#262d38] rounded flex flex-wrap justify-between gap-2 text-xs print-surface">
            <span className="font-mono">
              Total Labour Cost: <strong>{formatCurrency(Number(summary.total_labour_cost ?? 0))}</strong> (Rework/Alt:{' '}
              <span className="text-amber-300">{formatCurrency(Number(summary.total_rework_cost ?? 0))}</span>)
            </span>
            <span className="font-mono text-emerald-300">
              {summary.tie_out_balanced ? 'SUM(Lot Labour) === SUM(Worker Earned) ✓' : 'Filtered View'}
            </span>
          </div>

          <div className="border border-[#262d38] rounded-md bg-[#151921] overflow-x-auto print-surface">
            <table className="w-full text-xs">
              <thead className="bg-[#12161d] text-[#9aa5b4] border-b border-[#262d38]">
                <tr>
                  <th className="text-left font-medium px-3 py-2.5">Product · Group</th>
                  <th className="text-right font-medium px-3 py-2.5">Lots / Pcs</th>
                  <th className="text-right font-medium px-3 py-2.5">Group Base /doz</th>
                  <th className="text-right font-medium px-3 py-2.5">Frozen Snap /doz</th>
                  <th className="text-right font-medium px-3 py-2.5">Delta Var.</th>
                  <th className="text-right font-medium px-3 py-2.5">Rework Cost</th>
                  <th className="text-right font-medium px-3 py-2.5">Total Labour</th>
                  <th className="text-right font-medium px-3 py-2.5">Actual /doz ( /pc )</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#262d38] tabular-nums">
                {(rows as unknown as VarianceRow[]).map((p) => {
                  const open = Boolean(expandedProducts[p.product_id]);
                  return (
                    <React.Fragment key={p.product_id}>
                      <tr className="hover:bg-[#1b2029]/60">
                        <td className="px-3 py-2.5">
                          <button
                            type="button"
                            onClick={() => setExpandedProducts((m) => ({ ...m, [p.product_id]: !open }))}
                            className="flex items-center gap-1.5 text-left"
                          >
                            {open ? <ChevronDown className="w-3.5 h-3.5 text-[#93c5fd]" /> : <ChevronRight className="w-3.5 h-3.5 text-[#9aa5b4]" />}
                            <div>
                              <div className="font-medium text-[#e6edf3]">
                                {p.name} <span className="font-mono text-[#9aa5b4]">({p.sku})</span>
                              </div>
                              <div className="text-[10px] text-[#9aa5b4]">{p.product_group_name}</div>
                            </div>
                          </button>
                        </td>
                        <td className="px-3 py-2.5 text-right font-mono">
                          {p.lot_count} · {formatNumber(p.total_pieces)}
                        </td>
                        <td className="px-3 py-2.5 text-right font-mono">{formatCurrency(p.group_baseline_per_doz)}</td>
                        <td className="px-3 py-2.5 text-right font-mono">
                          {formatCurrency(p.snapshot_per_doz)}
                          {p.has_per_lot_stage && (
                            <div className="text-[10px] text-amber-300 font-sans" title="Excludes lump-sum PER_LOT stage(s) from /doz average">
                              excl. per-lot
                            </div>
                          )}
                        </td>
                        <td className={`px-3 py-2.5 text-right font-mono ${p.variance_per_doz > 0 ? 'text-amber-300' : 'text-emerald-300'}`}>
                          {p.variance_per_doz >= 0 ? `+${formatCurrency(p.variance_per_doz)}` : formatCurrency(p.variance_per_doz)}
                        </td>
                        <td className="px-3 py-2.5 text-right font-mono text-amber-300">{formatCurrency(p.rework_alt_cost)}</td>
                        <td className="px-3 py-2.5 text-right font-mono font-semibold">{formatCurrency(p.total_labour_cost)}</td>
                        <td className="px-3 py-2.5 text-right font-mono">
                          {formatCurrency(p.effective_actual_per_doz)} <span className="text-[#9aa5b4]">({formatCurrency(p.effective_actual_per_pc)})</span>
                        </td>
                      </tr>
                      {open && (
                        <tr>
                          <td colSpan={8} className="bg-[#0e1116] px-6 py-3 space-y-2">
                            <div className="text-[11px] font-medium text-[#93c5fd]">Stage Breakdown & Lot Snapshots</div>
                            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                              <div className="border border-[#262d38] rounded overflow-hidden">
                                <table className="w-full text-[11px]">
                                  <thead className="bg-[#151921] text-[#9aa5b4]">
                                    <tr>
                                      <th className="text-left px-2.5 py-1.5">Stage</th>
                                      <th className="text-right px-2.5 py-1.5">Base/doz</th>
                                      <th className="text-right px-2.5 py-1.5">Snap/doz</th>
                                      <th className="text-right px-2.5 py-1.5">Stage Cost</th>
                                      <th className="text-right px-2.5 py-1.5">Alt Cost</th>
                                    </tr>
                                  </thead>
                                  <tbody className="divide-y divide-[#262d38] font-mono">
                                    {p.stages.map((sb) => (
                                      <tr key={sb.stage}>
                                        <td className="px-2.5 py-1.5 font-sans">{stageLabel(sb.stage)}</td>
                                        <td className="px-2.5 py-1.5 text-right">{formatCurrency(sb.group_baseline_per_doz)}</td>
                                        <td className="px-2.5 py-1.5 text-right">{formatCurrency(sb.snapshot_per_doz)}</td>
                                        <td className="px-2.5 py-1.5 text-right">{formatCurrency(sb.stage_labour_cost)}</td>
                                        <td className="px-2.5 py-1.5 text-right text-amber-300">{formatCurrency(sb.rework_alt_cost)}</td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              </div>
                              <div className="border border-[#262d38] rounded overflow-hidden">
                                <table className="w-full text-[11px]">
                                  <thead className="bg-[#151921] text-[#9aa5b4]">
                                    <tr>
                                      <th className="text-left px-2.5 py-1.5">Lot</th>
                                      <th className="text-right px-2.5 py-1.5">Planned</th>
                                      <th className="text-right px-2.5 py-1.5">Snap/doz</th>
                                      <th className="text-right px-2.5 py-1.5">Total Cost</th>
                                    </tr>
                                  </thead>
                                  <tbody className="divide-y divide-[#262d38] font-mono">
                                    {p.lots.map((lt) => (
                                      <tr key={lt.lot_id}>
                                        <td className="px-2.5 py-1.5">{lt.lot_number}</td>
                                        <td className="px-2.5 py-1.5 text-right">{lt.planned_qty}</td>
                                        <td className="px-2.5 py-1.5 text-right">{formatCurrency(lt.snapshot_per_doz)}</td>
                                        <td className="px-2.5 py-1.5 text-right">{formatCurrency(lt.total_labour_cost)}</td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              </div>
                            </div>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ================================================================= */}
      {/* REPORT 5: ACTIVE FINANCIAL HOLD & RELEASE BLOCKER REGISTER        */}
      {/* ================================================================= */}
      {!loading && tab === 'holds' && (
        <div className="space-y-3">
          <div className="p-3 bg-[#151921] border border-[#262d38] rounded flex flex-wrap justify-between gap-2 text-xs font-mono print-surface">
            <span>
              Active Holds: <strong>{Number(summary.active_holds ?? 0)}</strong> · Effective Held:{' '}
              <strong className="text-amber-300">{formatCurrency(Number(summary.total_effective_held ?? 0))}</strong>
            </span>
            <span className="text-emerald-300">
              Non-Double-Counting Savings (MAX rule): {formatCurrency(Number(summary.overlapping_savings ?? 0))}
            </span>
          </div>
          <div className="border border-[#262d38] rounded-md bg-[#151921] overflow-x-auto print-surface">
            <table className="w-full text-xs">
              <thead className="bg-[#12161d] text-[#9aa5b4] border-b border-[#262d38]">
                <tr>
                  <th className="text-left font-medium px-3 py-2.5">Lot · Worker</th>
                  <th className="text-left font-medium px-3 py-2.5">Stage · Scope</th>
                  <th className="text-right font-medium px-3 py-2.5">Unresolved Pcs</th>
                  <th className="text-right font-medium px-3 py-2.5">Per-Piece Hold</th>
                  <th className="text-right font-medium px-3 py-2.5">Per-Lot Hold</th>
                  <th className="text-right font-medium px-3 py-2.5">Effective MAX Held</th>
                  <th className="text-left font-medium px-3 py-2.5">Blocker & Release Condition</th>
                  <th className="text-left font-medium px-3 py-2.5">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#262d38] tabular-nums">
                {rows.map((h) => (
                  <tr key={String(h.hold_id)} className="hover:bg-[#1b2029]/60">
                    <td className="px-3 py-2.5">
                      <div className="font-mono text-[#e6edf3]">{String(h.lot_number)}</div>
                      <div className="text-[11px] text-[#9aa5b4]">{String(h.worker_name)}</div>
                    </td>
                    <td className="px-3 py-2.5">
                      <div>{stageLabel(String(h.stage))}</div>
                      <div className="text-[10px] font-mono text-[#93c5fd]">{String(h.applied_scope)}</div>
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono">{Number(h.unresolved_qty)}</td>
                    <td className="px-3 py-2.5 text-right font-mono">{formatCurrency(Number(h.per_piece_held))}</td>
                    <td className="px-3 py-2.5 text-right font-mono">{formatCurrency(Number(h.per_lot_held))}</td>
                    <td className="px-3 py-2.5 text-right font-mono font-semibold text-amber-300">
                      {formatCurrency(Number(h.effective_held))}
                    </td>
                    <td className="px-3 py-2.5 text-[11px] text-[#9aa5b4]">
                      <div>{String(h.blocker_reason)}</div>
                      <div className="text-[#c9d1d9]">{String(h.release_condition)}</div>
                    </td>
                    <td className="px-3 py-2.5 font-mono text-[11px]">
                      <span className={h.status === 'RELEASED' ? 'text-emerald-300' : 'text-amber-300'}>
                        {String(h.status)}
                      </span>
                    </td>
                  </tr>
                ))}
                {rows.length === 0 && (
                  <tr>
                    <td colSpan={8} className="px-4 py-8 text-center text-[#9aa5b4]">No financial holds match filters.</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ================================================================= */}
      {/* REPORT 6: WORKER ADVANCE AGING & RECOVERY EXPOSURE                */}
      {/* ================================================================= */}
      {!loading && tab === 'advances' && (
        <div className="space-y-3">
          <div className="p-3 bg-[#151921] border border-[#262d38] rounded flex flex-wrap justify-between gap-2 text-xs font-mono print-surface">
            <span>
              Total Open Advances: <strong className="text-[#93c5fd]">{formatCurrency(Number(summary.total_open_balance ?? 0))}</strong>
            </span>
            <span>
              Company Max Recovery Cap: <strong>{Number(summary.max_recovery_pct ?? 50)}%</strong> · Max Recoverable Now:{' '}
              <strong className="text-emerald-300">{formatCurrency(Number(summary.total_max_recoverable_now ?? 0))}</strong>
            </span>
          </div>
          <div className="border border-[#262d38] rounded-md bg-[#151921] overflow-x-auto print-surface">
            <table className="w-full text-xs">
              <thead className="bg-[#12161d] text-[#9aa5b4] border-b border-[#262d38]">
                <tr>
                  <th className="text-left font-medium px-3 py-2.5">Worker</th>
                  <th className="text-right font-medium px-3 py-2.5">Issued</th>
                  <th className="text-right font-medium px-3 py-2.5">Recovered</th>
                  <th className="text-right font-medium px-3 py-2.5">Open Balance</th>
                  <th className="text-right font-medium px-3 py-2.5">Current Payable</th>
                  <th className="text-right font-medium px-3 py-2.5">Max Recoverable</th>
                  <th className="text-right font-medium px-3 py-2.5">Net Cash After Cap</th>
                  <th className="text-right font-medium px-3 py-2.5">Days Open</th>
                  <th className="text-left font-medium px-3 py-2.5">Exposure</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#262d38] tabular-nums">
                {rows.map((a) => (
                  <tr key={String(a.worker_id)} className="hover:bg-[#1b2029]/60">
                    <td className="px-3 py-2.5">
                      <div className="font-medium text-[#e6edf3]">{String(a.worker_name)}</div>
                      <div className="text-[11px] font-mono text-[#9aa5b4]">
                        {String(a.worker_code)} · {categoryLabel(String(a.primary_category))}
                      </div>
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono">{formatCurrency(Number(a.total_issued))}</td>
                    <td className="px-3 py-2.5 text-right font-mono">{formatCurrency(Number(a.total_recovered))}</td>
                    <td className="px-3 py-2.5 text-right font-mono font-semibold text-[#93c5fd]">
                      {formatCurrency(Number(a.open_balance))}
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono">{formatCurrency(Number(a.current_payable))}</td>
                    <td className="px-3 py-2.5 text-right font-mono text-emerald-300">
                      {formatCurrency(Number(a.max_recoverable_now))}
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono">{formatCurrency(Number(a.net_cash_after_cap))}</td>
                    <td className="px-3 py-2.5 text-right font-mono">{Number(a.days_open)}d</td>
                    <td className="px-3 py-2.5 font-mono text-[11px]">
                      {a.high_exposure ? (
                        <span className="text-red-300 font-semibold">High Exposure</span>
                      ) : (
                        <span className="text-emerald-300">Covered</span>
                      )}
                    </td>
                  </tr>
                ))}
                {rows.length === 0 && (
                  <tr>
                    <td colSpan={9} className="px-4 py-8 text-center text-[#9aa5b4]">No worker advances recorded.</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Individual A4 Worker Pay Slip Modal */}
      <Modal
        open={Boolean(paySlipWorker)}
        onClose={() => setPaySlipWorker(null)}
        title={`Worker Wage Statement & Pay Slip — ${paySlipWorker?.worker_name ?? ''}`}
        subtitle={`${company?.company_name ?? ''} · Code: ${paySlipWorker?.worker_code ?? ''}`}
        maxWidth="max-w-3xl"
        printFriendly
      >
        {paySlipWorker && (
          <div className="space-y-4 text-xs print-surface">
            <div className="flex justify-between items-center border-b border-[#262d38] pb-3">
              <div>
                <div className="font-semibold text-sm">{paySlipWorker.worker_name}</div>
                <div className="text-[11px] font-mono text-[#9aa5b4]">
                  {paySlipWorker.worker_code} · {categoryLabel(paySlipWorker.primary_category)}
                </div>
              </div>
              <button
                type="button"
                onClick={() => window.print()}
                className="no-print h-8 px-3 bg-[#2563eb] text-white rounded inline-flex items-center gap-1.5"
              >
                <Printer className="w-3.5 h-3.5" />
                <span>Print A4 Pay Slip</span>
              </button>
            </div>

            <div className="grid grid-cols-3 sm:grid-cols-6 gap-2 p-3 bg-[#0e1116] border border-[#262d38] rounded font-mono text-[11px]">
              <div><div className="text-[#9aa5b4]">Gross</div><div>{formatCurrency(paySlipWorker.gross_earned)}</div></div>
              <div><div className="text-[#9aa5b4]">Penalties</div><div className="text-red-300">{formatCurrency(paySlipWorker.penalties)}</div></div>
              <div><div className="text-[#9aa5b4]">Held</div><div className="text-amber-300">{formatCurrency(paySlipWorker.effective_held)}</div></div>
              <div><div className="text-[#9aa5b4]">Payable</div><div className="text-emerald-300 font-semibold">{formatCurrency(paySlipWorker.payable_balance)}</div></div>
              <div><div className="text-[#9aa5b4]">Adv. Rec.</div><div>{formatCurrency(paySlipWorker.advance_recovered)}</div></div>
              <div><div className="text-[#9aa5b4]">Net Paid</div><div>{formatCurrency(paySlipWorker.net_cash_paid)}</div></div>
            </div>

            <div className="border border-[#262d38] rounded overflow-x-auto">
              <table className="w-full text-[11px]">
                <thead className="bg-[#12161d] text-[#9aa5b4] border-b border-[#262d38]">
                  <tr>
                    <th className="text-left px-2.5 py-2">Lot · Product</th>
                    <th className="text-left px-2.5 py-2">Stage</th>
                    <th className="text-right px-2.5 py-2">Qty</th>
                    <th className="text-right px-2.5 py-2">Rate</th>
                    <th className="text-right px-2.5 py-2">Net</th>
                    <th className="text-right px-2.5 py-2">Held</th>
                    <th className="text-right px-2.5 py-2">Payable</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#262d38] font-mono">
                  {paySlipWorker.lines.map((ln) => (
                    <tr key={ln.earning_id}>
                      <td className="px-2.5 py-1.5 font-sans">
                        <span className="font-mono">{ln.lot_number}</span> · {ln.product_name}
                      </td>
                      <td className="px-2.5 py-1.5 font-sans">{stageLabel(ln.stage)}</td>
                      <td className="px-2.5 py-1.5 text-right">{ln.qty}</td>
                      <td className="px-2.5 py-1.5 text-right">{formatCurrency(ln.rate_snapshot)}</td>
                      <td className="px-2.5 py-1.5 text-right">{formatCurrency(ln.net_amount)}</td>
                      <td className="px-2.5 py-1.5 text-right text-amber-300">{formatCurrency(ln.effective_held)}</td>
                      <td className="px-2.5 py-1.5 text-right text-emerald-300">{formatCurrency(ln.payable_amount)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </Modal>

      {/* Bulk Payroll Payout Register Modal */}
      <Modal
        open={bulkRegisterOpen}
        onClose={() => setBulkRegisterOpen(false)}
        title="Bulk Payroll Payout Register"
        subtitle={`${company?.company_name ?? ''} · Worker Signature & Settlement Sheet`}
        maxWidth="max-w-4xl"
        printFriendly
      >
        <div className="space-y-3 text-xs print-surface">
          <div className="flex justify-end no-print">
            <button
              type="button"
              onClick={() => window.print()}
              className="h-8 px-3 bg-[#2563eb] text-white rounded inline-flex items-center gap-1.5"
            >
              <Printer className="w-3.5 h-3.5" />
              <span>Print Register</span>
            </button>
          </div>
          <div className="border border-[#262d38] rounded overflow-x-auto">
            <table className="w-full text-[11px]">
              <thead className="bg-[#12161d] text-[#9aa5b4] border-b border-[#262d38]">
                <tr>
                  <th className="text-left px-3 py-2">Worker</th>
                  <th className="text-right px-3 py-2">Net Earned</th>
                  <th className="text-right px-3 py-2">Held</th>
                  <th className="text-right px-3 py-2">Payable</th>
                  <th className="text-right px-3 py-2">Open Advance</th>
                  <th className="text-center px-3 py-2">Signature</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#262d38] font-mono">
                {(rows as unknown as WorkerStatementRow[]).map((w) => (
                  <tr key={w.worker_id}>
                    <td className="px-3 py-2 font-sans">
                      {w.worker_name} <span className="font-mono text-[#9aa5b4]">({w.worker_code})</span>
                    </td>
                    <td className="px-3 py-2 text-right">{formatCurrency(w.net_earned)}</td>
                    <td className="px-3 py-2 text-right">{formatCurrency(w.effective_held)}</td>
                    <td className="px-3 py-2 text-right font-semibold">{formatCurrency(w.payable_balance)}</td>
                    <td className="px-3 py-2 text-right">{formatCurrency(w.open_advance_balance)}</td>
                    <td className="px-3 py-2 text-center text-[#6b7685]">____________________</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </Modal>
    </div>
  );
}
