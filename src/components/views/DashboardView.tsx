import React, { useEffect, useState } from 'react';
import { ArrowRight, CheckCircle2, Circle, Layers, Plus, RefreshCw } from 'lucide-react';
import { useNexusStore } from '../../hooks/useNexusStore';
import { apiRequest, getCachedApi } from '../../lib/api';
import { formatCurrency, formatNumber } from '../../lib/validation';

interface DashboardData {
  metrics: {
    total_gross_earnings: number;
    total_net_earnings: number;
    total_held: number;
    total_payable: number;
    total_paid: number;
    outstanding_worker_liability: number;
    ledger_equation_balanced: boolean;
    total_advances_outstanding: number;
    packer_outstanding_pieces: number;
    packers_with_balance: number;
    lots_with_holds: number;
    workers_with_holds: number;
    active_lots: number;
    total_lots: number;
    products_count: number;
    workers_count: number;
    pending_alteration_pieces: number;
    invariants: { non_packer_piece_balances: number; non_stitcher_alterations: number };
  };
  hold_settings: { per_piece_hold_enabled: number; per_lot_hold_enabled: number; hold_effective_date: string };
  recent_lots: Array<{
    lot_id: string;
    lot_number: string;
    product_name: string;
    cutter_name: string | null;
    status: string;
    planned_qty: number;
    total_pieces: number;
    total_dozens: number;
    packer_outstanding: number;
    held_amount: number;
  }>;
}

export function DashboardView() {
  const { session, companyEpoch, setActiveView, setWizardOpen, navigateTo, notify } = useNexusStore();
  const [data, setData] = useState<DashboardData | null>(() => getCachedApi<DashboardData>('/dashboard'));
  const [loading, setLoading] = useState(() => !getCachedApi<DashboardData>('/dashboard'));
  const [refreshing, setRefreshing] = useState(false);

  const loadDashboard = (fresh = false) => {
    if (!session?.active_company) return;
    if (fresh) setRefreshing(true);
    apiRequest<DashboardData>('/dashboard', { fresh })
      .then(setData)
      .catch((err) => notify('error', err instanceof Error ? err.message : 'Failed to load dashboard metrics'))
      .finally(() => {
        setLoading(false);
        setRefreshing(false);
      });
  };

  useEffect(() => {
    if (!session?.active_company) return;
    const cached = getCachedApi<DashboardData>('/dashboard');
    if (cached) {
      setData(cached);
      setLoading(false);
    } else {
      setLoading(true);
    }
    loadDashboard(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.active_company?.company_id, companyEpoch]);

  if (!session?.active_company) {
    return (
      <div className="py-20 text-center max-w-md mx-auto">
        <h1 className="text-xl font-semibold text-[#e6edf3]">No Active Company Linked</h1>
        <p className="mt-2 text-xs text-[#9aa5b4]">
          You do not currently have access to an active company workspace.
        </p>
        <button
          type="button"
          onClick={() => setWizardOpen(true)}
          className="mt-5 px-4 py-2 text-xs font-medium text-white bg-[#2563eb] hover:bg-[#1d4ed8] rounded"
        >
          Create New Company
        </button>
      </div>
    );
  }

  if (loading || !data) {
    return (
      <div className="space-y-6 animate-pulse" aria-busy="true" aria-label="Loading dashboard">
        <div className="border-b border-[#262d38] pb-4 flex justify-between gap-4">
          <div className="space-y-2">
            <div className="h-6 w-48 rounded bg-[#1b2029]" />
            <div className="h-3.5 w-72 rounded bg-[#1b2029]" />
          </div>
          <div className="h-9 w-40 rounded bg-[#1b2029]" />
        </div>
        <div className="grid grid-cols-2 lg:grid-cols-5 border border-[#262d38] rounded-md bg-[#151921] divide-y lg:divide-y-0 lg:divide-x divide-[#262d38]">
          {Array.from({ length: 5 }).map((_, i) => (
            <div key={i} className="p-4 space-y-2">
              <div className="h-3 w-24 rounded bg-[#1b2029]" />
              <div className="h-6 w-28 rounded bg-[#1b2029]" />
              <div className="h-3 w-32 rounded bg-[#1b2029]" />
            </div>
          ))}
        </div>
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          {Array.from({ length: 3 }).map((_, i) => (
            <div key={i} className="h-28 rounded-md bg-[#151921] border border-[#262d38]" />
          ))}
        </div>
      </div>
    );
  }

  const m = data.metrics;
  const company = session.active_company;
  const invariantsPass =
    m.ledger_equation_balanced &&
    m.invariants.non_packer_piece_balances === 0 &&
    m.invariants.non_stitcher_alterations === 0;
  const showSetupChecklist = m.products_count === 0 || m.workers_count === 0 || m.total_lots === 0;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[#262d38] pb-4">
        <div>
          <h1 className="text-xl font-semibold text-[#e6edf3] tracking-tight">{company.display_name}</h1>
          <p className="mt-1 text-xs text-[#9aa5b4]">
            <span className="font-mono">{company.company_short_code}</span> · {company.business_type} · {company.location} · Role:{' '}
            <span className="text-[#e6edf3] font-mono">{company.role}</span>
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => loadDashboard(true)}
            disabled={refreshing}
            aria-label="Refresh dashboard"
            className="h-9 px-2.5 text-xs text-[#9aa5b4] hover:text-[#e6edf3] bg-[#151921] hover:bg-[#1b2029] border border-[#262d38] rounded inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            <span className="hidden sm:inline">Refresh</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveView('production')}
            className="h-9 px-3 text-xs text-[#e6edf3] bg-[#1b2029] hover:bg-[#222834] border border-[#262d38] rounded inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
          >
            <Layers className="w-3.5 h-3.5 text-[#93c5fd]" />
            <span>Log Production</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveView('lots')}
            className="h-9 px-3 text-xs font-medium text-white bg-[#2563eb] hover:bg-[#1d4ed8] rounded inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Manage Lots</span>
          </button>
        </div>
      </div>

      {/* Zero-State Setup Guide for new companies */}
      {showSetupChecklist && (
        <section className="p-4 bg-[#151921] border border-[#262d38] rounded-md space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-xs font-medium text-[#e6edf3]">Workspace Setup Checklist</h2>
            <span className="text-[11px] font-mono text-[#9aa5b4]">
              {[m.products_count > 0, m.workers_count > 0, m.total_lots > 0].filter(Boolean).length}/3 complete
            </span>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5 text-xs">
            {[
              {
                done: m.products_count > 0,
                label: 'Add Products & Stage Rates',
                desc: 'Define size groups and cutting/stitching/pressing/packing rates.',
                onClick: () => navigateTo({ view: 'masters', subTab: 'products' }),
              },
              {
                done: m.workers_count > 0,
                label: 'Add Workers & Roles',
                desc: 'Set Cutter ranges, Stitchers, Pressers, and Packers.',
                onClick: () => navigateTo({ view: 'masters', subTab: 'workers' }),
              },
              {
                done: m.total_lots > 0,
                label: 'Create First Production Lot',
                desc: 'Snapshot rates and begin logging 4-stage floor output.',
                onClick: () => setActiveView('lots'),
              },
            ].map((step) => (
              <button
                key={step.label}
                type="button"
                onClick={step.onClick}
                className="p-3 text-left rounded border border-[#262d38] bg-[#0e1116] hover:bg-[#1b2029] transition-colors flex items-start gap-2.5"
              >
                {step.done ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-300 shrink-0 mt-0.5" />
                ) : (
                  <Circle className="w-4 h-4 text-[#6b7685] shrink-0 mt-0.5" />
                )}
                <span className="min-w-0 flex-1">
                  <span className={`block font-medium ${step.done ? 'text-[#9aa5b4] line-through' : 'text-[#e6edf3]'}`}>
                    {step.label}
                  </span>
                  <span className="mt-0.5 block text-[11px] text-[#9aa5b4] leading-snug">{step.desc}</span>
                </span>
              </button>
            ))}
          </div>
        </section>
      )}

      {/* Financial Payroll Balances — clickable KPI tiles */}
      <section>
        <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
          <h2 className="text-xs font-medium text-[#9aa5b4]">Financial Payroll Balances (Cumulative)</h2>
          <div className="flex items-center gap-3 text-[11px] text-[#9aa5b4]">
            <span>
              Per-Piece Hold:{' '}
              <strong className={data.hold_settings.per_piece_hold_enabled ? 'text-amber-300' : 'text-[#e6edf3]'}>
                {data.hold_settings.per_piece_hold_enabled ? 'ON' : 'OFF'}
              </strong>
            </span>
            <span aria-hidden="true">·</span>
            <span>
              Per-Lot Hold:{' '}
              <strong className={data.hold_settings.per_lot_hold_enabled ? 'text-amber-300' : 'text-[#e6edf3]'}>
                {data.hold_settings.per_lot_hold_enabled ? 'ON' : 'OFF'}
              </strong>
            </span>
            <button
              type="button"
              onClick={() => setActiveView('settings')}
              className="text-[#93c5fd] hover:underline"
            >
              Configure
            </button>
          </div>
        </div>
        <div className="grid grid-cols-2 lg:grid-cols-5 border border-[#262d38] rounded-md bg-[#151921] divide-y lg:divide-y-0 lg:divide-x divide-[#262d38] overflow-hidden">
          {[
            {
              label: 'Total Worker Earnings',
              value: formatCurrency(m.total_gross_earnings),
              sub: 'Accrued from valid output',
              onClick: () => navigateTo({ view: 'worker-pay', subTab: 'earnings' }),
            },
            {
              label: 'Earnings On Hold',
              value: formatCurrency(m.total_held),
              sub: `${m.workers_with_holds} worker(s) · ${m.lots_with_holds} lot(s)`,
              tone: m.total_held > 0 ? 'text-amber-300' : 'text-[#e6edf3]',
              onClick: () => navigateTo({ view: 'worker-pay', subTab: 'holds' }),
            },
            {
              label: 'Unpaid Payable',
              value: formatCurrency(m.total_payable),
              sub: 'Ready for payment run',
              tone: 'text-[#93c5fd]',
              onClick: () => setActiveView('payroll'),
            },
            {
              label: 'Paid To Date',
              value: formatCurrency(m.total_paid),
              sub: 'Confirmed payroll payments',
              tone: 'text-emerald-300',
              onClick: () => setActiveView('payroll'),
            },
            {
              label: 'Outstanding Advances',
              value: formatCurrency(m.total_advances_outstanding),
              sub: 'Recoverable worker advances',
              onClick: () => setActiveView('payroll'),
            },
          ].map((kpi) => (
            <button
              key={kpi.label}
              type="button"
              onClick={kpi.onClick}
              className="p-4 text-left hover:bg-[#1b2029]/70 transition-colors group"
            >
              <p className="text-[11px] text-[#9aa5b4] flex items-center justify-between gap-1">
                <span className="truncate">{kpi.label}</span>
                <ArrowRight className="w-3 h-3 opacity-0 group-hover:opacity-100 text-[#93c5fd] shrink-0 transition-opacity" />
              </p>
              <p className={`mt-1.5 text-lg font-semibold font-mono tabular-nums ${kpi.tone ?? 'text-[#e6edf3]'}`}>{kpi.value}</p>
              <p className="mt-1 text-[11px] text-[#6b7685]">{kpi.sub}</p>
            </button>
          ))}
        </div>
      </section>

      {/* Physical Accountability (strictly Packer-only) & Operational Invariants */}
      <section className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <div className="p-4 bg-[#151921] border border-[#262d38] rounded-md flex items-center justify-between gap-4">
          <div>
            <p className="text-[11px] text-[#9aa5b4]">Packer Physical Piece Balance</p>
            <p className="mt-1 text-2xl font-semibold font-mono tabular-nums text-[#e6edf3]">
              {formatNumber(m.packer_outstanding_pieces)} <span className="text-xs font-normal text-[#9aa5b4]">pcs</span>
            </p>
            <p className="mt-1 text-[11px] text-[#6b7685]">
              {m.packers_with_balance} active Packer(s) · Stitchers hold 0 physical pieces
            </p>
          </div>
          <button
            type="button"
            onClick={() => setActiveView('packer-balance')}
            className="h-9 px-3 text-xs text-[#e6edf3] bg-[#1b2029] hover:bg-[#222834] border border-[#262d38] rounded whitespace-nowrap shrink-0"
          >
            Reconcile FIFO
          </button>
        </div>

        <div className="p-4 bg-[#151921] border border-[#262d38] rounded-md flex items-center justify-between gap-4">
          <div>
            <p className="text-[11px] text-[#9aa5b4]">Alteration Queue (Stitching Only)</p>
            <p className="mt-1 text-2xl font-semibold font-mono tabular-nums text-[#e6edf3]">
              {formatNumber(m.pending_alteration_pieces)} <span className="text-xs font-normal text-[#9aa5b4]">pcs</span>
            </p>
            <p className="mt-1 text-[11px] text-[#6b7685]">
              Correction flow through eligible Stitching workers
            </p>
          </div>
          <button
            type="button"
            onClick={() => setActiveView('alteration')}
            className="h-9 px-3 text-xs text-[#e6edf3] bg-[#1b2029] hover:bg-[#222834] border border-[#262d38] rounded whitespace-nowrap shrink-0"
          >
            Open Queue
          </button>
        </div>

        <div className="p-4 bg-[#151921] border border-[#262d38] rounded-md">
          <p className="text-[11px] text-[#9aa5b4]">Ledger & Operational Invariants</p>
          <div className="mt-2 space-y-1 text-xs">
            <div className="flex justify-between">
              <span className="text-[#9aa5b4]">Unpaid Worker Liability (Held + Payable)</span>
              <span className="font-mono tabular-nums">{formatCurrency(m.outstanding_worker_liability)}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-[#9aa5b4]">Non-Packer Piece Balances / Alt Violations</span>
              <span className="font-mono tabular-nums">
                {m.invariants.non_packer_piece_balances} / {m.invariants.non_stitcher_alterations}
              </span>
            </div>
            <div className="flex justify-between pt-1 border-t border-[#262d38]">
              <span className="text-[#9aa5b4]">Ledger Equation Balance</span>
              <span className={invariantsPass ? 'text-emerald-300 font-medium' : 'text-red-300 font-medium'}>
                {invariantsPass ? 'Balanced & Enforced' : 'Check Required'}
              </span>
            </div>
          </div>
        </div>
      </section>

      {/* Active Lots Table */}
      <section className="border border-[#262d38] rounded-md bg-[#151921] overflow-hidden">
        <div className="px-4 py-3 border-b border-[#262d38] flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-medium text-[#e6edf3]">Recent Production Lots</h2>
            <p className="text-[11px] text-[#9aa5b4]">
              {m.active_lots} active · {m.total_lots} total lots · {m.products_count} {m.products_count === 1 ? 'product' : 'products'} · {m.workers_count} {m.workers_count === 1 ? 'worker' : 'workers'}
            </p>
          </div>
          <button
            type="button"
            onClick={() => setActiveView('reports')}
            className="text-xs text-[#93c5fd] hover:underline"
          >
            View Reports →
          </button>
        </div>

        {data.recent_lots.length === 0 ? (
          <div className="py-12 px-4 text-center text-xs text-[#9aa5b4]">
            No production lots created yet in {company.display_name}. Create a product and start your first lot.
          </div>
        ) : (
          <div className="overflow-x-auto scroll-pane">
            <table className="w-full text-xs">
              <thead className="bg-[#12161d] text-[#9aa5b4] border-b border-[#262d38]">
                <tr>
                  <th className="text-left font-medium px-4 py-2.5 whitespace-nowrap">Lot</th>
                  <th className="text-left font-medium px-4 py-2.5 whitespace-nowrap">Product</th>
                  <th className="text-left font-medium px-4 py-2.5 whitespace-nowrap">Cutter</th>
                  <th className="text-left font-medium px-4 py-2.5 whitespace-nowrap">Status</th>
                  <th className="text-right font-medium px-4 py-2.5 whitespace-nowrap">Pieces / Dozens</th>
                  <th className="text-right font-medium px-4 py-2.5 whitespace-nowrap">Packer Balance</th>
                  <th className="text-right font-medium px-4 py-2.5 whitespace-nowrap">Held Earnings</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#262d38]">
                {data.recent_lots.map((l) => {
                  const pcs = l.total_pieces || l.planned_qty;
                  const dz = l.total_dozens || pcs / 12;
                  return (
                    <tr key={l.lot_id} className="perf-row hover:bg-[#1b2029]/70 transition-colors">
                      <td className="px-4 py-2.5 font-mono whitespace-nowrap">
                        <button
                          type="button"
                          onClick={() => navigateTo({ view: 'lots', lotId: l.lot_id, search: l.lot_number })}
                          className="text-[#93c5fd] hover:underline"
                        >
                          {l.lot_number}
                        </button>
                      </td>
                      <td className="px-4 py-2.5 text-[#e6edf3] whitespace-nowrap">{l.product_name}</td>
                      <td className="px-4 py-2.5 text-[#9aa5b4] whitespace-nowrap">
                        {l.cutter_name ? (
                          <button
                            type="button"
                            onClick={() => navigateTo({ view: 'worker-pay', search: l.cutter_name ?? '' })}
                            className="hover:text-[#93c5fd] hover:underline"
                          >
                            {l.cutter_name}
                          </button>
                        ) : (
                          '—'
                        )}
                      </td>
                      <td className="px-4 py-2.5 text-[#9aa5b4] whitespace-nowrap">{l.status.replace('_', ' ')}</td>
                      <td className="px-4 py-2.5 text-right font-mono tabular-nums whitespace-nowrap">
                        {formatNumber(pcs)} pcs <span className="text-[10px] text-[#9aa5b4]">({dz.toFixed(2)} dz)</span>
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono tabular-nums text-[#e6edf3] whitespace-nowrap">{formatNumber(l.packer_outstanding)} pcs</td>
                      <td className="px-4 py-2.5 text-right font-mono tabular-nums text-amber-300 whitespace-nowrap">{formatCurrency(l.held_amount)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
