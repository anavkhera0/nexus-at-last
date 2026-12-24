import React, { useCallback, useDeferredValue, useEffect, useMemo, useState } from 'react';
import { Copy, Eye, Search } from 'lucide-react';
import { useNexusStore } from '../../hooks/useNexusStore';
import { apiRequest, getCachedApi } from '../../lib/api';
import { buildWorkerSummaryText } from '../../lib/smartErp';
import { basisLabel, categoryLabel, formatCurrency, formatDate, formatNumber, stageLabel } from '../../lib/validation';
import { Modal } from '../ui/Modal';

interface WorkerSummary {
  worker_id: string;
  code: string;
  name: string;
  primary_category: string;
  total_earned: number;
  total_held: number;
  total_payable: number;
  total_paid: number;
  piece_balance: number;
  advance_balance: number;
}

interface EarningRow {
  earning_id: string;
  worker_name: string;
  primary_category: string;
  product_name: string;
  lot_number: string;
  lot_status: string;
  stage: string;
  source_type: string;
  qty: number;
  rate_basis: string;
  rate_snapshot: number;
  rate_explain?: string;
  gross_amount: number;
  net_amount: number;
  held_amount: number;
  per_piece_held_amount: number;
  per_lot_held_amount: number;
  payable_amount: number;
  paid_amount: number;
  status: string;
  created_at?: string;
}

interface HoldRow {
  hold_id: string;
  worker_name: string;
  product_name: string;
  lot_number: string;
  stage: string;
  original_qty: number;
  unresolved_qty: number;
  gross_amount: number;
  held_amount: number;
  per_piece_hold_amount: number;
  per_lot_hold_amount: number;
  per_piece_reason: string;
  per_lot_reason: string;
  other_reason: string;
  release_condition: string;
  status: string;
}

interface WorkerLedgerDetail {
  worker: WorkerSummary & { eligible_stages: string[]; phone?: string };
  earnings: EarningRow[];
  holds: HoldRow[];
  advances: Array<{
    advance_id: string;
    amount: number;
    recovered_amount: number;
    remaining_amount: number;
    payment_mode: string;
    reference: string;
    advance_date: string;
    status: string;
  }>;
  payments: Array<{
    payment_id: string;
    total_paid: number;
    advance_recovered: number;
    payment_mode: string;
    reference: string;
    payment_date: string;
    sync_status: string;
  }>;
}

export function WorkerPayView() {
  const { session, companyEpoch, notify, navigateTo, navigationTarget, clearNavigationTarget } = useNexusStore();
  const [tab, setTab] = useState<'summary' | 'earnings' | 'holds'>('summary');
  const [workers, setWorkers] = useState<WorkerSummary[]>(
    () => getCachedApi<{ workers: WorkerSummary[] }>('/workers')?.workers ?? []
  );
  const [earnings, setEarnings] = useState<EarningRow[]>(
    () => getCachedApi<{ earnings: EarningRow[] }>('/earnings')?.earnings ?? []
  );
  const [holds, setHolds] = useState<HoldRow[]>(
    () => getCachedApi<{ holds: HoldRow[] }>('/holds')?.holds ?? []
  );
  const [releaseTarget, setReleaseTarget] = useState<HoldRow | null>(null);
  const [releaseReason, setReleaseReason] = useState('');

  const [search, setSearch] = useState('');
  const deferredSearch = useDeferredValue(search);
  const [categoryFilter, setCategoryFilter] = useState('ALL');

  // Worker Ledger Detail Modal
  const [ledgerWorker, setLedgerWorker] = useState<WorkerSummary | null>(null);
  const [ledgerDetail, setLedgerDetail] = useState<WorkerLedgerDetail | null>(null);
  const [ledgerLoading, setLedgerLoading] = useState(false);
  const [ledgerTab, setLedgerTab] = useState<'earnings' | 'holds' | 'advances' | 'payments'>('earnings');

  const load = useCallback(async () => {
    try {
      const [wRes, eRes, hRes] = await Promise.all([
        apiRequest<{ workers: WorkerSummary[] }>('/workers'),
        apiRequest<{ earnings: EarningRow[] }>('/earnings'),
        apiRequest<{ holds: HoldRow[] }>('/holds'),
      ]);
      setWorkers(wRes.workers);
      setEarnings(eRes.earnings);
      setHolds(hRes.holds);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to load worker pay records');
    }
  }, [notify]);

  useEffect(() => {
    void load();
  }, [companyEpoch, session?.active_company?.company_id, load]);

  const openWorkerLedger = useCallback(
    async (w: WorkerSummary) => {
      setLedgerWorker(w);
      setLedgerTab('earnings');
      setLedgerLoading(true);
      try {
        const detail = await apiRequest<WorkerLedgerDetail>(`/workers/${w.worker_id}/ledger`);
        setLedgerDetail(detail);
      } catch (err) {
        notify('error', err instanceof Error ? err.message : 'Could not load worker ledger');
      } finally {
        setLedgerLoading(false);
      }
    },
    [notify]
  );

  useEffect(() => {
    if (!navigationTarget || navigationTarget.view !== 'worker-pay') return;
    if (navigationTarget.subTab === 'summary' || navigationTarget.subTab === 'earnings' || navigationTarget.subTab === 'holds') {
      setTab(navigationTarget.subTab);
    }
    if (navigationTarget.search !== undefined) setSearch(navigationTarget.search);
    if (navigationTarget.workerId && workers.length > 0) {
      const match = workers.find((w) => w.worker_id === navigationTarget.workerId);
      if (match) void openWorkerLedger(match);
    }
    clearNavigationTarget();
  }, [navigationTarget, workers, openWorkerLedger, clearNavigationTarget]);

  const manualRelease = async () => {
    if (!releaseTarget) return;
    try {
      await apiRequest(`/holds/${releaseTarget.hold_id}/manual-release`, {
        method: 'POST',
        body: { reason: releaseReason },
      });
      notify('success', `Released ${formatCurrency(releaseTarget.held_amount)} hold with audit record.`);
      setReleaseTarget(null);
      setReleaseReason('');
      await load();
      if (ledgerWorker) {
        const refreshed = await apiRequest<WorkerLedgerDetail>(`/workers/${ledgerWorker.worker_id}/ledger`);
        setLedgerDetail(refreshed);
      }
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Release denied');
    }
  };

  const canManualRelease = Boolean(session?.active_company?.permissions.manualReleaseHolds);

  const filteredWorkers = useMemo(() => {
    const q = deferredSearch.trim().toLowerCase();
    return workers.filter((w) => {
      if (categoryFilter !== 'ALL' && w.primary_category !== categoryFilter) return false;
      if (!q) return true;
      return w.name.toLowerCase().includes(q) || w.code.toLowerCase().includes(q) || w.primary_category.toLowerCase().includes(q);
    });
  }, [workers, deferredSearch, categoryFilter]);

  const filteredEarnings = useMemo(() => {
    const q = deferredSearch.trim().toLowerCase();
    return earnings.filter((e) => {
      if (categoryFilter !== 'ALL' && e.primary_category !== categoryFilter) return false;
      if (!q) return true;
      return (
        e.worker_name.toLowerCase().includes(q) ||
        e.lot_number.toLowerCase().includes(q) ||
        e.product_name.toLowerCase().includes(q) ||
        e.stage.toLowerCase().includes(q)
      );
    });
  }, [earnings, deferredSearch, categoryFilter]);

  const filteredHolds = useMemo(() => {
    const q = deferredSearch.trim().toLowerCase();
    return holds.filter((h) => {
      if (!q) return true;
      return (
        h.worker_name.toLowerCase().includes(q) ||
        h.lot_number.toLowerCase().includes(q) ||
        h.product_name.toLowerCase().includes(q)
      );
    });
  }, [holds, deferredSearch]);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#262d38] pb-3">
        <div>
          <h1 className="text-lg font-semibold text-[#e6edf3]">Worker Pay & Hold Register</h1>
          <p className="text-xs text-[#9aa5b4]">
            Financial holds never create physical piece balances. Overlapping Per-Piece and Per-Lot holds use MAX(per-piece, per-lot) and never double-count rupees.
          </p>
        </div>
        <div className="flex bg-[#151921] border border-[#262d38] rounded p-0.5 text-xs">
          <button
            type="button"
            onClick={() => setTab('summary')}
            className={`px-3 py-1.5 rounded ${tab === 'summary' ? 'bg-[#262d38] text-white' : 'text-[#9aa5b4]'}`}
          >
            Worker Summary
          </button>
          <button
            type="button"
            onClick={() => setTab('earnings')}
            className={`px-3 py-1.5 rounded ${tab === 'earnings' ? 'bg-[#262d38] text-white' : 'text-[#9aa5b4]'}`}
          >
            Earnings Ledger ({earnings.length})
          </button>
          <button
            type="button"
            onClick={() => setTab('holds')}
            className={`px-3 py-1.5 rounded ${tab === 'holds' ? 'bg-[#262d38] text-white' : 'text-[#9aa5b4]'}`}
          >
            Hold Register ({holds.filter((h) => h.status !== 'RELEASED').length})
          </button>
        </div>
      </div>

      {/* Search & Category Filter */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative flex-1 min-w-[200px]">
          <Search className="w-3.5 h-3.5 text-[#9aa5b4] absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            className="w-full h-9 pl-8 pr-3 bg-[#151921] border border-[#262d38] rounded text-xs text-[#e6edf3] focus:outline-none focus:border-[#3b82f6]"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter by worker, code, lot, or product..."
          />
        </div>
        {tab !== 'holds' && (
          <select
            aria-label="Filter by worker category"
            className="h-9 px-2.5 bg-[#151921] border border-[#262d38] rounded text-xs text-[#e6edf3]"
            value={categoryFilter}
            onChange={(e) => setCategoryFilter(e.target.value)}
          >
            <option value="ALL">All Categories</option>
            <option value="CUTTER">Cutter</option>
            <option value="PRINTING_WORKER">Printer</option>
            <option value="STITCHER">Stitcher</option>
            <option value="PACKER">Packer</option>
          </select>
        )}
      </div>

      {tab === 'summary' && (
        <div className="border border-[#262d38] rounded-md bg-[#151921] overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="bg-[#12161d] text-[#9aa5b4] border-b border-[#262d38]">
              <tr>
                <th className="text-left font-medium px-4 py-2.5">Worker</th>
                <th className="text-left font-medium px-4 py-2.5">Category</th>
                <th className="text-right font-medium px-4 py-2.5">Earned (₹)</th>
                <th className="text-right font-medium px-4 py-2.5">Held (₹)</th>
                <th className="text-right font-medium px-4 py-2.5">Payable (₹)</th>
                <th className="text-right font-medium px-4 py-2.5">Paid (₹)</th>
                <th className="text-right font-medium px-4 py-2.5">Advance (₹)</th>
                <th className="text-right font-medium px-4 py-2.5">Physical Pieces</th>
                <th className="text-right font-medium px-4 py-2.5">Ledger</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#262d38]">
              {filteredWorkers.map((w) => (
                <tr key={w.worker_id} className="hover:bg-[#1b2029]/60">
                  <td className="px-4 py-3 font-medium text-[#e6edf3]">
                    {w.name} <span className="font-mono text-[#6b7685]">· {w.code}</span>
                  </td>
                  <td className="px-4 py-3 text-[#9aa5b4]">{categoryLabel(w.primary_category)}</td>
                  <td className="px-4 py-3 text-right font-mono tabular-nums">{formatCurrency(w.total_earned)}</td>
                  <td className="px-4 py-3 text-right font-mono tabular-nums text-amber-300">{formatCurrency(w.total_held)}</td>
                  <td className="px-4 py-3 text-right font-mono tabular-nums text-[#93c5fd]">{formatCurrency(w.total_payable)}</td>
                  <td className="px-4 py-3 text-right font-mono tabular-nums text-emerald-300">{formatCurrency(w.total_paid)}</td>
                  <td className="px-4 py-3 text-right font-mono tabular-nums text-[#9aa5b4]">{formatCurrency(w.advance_balance)}</td>
                  <td className="px-4 py-3 text-right font-mono tabular-nums text-[#9aa5b4]">
                    {w.primary_category === 'PACKER' ? `${formatNumber(w.piece_balance)} pcs` : '—'}
                  </td>
                  <td className="px-4 py-3 text-right">
                    <button
                      type="button"
                      onClick={() => void openWorkerLedger(w)}
                      aria-label={`View Ledger for ${w.name}`}
                      className="px-2.5 py-1 text-[11px] bg-[#1b2029] hover:bg-[#222834] border border-[#262d38] rounded inline-flex items-center gap-1 whitespace-nowrap"
                    >
                      <Eye className="w-3 h-3 text-[#93c5fd]" />
                      <span>Ledger</span>
                    </button>
                  </td>
                </tr>
              ))}
              {filteredWorkers.length === 0 && (
                <tr>
                  <td colSpan={9} className="px-4 py-10 text-center text-[#9aa5b4]">
                    No matching workers found.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}

      {tab === 'earnings' && (
        <div className="border border-[#262d38] rounded-md bg-[#151921] overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="bg-[#12161d] text-[#9aa5b4] border-b border-[#262d38]">
              <tr>
                <th className="text-left font-medium px-4 py-2.5">Worker</th>
                <th className="text-left font-medium px-4 py-2.5">Lot · Product</th>
                <th className="text-left font-medium px-4 py-2.5">Stage · Type</th>
                <th className="text-right font-medium px-4 py-2.5">Qty</th>
                <th className="text-right font-medium px-4 py-2.5">Rate & Calculation</th>
                <th className="text-right font-medium px-4 py-2.5">Gross</th>
                <th className="text-right font-medium px-4 py-2.5">Held</th>
                <th className="text-right font-medium px-4 py-2.5">Payable</th>
                <th className="text-right font-medium px-4 py-2.5">Paid</th>
                <th className="text-left font-medium px-4 py-2.5">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#262d38]">
              {filteredEarnings.map((e) => (
                <tr key={e.earning_id} className={`hover:bg-[#1b2029]/60 ${e.status === 'REVERSED' ? 'opacity-60' : ''}`}>
                  <td className="px-4 py-2.5 font-medium text-[#e6edf3]">{e.worker_name}</td>
                  <td className="px-4 py-2.5">
                    <button
                      type="button"
                      onClick={() => navigateTo({ view: 'lots', search: e.lot_number })}
                      className="font-mono text-[#93c5fd] hover:underline"
                    >
                      {e.lot_number}
                    </button>{' '}
                    · {e.product_name}
                  </td>
                  <td className="px-4 py-2.5 text-[#9aa5b4]">
                    {stageLabel(e.stage)} · {e.source_type}
                  </td>
                  <td className="px-4 py-2.5 text-right font-mono tabular-nums">{formatNumber(e.qty)}</td>
                  <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                    <div>
                      {formatCurrency(e.rate_snapshot)} / {basisLabel(e.rate_basis).replace('Per ', '')}
                    </div>
                    {e.rate_explain && (
                      <div className="text-[10px] text-[#93c5fd] font-sans truncate max-w-[220px] ml-auto" title={e.rate_explain}>
                        {e.rate_explain}
                      </div>
                    )}
                  </td>
                  <td className="px-4 py-2.5 text-right font-mono tabular-nums">{formatCurrency(e.gross_amount)}</td>
                  <td className="px-4 py-2.5 text-right font-mono tabular-nums text-amber-300">{formatCurrency(e.held_amount)}</td>
                  <td className="px-4 py-2.5 text-right font-mono tabular-nums text-[#93c5fd]">{formatCurrency(e.payable_amount)}</td>
                  <td className="px-4 py-2.5 text-right font-mono tabular-nums text-emerald-300">{formatCurrency(e.paid_amount)}</td>
                  <td className="px-4 py-2.5 text-[#9aa5b4]">{e.status.replace('_', ' ')}</td>
                </tr>
              ))}
              {filteredEarnings.length === 0 && (
                <tr>
                  <td colSpan={10} className="px-4 py-10 text-center text-[#9aa5b4]">
                    No matching earnings recorded.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}

      {tab === 'holds' && (
        <div className="border border-[#262d38] rounded-md bg-[#151921] overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="bg-[#12161d] text-[#9aa5b4] border-b border-[#262d38]">
              <tr>
                <th className="text-left font-medium px-4 py-2.5">Worker · Lot</th>
                <th className="text-right font-medium px-4 py-2.5">Unresolved Qty</th>
                <th className="text-right font-medium px-4 py-2.5">Per-Piece Reason</th>
                <th className="text-right font-medium px-4 py-2.5">Per-Lot Reason</th>
                <th className="text-right font-medium px-4 py-2.5">Actual Held (No Double-Count)</th>
                <th className="text-left font-medium px-4 py-2.5">Release Condition</th>
                <th className="text-right font-medium px-4 py-2.5">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#262d38]">
              {filteredHolds.map((h) => (
                <tr key={h.hold_id} className="hover:bg-[#1b2029]/60">
                  <td className="px-4 py-3">
                    <div className="font-medium text-[#e6edf3]">{h.worker_name}</div>
                    <div className="text-[11px] font-mono text-[#9aa5b4]">
                      <button
                        type="button"
                        onClick={() => navigateTo({ view: 'lots', search: h.lot_number })}
                        className="text-[#93c5fd] hover:underline"
                      >
                        {h.lot_number}
                      </button>{' '}
                      · {h.product_name}
                    </div>
                  </td>
                  <td className="px-4 py-3 text-right font-mono tabular-nums">
                    {formatNumber(h.unresolved_qty)} / {formatNumber(h.original_qty)}
                  </td>
                  <td className="px-4 py-3 text-right font-mono tabular-nums text-[#9aa5b4]">
                    <div>{formatCurrency(h.per_piece_hold_amount)}</div>
                    {h.per_piece_reason && <div className="text-[10px]">{h.per_piece_reason}</div>}
                  </td>
                  <td className="px-4 py-3 text-right font-mono tabular-nums text-[#9aa5b4]">
                    <div>{formatCurrency(h.per_lot_hold_amount)}</div>
                    {h.per_lot_reason && <div className="text-[10px]">{h.per_lot_reason}</div>}
                  </td>
                  <td className="px-4 py-3 text-right font-mono tabular-nums font-semibold text-amber-300">
                    {formatCurrency(h.held_amount)}
                  </td>
                  <td className="px-4 py-3 text-[#c9d1d9]">
                    <div>{h.status === 'RELEASED' ? 'Released' : h.release_condition}</div>
                    {h.other_reason && <div className="text-[10px] text-[#9aa5b4]">{h.other_reason}</div>}
                  </td>
                  <td className="px-4 py-3 text-right">
                    {h.status !== 'RELEASED' && canManualRelease ? (
                      <button
                        type="button"
                        onClick={() => setReleaseTarget(h)}
                        className="px-2.5 py-1 text-[11px] bg-[#1b2029] hover:bg-[#232935] border border-[#262d38] rounded whitespace-nowrap"
                      >
                        Manual Release
                      </button>
                    ) : (
                      <span className="text-[11px] text-[#6b7685]">{h.status === 'RELEASED' ? 'Done' : 'Restricted'}</span>
                    )}
                  </td>
                </tr>
              ))}
              {filteredHolds.length === 0 && (
                <tr>
                  <td colSpan={7} className="px-4 py-10 text-center text-[#9aa5b4]">
                    No matching hold records found.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}

      {/* WORKER LEDGER DETAIL MODAL */}
      <Modal
        open={Boolean(ledgerWorker)}
        onClose={() => {
          setLedgerWorker(null);
          setLedgerDetail(null);
        }}
        title={ledgerWorker ? `Worker Ledger — ${ledgerWorker.name} (${ledgerWorker.code})` : 'Worker Ledger'}
        subtitle={ledgerWorker ? `${categoryLabel(ledgerWorker.primary_category)} · Authoritative Earnings, Holds, Advances & Payments` : undefined}
        maxWidth="max-w-4xl"
      >
        {ledgerLoading || !ledgerDetail ? (
          <div className="py-10 text-center text-xs text-[#9aa5b4]">Loading complete worker ledger...</div>
        ) : (
          <div className="space-y-4 text-xs">
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 p-3 bg-[#0e1116] border border-[#262d38] rounded">
              <div>
                <div className="text-[10px] text-[#9aa5b4]">Total Earned</div>
                <div className="font-mono font-semibold text-[#e6edf3]">{formatCurrency(ledgerDetail.worker.total_earned ?? 0)}</div>
              </div>
              <div>
                <div className="text-[10px] text-[#9aa5b4]">Held</div>
                <div className="font-mono font-semibold text-amber-300">{formatCurrency(ledgerDetail.worker.total_held ?? 0)}</div>
              </div>
              <div>
                <div className="text-[10px] text-[#9aa5b4]">Payable</div>
                <div className="font-mono font-semibold text-[#93c5fd]">{formatCurrency(ledgerDetail.worker.total_payable ?? 0)}</div>
              </div>
              <div>
                <div className="text-[10px] text-[#9aa5b4]">Paid</div>
                <div className="font-mono font-semibold text-emerald-300">{formatCurrency(ledgerDetail.worker.total_paid ?? 0)}</div>
              </div>
              <div>
                <div className="text-[10px] text-[#9aa5b4]">Open Advance</div>
                <div className="font-mono font-semibold text-[#e6edf3]">{formatCurrency(ledgerDetail.worker.advance_balance ?? 0)}</div>
              </div>
            </div>

            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => {
                  const text = buildWorkerSummaryText({
                    companyName: session?.active_company?.display_name ?? 'Nexus WLO',
                    workerName: ledgerDetail.worker.name,
                    workerCode: ledgerDetail.worker.code,
                    gross: ledgerDetail.worker.total_earned ?? 0,
                    held: ledgerDetail.worker.total_held ?? 0,
                    advances: ledgerDetail.worker.advance_balance ?? 0,
                    paid: ledgerDetail.worker.total_paid ?? 0,
                    netPayable: ledgerDetail.worker.total_payable ?? 0,
                    dateLabel: new Date().toLocaleDateString('en-IN'),
                  });
                  void navigator.clipboard?.writeText(text)
                    .then(() => notify('success', 'Copied worker pay summary to clipboard.'))
                    .catch(() => notify('error', 'Clipboard copy unavailable.'));
                }}
                className="h-8 px-2.5 inline-flex items-center gap-1.5 text-[11px] font-medium text-[#93c5fd] bg-[#1b2029] hover:bg-[#222834] border border-[#262d38] rounded"
              >
                <Copy className="w-3 h-3" />
                <span>Copy Pay Summary</span>
              </button>
            </div>

            <div className="flex flex-wrap gap-1 border-b border-[#262d38] pb-2">
              {(
                [
                  ['earnings', `Earnings (${ledgerDetail.earnings.length})`],
                  ['holds', `Holds (${ledgerDetail.holds.length})`],
                  ['advances', `Advances (${ledgerDetail.advances.length})`],
                  ['payments', `Payments (${ledgerDetail.payments.length})`],
                ] as const
              ).map(([k, lbl]) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => setLedgerTab(k)}
                  className={`px-3 py-1.5 rounded ${ledgerTab === k ? 'bg-[#262d38] text-white' : 'text-[#9aa5b4] hover:text-[#e6edf3]'}`}
                >
                  {lbl}
                </button>
              ))}
            </div>

            {ledgerTab === 'earnings' && (
              <div className="border border-[#262d38] rounded overflow-x-auto max-h-80 overflow-y-auto">
                <table className="w-full text-xs">
                  <thead className="bg-[#12161d] text-[#9aa5b4] border-b border-[#262d38]">
                    <tr>
                      <th className="text-left px-3 py-2">Lot · Product</th>
                      <th className="text-left px-3 py-2">Stage</th>
                      <th className="text-right px-3 py-2">Qty</th>
                      <th className="text-right px-3 py-2">Rate Rule</th>
                      <th className="text-right px-3 py-2">Gross</th>
                      <th className="text-right px-3 py-2">Held</th>
                      <th className="text-right px-3 py-2">Payable</th>
                      <th className="text-left px-3 py-2">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#262d38]">
                    {ledgerDetail.earnings.map((e) => (
                      <tr key={e.earning_id}>
                        <td className="px-3 py-2">
                          <span className="font-mono text-[#e6edf3]">{e.lot_number}</span> · {e.product_name}
                        </td>
                        <td className="px-3 py-2 text-[#9aa5b4]">{stageLabel(e.stage)}</td>
                        <td className="px-3 py-2 text-right font-mono tabular-nums">{formatNumber(e.qty)}</td>
                        <td className="px-3 py-2 text-right">
                          <div className="font-mono">
                            {formatCurrency(e.rate_snapshot)}/{basisLabel(e.rate_basis).replace('Per ', '')}
                          </div>
                          {e.rate_explain && <div className="text-[10px] text-[#93c5fd]">{e.rate_explain}</div>}
                        </td>
                        <td className="px-3 py-2 text-right font-mono tabular-nums">{formatCurrency(e.gross_amount)}</td>
                        <td className="px-3 py-2 text-right font-mono tabular-nums text-amber-300">{formatCurrency(e.held_amount)}</td>
                        <td className="px-3 py-2 text-right font-mono tabular-nums text-[#93c5fd]">{formatCurrency(e.payable_amount)}</td>
                        <td className="px-3 py-2 text-[#9aa5b4]">{e.status}</td>
                      </tr>
                    ))}
                    {ledgerDetail.earnings.length === 0 && (
                      <tr>
                        <td colSpan={8} className="px-3 py-6 text-center text-[#9aa5b4]">
                          No earnings entries for this worker.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            )}

            {ledgerTab === 'holds' && (
              <div className="border border-[#262d38] rounded overflow-x-auto max-h-80 overflow-y-auto">
                <table className="w-full text-xs">
                  <thead className="bg-[#12161d] text-[#9aa5b4] border-b border-[#262d38]">
                    <tr>
                      <th className="text-left px-3 py-2">Lot · Product</th>
                      <th className="text-right px-3 py-2">Unresolved</th>
                      <th className="text-right px-3 py-2">Held (₹)</th>
                      <th className="text-left px-3 py-2">Condition</th>
                      <th className="text-right px-3 py-2">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#262d38]">
                    {ledgerDetail.holds.map((h) => (
                      <tr key={h.hold_id}>
                        <td className="px-3 py-2">
                          <span className="font-mono text-[#e6edf3]">{h.lot_number}</span> · {h.product_name}
                        </td>
                        <td className="px-3 py-2 text-right font-mono">{h.unresolved_qty} / {h.original_qty}</td>
                        <td className="px-3 py-2 text-right font-mono text-amber-300">{formatCurrency(h.held_amount)}</td>
                        <td className="px-3 py-2 text-[#9aa5b4]">{h.status === 'RELEASED' ? 'Released' : h.release_condition}</td>
                        <td className="px-3 py-2 text-right">
                          {h.status !== 'RELEASED' && canManualRelease ? (
                            <button
                              type="button"
                              onClick={() => setReleaseTarget(h)}
                              className="px-2 py-0.5 text-[11px] bg-[#1b2029] border border-[#262d38] rounded"
                            >
                              Release
                            </button>
                          ) : (
                            <span className="text-[#6b7685]">{h.status}</span>
                          )}
                        </td>
                      </tr>
                    ))}
                    {ledgerDetail.holds.length === 0 && (
                      <tr>
                        <td colSpan={5} className="px-3 py-6 text-center text-[#9aa5b4]">
                          No holds recorded for this worker.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            )}

            {ledgerTab === 'advances' && (
              <div className="border border-[#262d38] rounded overflow-x-auto max-h-80 overflow-y-auto">
                <table className="w-full text-xs">
                  <thead className="bg-[#12161d] text-[#9aa5b4] border-b border-[#262d38]">
                    <tr>
                      <th className="text-left px-3 py-2">Date</th>
                      <th className="text-left px-3 py-2">Reference</th>
                      <th className="text-left px-3 py-2">Mode</th>
                      <th className="text-right px-3 py-2">Amount</th>
                      <th className="text-right px-3 py-2">Remaining</th>
                      <th className="text-left px-3 py-2">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#262d38]">
                    {ledgerDetail.advances.map((a) => (
                      <tr key={a.advance_id}>
                        <td className="px-3 py-2 font-mono text-[#9aa5b4]">{formatDate(a.advance_date)}</td>
                        <td className="px-3 py-2 font-mono">{a.reference}</td>
                        <td className="px-3 py-2">{a.payment_mode}</td>
                        <td className="px-3 py-2 text-right font-mono">{formatCurrency(a.amount)}</td>
                        <td className="px-3 py-2 text-right font-mono text-amber-300">{formatCurrency(a.remaining_amount)}</td>
                        <td className="px-3 py-2 text-[#9aa5b4]">{a.status}</td>
                      </tr>
                    ))}
                    {ledgerDetail.advances.length === 0 && (
                      <tr>
                        <td colSpan={6} className="px-3 py-6 text-center text-[#9aa5b4]">
                          No advances issued to this worker.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            )}

            {ledgerTab === 'payments' && (
              <div className="border border-[#262d38] rounded overflow-x-auto max-h-80 overflow-y-auto">
                <table className="w-full text-xs">
                  <thead className="bg-[#12161d] text-[#9aa5b4] border-b border-[#262d38]">
                    <tr>
                      <th className="text-left px-3 py-2">Date</th>
                      <th className="text-left px-3 py-2">Reference</th>
                      <th className="text-left px-3 py-2">Mode</th>
                      <th className="text-right px-3 py-2">Cash/Bank Paid</th>
                      <th className="text-right px-3 py-2">Advance Recovered</th>
                      <th className="text-left px-3 py-2">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#262d38]">
                    {ledgerDetail.payments.map((p) => (
                      <tr key={p.payment_id}>
                        <td className="px-3 py-2 font-mono text-[#9aa5b4]">{formatDate(p.payment_date)}</td>
                        <td className="px-3 py-2 font-mono">{p.reference}</td>
                        <td className="px-3 py-2">{p.payment_mode}</td>
                        <td className="px-3 py-2 text-right font-mono text-emerald-300">{formatCurrency(p.total_paid)}</td>
                        <td className="px-3 py-2 text-right font-mono text-[#9aa5b4]">{formatCurrency(p.advance_recovered)}</td>
                        <td className="px-3 py-2 font-mono text-emerald-300">{p.sync_status}</td>
                      </tr>
                    ))}
                    {ledgerDetail.payments.length === 0 && (
                      <tr>
                        <td colSpan={6} className="px-3 py-6 text-center text-[#9aa5b4]">
                          No payments posted for this worker.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </Modal>

      <Modal
        open={Boolean(releaseTarget)}
        onClose={() => setReleaseTarget(null)}
        title="Authorized Manual Hold Release"
        subtitle="Recorded permanently in company audit history."
        maxWidth="max-w-md"
      >
        <div className="space-y-3 text-xs">
          <p className="text-[#9aa5b4]">
            Releasing <strong className="text-amber-300 font-mono">{formatCurrency(releaseTarget?.held_amount ?? 0)}</strong> for{' '}
            <strong className="text-[#e6edf3]">{releaseTarget?.worker_name}</strong> ({releaseTarget?.lot_number}).
          </p>
          <div>
            <label className="block text-[11px] text-[#9aa5b4] mb-1">Audit Reason (required)</label>
            <textarea
              rows={3}
              className="w-full p-2.5 bg-[#0e1116] border border-[#262d38] rounded text-xs"
              value={releaseReason}
              onChange={(e) => setReleaseReason(e.target.value)}
              placeholder="Explain why this hold is being released manually..."
            />
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setReleaseTarget(null)} className="px-3.5 py-2 bg-[#1b2029] border border-[#262d38] rounded">
              Cancel
            </button>
            <button
              type="button"
              disabled={releaseReason.trim().length < 5}
              onClick={() => void manualRelease()}
              className="px-3.5 py-2 font-medium text-white bg-[#2563eb] hover:bg-[#1d4ed8] disabled:opacity-50 rounded"
            >
              Confirm Release
            </button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
