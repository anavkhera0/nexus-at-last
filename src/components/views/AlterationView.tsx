import React, { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw, Search } from 'lucide-react';
import { useNexusStore } from '../../hooks/useNexusStore';
import { apiRequest, createIdempotencyKey, getCachedApi } from '../../lib/api';
import { computeMaxFlaggableAlteration } from '../../lib/smartErp';
import { formatCurrency, formatDate, formatNumber, stageLabel } from '../../lib/validation';
import type { ReasonMaster } from '../../types';
import { CalcNumberInput } from '../ui/CalcNumberInput';
import { HybridSelect } from '../ui/HybridSelect';
import { Modal } from '../ui/Modal';

interface Alteration {
  alteration_id: string;
  lot_number: string;
  product_name: string;
  size_code: string;
  packer_name: string;
  original_stitcher_id?: string | null;
  original_stitcher_name: string | null;
  alteration_worker_name: string | null;
  source_balance_id?: string | null;
  qty: number;
  returned_qty: number;
  remaining_qty: number;
  reason: string;
  alteration_rate_snapshot: number;
  alteration_rate_basis_snapshot?: string;
  status: string;
}

interface DefectRow {
  defect_id: string;
  lot_number: string;
  product_name: string;
  stage: string;
  worker_name: string;
  size_code: string;
  qty: number;
  defect_type: string;
  penalty_amount: number;
  actual_deducted_amount?: number;
  attribution_status?: string;
  status: string;
  created_at: string;
}

interface WorkerRow {
  worker_id: string;
  code: string;
  name: string;
  primary_category: string;
  eligible_stages: string[];
  active: number;
}

interface BalanceRow {
  balance_id: string;
  lot_number: string;
  product_name: string;
  packer_name: string;
  original_stitcher_name?: string | null;
  size_code: string;
  outstanding_qty: number;
}

function rateBasisShort(basis?: string): string {
  if (basis === 'PER_PIECE') return '/pc';
  if (basis === 'PER_LOT') return '/lot';
  return '/doz';
}

export function AlterationView() {
  const { session, companyEpoch, notify, navigateTo, navigationTarget, clearNavigationTarget } = useNexusStore();
  const [tab, setTab] = useState<'alterations' | 'defects'>('alterations');
  const [alterations, setAlterations] = useState<Alteration[]>(
    () => getCachedApi<{ alterations: Alteration[] }>('/alterations')?.alterations ?? []
  );
  const [defects, setDefects] = useState<DefectRow[]>(
    () => getCachedApi<{ defects: DefectRow[] }>('/defects')?.defects ?? []
  );
  const [workers, setWorkers] = useState<WorkerRow[]>(
    () => getCachedApi<{ workers: WorkerRow[] }>('/workers')?.workers ?? []
  );
  const [balances, setBalances] = useState<BalanceRow[]>(() =>
    (getCachedApi<{ balances: BalanceRow[] }>('/packer-balances')?.balances ?? []).filter((b) => b.outstanding_qty > 0)
  );
  const [reasons, setReasons] = useState<ReasonMaster[]>(() =>
    (getCachedApi<{ reasons: ReasonMaster[] }>('/reasons')?.reasons ?? []).filter((r) => r.active === 1 && r.reason_type === 'ALTERATION')
  );

  const [selectedWorker, setSelectedWorker] = useState<Record<string, string>>({});
  const [form, setForm] = useState({ source_balance_id: '', qty: 2, reason: '' });

  // Filters
  const [search, setSearch] = useState('');
  const deferredSearch = useDeferredValue(search);
  const [statusFilter, setStatusFilter] = useState('ALL');

  // Partial Return modal
  const [returnTarget, setReturnTarget] = useState<Alteration | null>(null);
  const [returnQty, setReturnQty] = useState(1);
  const [reconcilePackerBalance, setReconcilePackerBalance] = useState(true);

  const [creatingAlt, setCreatingAlt] = useState(false);
  const [assigningId, setAssigningId] = useState<string | null>(null);
  const [returningAlt, setReturningAlt] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const createAltKeyRef = useRef<string>(createIdempotencyKey('alt'));
  const returnAltKeyRef = useRef<string>(createIdempotencyKey('altret'));

  const load = useCallback(async (opts?: { fresh?: boolean }) => {
    const reqOpts = opts?.fresh ? { fresh: true } : undefined;
    try {
      const [aRes, dRes, wRes, bRes, rRes] = await Promise.all([
        apiRequest<{ alterations: Alteration[] }>('/alterations', reqOpts),
        apiRequest<{ defects: DefectRow[] }>('/defects', reqOpts),
        apiRequest<{ workers: WorkerRow[] }>('/workers', reqOpts),
        apiRequest<{ balances: BalanceRow[] }>('/packer-balances', reqOpts),
        apiRequest<{ reasons: ReasonMaster[] }>('/reasons', reqOpts),
      ]);
      setAlterations(aRes.alterations);
      setDefects(dRes.defects);
      setWorkers(wRes.workers);
      setReasons(rRes.reasons.filter((r) => r.active === 1 && r.reason_type === 'ALTERATION'));
      const open = bRes.balances.filter((b) => b.outstanding_qty > 0);
      setBalances(open);
      setForm((p) => {
        if (p.source_balance_id && open.some((b) => b.balance_id === p.source_balance_id)) return p;
        if (open.length === 0) return { ...p, source_balance_id: '' };
        return { ...p, source_balance_id: open[0].balance_id, qty: open[0].outstanding_qty };
      });
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to load alteration queue');
    }
  }, [notify]);

  const handleManualRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await load({ fresh: true });
    } finally {
      setRefreshing(false);
    }
  };

  useEffect(() => {
    if (!session?.active_company) return;
    void load();
  }, [load, companyEpoch, session?.active_company?.company_id]);

  useEffect(() => {
    if (!navigationTarget || navigationTarget.view !== 'alteration') return;
    if (navigationTarget.subTab === 'defects' || navigationTarget.subTab === 'alterations') {
      setTab(navigationTarget.subTab);
    }
    if (navigationTarget.search !== undefined) setSearch(navigationTarget.search);
    clearNavigationTarget();
  }, [navigationTarget, clearNavigationTarget]);

  const stitchers = useMemo(
    () => workers.filter((w) => w.active === 1 && w.eligible_stages.includes('STITCHING')),
    [workers]
  );

  const filteredAlterations = useMemo(() => {
    const q = deferredSearch.trim().toLowerCase();
    return alterations.filter((a) => {
      if (statusFilter !== 'ALL' && a.status !== statusFilter) return false;
      if (!q) return true;
      return (
        a.lot_number.toLowerCase().includes(q) ||
        a.packer_name.toLowerCase().includes(q) ||
        (a.original_stitcher_name || '').toLowerCase().includes(q) ||
        (a.alteration_worker_name || '').toLowerCase().includes(q) ||
        a.reason.toLowerCase().includes(q)
      );
    });
  }, [alterations, deferredSearch, statusFilter]);

  const filteredDefects = useMemo(() => {
    const q = deferredSearch.trim().toLowerCase();
    return defects.filter((d) => {
      if (statusFilter !== 'ALL' && d.attribution_status !== statusFilter && d.status !== statusFilter) return false;
      if (!q) return true;
      return (
        d.lot_number.toLowerCase().includes(q) ||
        d.product_name.toLowerCase().includes(q) ||
        d.worker_name.toLowerCase().includes(q) ||
        d.defect_type.toLowerCase().includes(q)
      );
    });
  }, [defects, deferredSearch, statusFilter]);

  useEffect(() => {
    createAltKeyRef.current = createIdempotencyKey('alt');
  }, [form.source_balance_id, form.qty, form.reason]);

  const selectedBalance = useMemo(
    () => balances.find((b) => b.balance_id === form.source_balance_id) ?? null,
    [balances, form.source_balance_id]
  );

  const selectedBalanceCap = useMemo(() => {
    if (!selectedBalance) return { alreadyFlagged: 0, maxAllowable: 0 };
    const linked = alterations.filter((a) => a.source_balance_id === selectedBalance.balance_id);
    return computeMaxFlaggableAlteration(selectedBalance.outstanding_qty, linked);
  }, [selectedBalance, alterations]);

  const createQtyInvalid =
    Boolean(selectedBalance) &&
    (selectedBalanceCap.maxAllowable === 0 ||
      !Number.isInteger(form.qty) ||
      form.qty < 1 ||
      form.qty > selectedBalanceCap.maxAllowable);

  const createAlt = async (e: React.FormEvent) => {
    e.preventDefault();
    if (creatingAlt) return;
    if (!selectedBalance) {
      notify('error', 'Select an open Packer piece balance.');
      return;
    }
    if (selectedBalanceCap.maxAllowable <= 0) {
      notify('error', 'All open pieces on this balance are already flagged for alteration.');
      return;
    }
    if (createQtyInvalid) {
      notify('error', `Enter a whole quantity between 1 and ${selectedBalanceCap.maxAllowable} pcs.`);
      return;
    }
    if (!form.reason.trim()) {
      notify('error', 'Enter an alteration reason.');
      return;
    }
    setCreatingAlt(true);
    try {
      await apiRequest('/alterations', {
        method: 'POST',
        headers: { 'Idempotency-Key': createAltKeyRef.current },
        body: { ...form, qty: Number(form.qty) },
      });
      createAltKeyRef.current = createIdempotencyKey('alt');
      notify('success', 'Alteration created. Packer physical balance remains intact.');
      setForm((p) => ({ ...p, reason: '' }));
      await load({ fresh: true });
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to flag alteration');
    } finally {
      setCreatingAlt(false);
    }
  };

  const assign = async (alteration: Alteration) => {
    if (assigningId) return;
    const fallbackId =
      alteration.original_stitcher_id && stitchers.some((s) => s.worker_id === alteration.original_stitcher_id)
        ? alteration.original_stitcher_id
        : '';
    const wid = selectedWorker[alteration.alteration_id] ?? fallbackId;
    if (!wid) {
      notify('error', 'Select a Stitching worker before assigning.');
      return;
    }
    setAssigningId(alteration.alteration_id);
    try {
      await apiRequest(`/alterations/${alteration.alteration_id}/assign`, {
        method: 'POST',
        body: { alteration_worker_id: wid },
      });
      notify('success', 'Assigned eligible Stitching worker to alteration.');
      await load({ fresh: true });
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Assignment rejected');
    } finally {
      setAssigningId(null);
    }
  };

  const openReturnModal = (a: Alteration) => {
    const rem = a.remaining_qty ?? Math.max(0, a.qty - (a.returned_qty ?? 0));
    setReturnTarget(a);
    setReturnQty(rem);
    setReconcilePackerBalance(Boolean(a.source_balance_id));
    returnAltKeyRef.current = createIdempotencyKey('altret');
  };

  const returnRemainingMax = returnTarget
    ? returnTarget.remaining_qty ?? Math.max(0, returnTarget.qty - (returnTarget.returned_qty ?? 0))
    : 0;
  const returnQtyInvalid =
    Boolean(returnTarget) && (!Number.isInteger(returnQty) || returnQty < 1 || returnQty > returnRemainingMax);
  const estimatedReworkPay = useMemo(() => {
    if (!returnTarget || returnQty <= 0) return 0;
    const rate = Number(returnTarget.alteration_rate_snapshot || 0);
    if (rate <= 0) return 0;
    const basis = returnTarget.alteration_rate_basis_snapshot || 'PER_DOZEN';
    if (basis === 'PER_PIECE') return rate * returnQty;
    if (basis === 'PER_LOT') return rate;
    return (rate / 12) * returnQty;
  }, [returnTarget, returnQty]);

  const submitReturn = async () => {
    if (!returnTarget || returningAlt) return;
    if (returnTarget.status === 'PENDING' || !returnTarget.alteration_worker_name) {
      notify('error', 'Assign an eligible Stitching worker before returning pieces.');
      return;
    }
    if (returnQtyInvalid) {
      notify('error', `Enter a return quantity between 1 and ${returnRemainingMax} pcs.`);
      return;
    }
    setReturningAlt(true);
    try {
      const res = await apiRequest<{ status: string; returned_qty: number; remaining_qty: number }>(
        `/alterations/${returnTarget.alteration_id}/return`,
        {
          method: 'POST',
          headers: { 'Idempotency-Key': returnAltKeyRef.current },
          body: {
            return_qty: returnQty,
            reconcile_packer_balance: Boolean(returnTarget.source_balance_id && reconcilePackerBalance),
          },
        }
      );
      returnAltKeyRef.current = createIdempotencyKey('altret');
      notify(
        'success',
        `Returned ${returnQty} pcs to Packing (${res.status.replace('_', ' ')} · ${res.remaining_qty} remaining).`
      );
      setReturnTarget(null);
      await load({ fresh: true });
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Return failed');
    } finally {
      setReturningAlt(false);
    }
  };

  const fieldCls =
    'w-full h-9 px-3 bg-[#0e1116] border border-[#262d38] rounded text-xs text-[#e6edf3] focus:outline-none focus:border-[#3b82f6]';
  const labelCls = 'block text-[11px] text-[#9aa5b4] mb-1';

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#262d38] pb-3">
        <div>
          <h1 className="text-lg font-semibold text-[#e6edf3]">Alteration Queue & Defect Register</h1>
          <p className="text-xs text-[#9aa5b4]">
            Alterations execute strictly through Stitching-eligible workers with partial returns. Defective pieces never create Packer piece balances.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void handleManualRefresh()}
            disabled={refreshing}
            className="h-9 px-3 text-xs bg-[#1b2029] hover:bg-[#222834] border border-[#262d38] rounded flex items-center gap-1.5 whitespace-nowrap disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 text-[#9aa5b4] ${refreshing ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
          <div className="flex bg-[#151921] border border-[#262d38] rounded p-0.5 text-xs">
            <button
              type="button"
              onClick={() => {
                setTab('alterations');
                setStatusFilter('ALL');
              }}
              className={`px-3 py-1.5 rounded whitespace-nowrap ${tab === 'alterations' ? 'bg-[#262d38] text-white font-medium' : 'text-[#9aa5b4]'}`}
            >
              Alteration Queue ({alterations.length})
            </button>
            <button
              type="button"
              onClick={() => {
                setTab('defects');
                setStatusFilter('ALL');
              }}
              className={`px-3 py-1.5 rounded whitespace-nowrap ${tab === 'defects' ? 'bg-[#262d38] text-white font-medium' : 'text-[#9aa5b4]'}`}
            >
              Defect Register ({defects.length})
            </button>
          </div>
        </div>
      </div>

      {/* Shared Search & Status Filter */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative flex-1 min-w-[200px]">
          <Search className="w-3.5 h-3.5 text-[#9aa5b4] absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            className="w-full h-9 pl-8 pr-3 bg-[#151921] border border-[#262d38] rounded text-xs text-[#e6edf3] focus:outline-none focus:border-[#3b82f6]"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={tab === 'alterations' ? 'Search lot, packer, stitcher, or reason...' : 'Search lot, product, worker, or defect type...'}
          />
        </div>
        <select
          aria-label="Filter status"
          className="h-9 px-2.5 bg-[#151921] border border-[#262d38] rounded text-xs text-[#e6edf3]"
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
        >
          <option value="ALL">All Statuses</option>
          {tab === 'alterations' ? (
            <>
              <option value="PENDING">Pending Assignment</option>
              <option value="IN_STITCHING">In Stitching</option>
              <option value="PARTIALLY_RETURNED">Partially Returned</option>
              <option value="CORRECTED_RETURNED">Closed / Returned</option>
            </>
          ) : (
            <>
              <option value="APPLIED">Penalty Applied</option>
              <option value="CAPPED_AT_UNPAID">Capped at Unpaid</option>
              <option value="UNATTRIBUTED">Unattributed</option>
              <option value="NO_PENALTY">No Penalty</option>
            </>
          )}
        </select>
      </div>

      {tab === 'alterations' && (
        <>
          <form onSubmit={(e) => void createAlt(e)} className="p-4 bg-[#151921] border border-[#262d38] rounded-md grid grid-cols-1 md:grid-cols-4 gap-3 items-end">
            <div>
              <label className={labelCls}>Source Packer Piece Balance</label>
              <HybridSelect
                value={form.source_balance_id}
                onChange={(val) => {
                  const chosen = balances.find((b) => b.balance_id === val);
                  const cap = chosen
                    ? computeMaxFlaggableAlteration(
                        chosen.outstanding_qty,
                        alterations.filter((a) => a.source_balance_id === chosen.balance_id)
                      ).maxAllowable
                    : form.qty;
                  setForm({ ...form, source_balance_id: val, qty: cap > 0 ? cap : 1 });
                }}
                clearable={false}
                hintText={(() => {
                  if (!selectedBalance) return null;
                  const base = selectedBalance.original_stitcher_name
                    ? `Stitcher: ${selectedBalance.original_stitcher_name}`
                    : `Open: ${selectedBalance.outstanding_qty} pcs`;
                  return `${base} · ${selectedBalanceCap.maxAllowable} flaggable${
                    selectedBalanceCap.alreadyFlagged > 0 ? ` (${selectedBalanceCap.alreadyFlagged} already flagged)` : ''
                  }`;
                })()}
                placeholder="Select Packer Balance..."
                options={balances.map((b) => {
                  const cap = computeMaxFlaggableAlteration(
                    b.outstanding_qty,
                    alterations.filter((a) => a.source_balance_id === b.balance_id)
                  );
                  return {
                    value: b.balance_id,
                    label: `${b.packer_name} (${b.size_code})`,
                    code: b.lot_number,
                    meta: `${cap.maxAllowable}/${b.outstanding_qty} pcs flaggable`,
                  };
                })}
              />
            </div>
            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="text-[11px] text-[#9aa5b4]">Quantity</label>
                {selectedBalanceCap.maxAllowable > 0 && form.qty !== selectedBalanceCap.maxAllowable && (
                  <button
                    type="button"
                    onClick={() => setForm((p) => ({ ...p, qty: selectedBalanceCap.maxAllowable }))}
                    className="text-[10px] font-mono text-[#93c5fd] hover:underline"
                  >
                    Fill Max ({selectedBalanceCap.maxAllowable})
                  </button>
                )}
              </div>
              <CalcNumberInput
                integerOnly
                min={1}
                max={Math.max(1, selectedBalanceCap.maxAllowable)}
                value={form.qty}
                onChange={(v) => setForm({ ...form, qty: v })}
              />
              {selectedBalance && createQtyInvalid && (
                <p className="mt-1 text-[10px] font-mono text-amber-300">
                  {selectedBalanceCap.maxAllowable === 0
                    ? 'All open pieces already flagged'
                    : `Max flaggable: ${selectedBalanceCap.maxAllowable} pcs`}
                </p>
              )}
            </div>
            <div>
              <label className={labelCls}>Alteration Reason *</label>
              <input
                list="alt-reasons-list"
                className={fieldCls}
                value={form.reason}
                onChange={(e) => setForm({ ...form, reason: e.target.value })}
                placeholder="Select or type reason..."
              />
              <datalist id="alt-reasons-list">
                {reasons.map((r) => (
                  <option key={r.reason_id} value={r.name} />
                ))}
              </datalist>
            </div>
            <button
              type="submit"
              disabled={creatingAlt || !balances.length || createQtyInvalid || !form.reason.trim()}
              className="h-9 px-4 text-xs font-medium text-white bg-[#2563eb] hover:bg-[#1d4ed8] disabled:opacity-50 rounded whitespace-nowrap"
            >
              {creatingAlt ? 'Flagging...' : 'Flag For Alteration'}
            </button>
          </form>

          <div className="border border-[#262d38] rounded-md bg-[#151921] overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-[#12161d] text-[#9aa5b4] border-b border-[#262d38]">
                <tr>
                  <th className="text-left font-medium px-4 py-2.5">Lot · Size</th>
                  <th className="text-left font-medium px-4 py-2.5">Packer</th>
                  <th className="text-left font-medium px-4 py-2.5">Orig. Stitcher</th>
                  <th className="text-right font-medium px-4 py-2.5">Progress (Ret / Total)</th>
                  <th className="text-left font-medium px-4 py-2.5">Reason</th>
                  <th className="text-right font-medium px-4 py-2.5">Alt Rate</th>
                  <th className="text-left font-medium px-4 py-2.5">Stitcher / Status</th>
                  <th className="text-right font-medium px-4 py-2.5">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#262d38]">
                {filteredAlterations.map((a) => {
                  const returned = a.returned_qty ?? 0;
                  const remaining = a.remaining_qty ?? Math.max(0, a.qty - returned);
                  const suggestedOrigId =
                    a.original_stitcher_id && stitchers.some((s) => s.worker_id === a.original_stitcher_id)
                      ? a.original_stitcher_id
                      : '';
                  const chosenStitcher = selectedWorker[a.alteration_id] ?? suggestedOrigId;
                  const isSuggestedOrig = Boolean(suggestedOrigId && chosenStitcher === suggestedOrigId && !selectedWorker[a.alteration_id]);
                  return (
                    <tr key={a.alteration_id} className="perf-row hover:bg-[#1b2029]/60">
                      <td className="px-4 py-3 font-mono">
                        <button
                          type="button"
                          onClick={() => navigateTo({ view: 'lots', search: a.lot_number })}
                          className="text-[#93c5fd] hover:underline"
                        >
                          {a.lot_number}
                        </button>{' '}
                        · {a.size_code}
                      </td>
                      <td className="px-4 py-3">
                        <button
                          type="button"
                          onClick={() => navigateTo({ view: 'packer-balance', search: a.packer_name })}
                          className="hover:text-[#93c5fd] hover:underline"
                        >
                          {a.packer_name}
                        </button>
                      </td>
                      <td className="px-4 py-3 text-[#9aa5b4]">{a.original_stitcher_name ?? '—'}</td>
                      <td className="px-4 py-3 text-right font-mono tabular-nums">
                        <span className="text-[#e6edf3]">{formatNumber(returned)}</span> / {formatNumber(a.qty)}
                        <div className="text-[10px] text-amber-300">{remaining} open</div>
                      </td>
                      <td className="px-4 py-3 text-[#c9d1d9]">{a.reason}</td>
                      <td className="px-4 py-3 text-right font-mono tabular-nums">
                        {a.alteration_rate_snapshot > 0
                          ? `${formatCurrency(a.alteration_rate_snapshot)}${rateBasisShort(a.alteration_rate_basis_snapshot)}`
                          : '—'}
                      </td>
                      <td className="px-4 py-3">
                        {a.status === 'PENDING' ? (
                          <div className="min-w-[180px]">
                            <HybridSelect
                              value={chosenStitcher}
                              onChange={(wid) => setSelectedWorker({ ...selectedWorker, [a.alteration_id]: wid })}
                              clearable={false}
                              hintText={isSuggestedOrig ? 'Orig. stitcher suggested · Editable' : null}
                              placeholder="Select stitcher..."
                              options={stitchers.map((w) => ({
                                value: w.worker_id,
                                label: w.name,
                                code: w.code,
                                meta: w.worker_id === a.original_stitcher_id ? 'Orig. Stitcher' : 'Stitcher',
                              }))}
                            />
                          </div>
                        ) : (
                          <span
                            className={
                              a.status === 'CORRECTED_RETURNED' ? 'text-emerald-300' : 'text-amber-300'
                            }
                          >
                            {a.alteration_worker_name} · {a.status.replace('_', ' ')}
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-right">
                        {a.status === 'PENDING' && (
                          <button
                            type="button"
                            disabled={!chosenStitcher || assigningId === a.alteration_id}
                            onClick={() => void assign(a)}
                            className="px-3 py-1.5 text-[11px] font-medium text-white bg-[#2563eb] hover:bg-[#1d4ed8] disabled:opacity-50 rounded whitespace-nowrap"
                          >
                            {assigningId === a.alteration_id ? 'Assigning...' : 'Assign Stitcher'}
                          </button>
                        )}
                        {(a.status === 'IN_STITCHING' || a.status === 'PARTIALLY_RETURNED') && (
                          <button
                            type="button"
                            onClick={() => openReturnModal(a)}
                            className="px-3 py-1.5 text-[11px] font-medium text-white bg-emerald-600 hover:bg-emerald-500 rounded whitespace-nowrap"
                          >
                            Return to Packing
                          </button>
                        )}
                        {a.status === 'CORRECTED_RETURNED' && (
                          <span className="text-[11px] text-emerald-300 font-mono">Closed</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
                {filteredAlterations.length === 0 && (
                  <tr>
                    <td colSpan={8} className="px-4 py-10 text-center text-[#9aa5b4]">
                      No matching alteration cases found.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </>
      )}

      {tab === 'defects' && (
        <div className="space-y-3">
          <div className="p-3 bg-[#151921] border border-[#262d38] rounded text-xs text-[#9aa5b4]">
            Defective pieces logged at Packing 3-Way Inspection or other stages are tracked separately here with capped penalty attribution. Penalties never reduce already-paid earnings.
          </div>
          <div className="border border-[#262d38] rounded-md bg-[#151921] overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-[#12161d] text-[#9aa5b4] border-b border-[#262d38]">
                <tr>
                  <th className="text-left font-medium px-4 py-2.5">Date</th>
                  <th className="text-left font-medium px-4 py-2.5">Lot · Product</th>
                  <th className="text-left font-medium px-4 py-2.5">Stage · Size</th>
                  <th className="text-left font-medium px-4 py-2.5">Worker</th>
                  <th className="text-left font-medium px-4 py-2.5">Defect Category</th>
                  <th className="text-right font-medium px-4 py-2.5">Defective Qty</th>
                  <th className="text-right font-medium px-4 py-2.5">Assessed / Deducted</th>
                  <th className="text-left font-medium px-4 py-2.5">Attribution</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#262d38]">
                {filteredDefects.map((d) => (
                  <tr key={d.defect_id} className="perf-row hover:bg-[#1b2029]/60">
                    <td className="px-4 py-2.5 font-mono text-[#9aa5b4]">{formatDate(d.created_at)}</td>
                    <td className="px-4 py-2.5">
                      <button
                        type="button"
                        onClick={() => navigateTo({ view: 'lots', search: d.lot_number })}
                        className="font-mono text-[#93c5fd] hover:underline"
                      >
                        {d.lot_number}
                      </button>{' '}
                      · {d.product_name}
                    </td>
                    <td className="px-4 py-2.5 font-mono text-[#9aa5b4]">
                      {stageLabel(d.stage)} · {d.size_code}
                    </td>
                    <td className="px-4 py-2.5">
                      <button
                        type="button"
                        onClick={() => navigateTo({ view: 'worker-pay', search: d.worker_name })}
                        className="hover:text-[#93c5fd] hover:underline"
                      >
                        {d.worker_name}
                      </button>
                    </td>
                    <td className="px-4 py-2.5 text-[#c9d1d9]">{d.defect_type}</td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums text-red-300 font-semibold">
                      {formatNumber(d.qty)}
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                      <div>{formatCurrency(d.penalty_amount)}</div>
                      {d.actual_deducted_amount !== undefined && d.penalty_amount > 0 && d.actual_deducted_amount !== d.penalty_amount && (
                        <div className="text-[10px] text-amber-300">
                          Deducted: {formatCurrency(d.actual_deducted_amount)}
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-2.5 font-mono text-[11px] text-[#9aa5b4]">
                      {(d.attribution_status || d.status).replace(/_/g, ' ')}
                    </td>
                  </tr>
                ))}
                {filteredDefects.length === 0 && (
                  <tr>
                    <td colSpan={8} className="px-4 py-10 text-center text-[#9aa5b4]">
                      No matching defective pieces logged.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* PARTIAL ALTERATION RETURN MODAL */}
      <Modal
        open={Boolean(returnTarget)}
        onClose={() => setReturnTarget(null)}
        title="Return Corrected Pieces to Packing"
        subtitle={
          returnTarget
            ? `${returnTarget.lot_number} · Size ${returnTarget.size_code} · Open: ${
                returnTarget.remaining_qty ?? Math.max(0, returnTarget.qty - (returnTarget.returned_qty ?? 0))
              } of ${returnTarget.qty} pcs`
            : ''
        }
        maxWidth="max-w-md"
      >
        {returnTarget && (
          <div className="space-y-4 text-xs">
            <p className="text-[#9aa5b4]">
              Supports partial or full returns. Re-evaluates linked Stitcher holds proportionally and accrues rework earnings at{' '}
              <strong className="font-mono text-[#e6edf3]">
                {formatCurrency(returnTarget.alteration_rate_snapshot)}
                {rateBasisShort(returnTarget.alteration_rate_basis_snapshot)}
              </strong>{' '}
              without creating Stitcher physical balance.
            </p>
            <div>
              <label className={labelCls}>
                Return Quantity (1 to {returnRemainingMax})
              </label>
              <CalcNumberInput
                integerOnly
                min={1}
                max={returnRemainingMax}
                value={returnQty}
                onChange={setReturnQty}
              />
              {returnQtyInvalid && (
                <p className="mt-1 text-[10px] font-mono text-amber-300">
                  Enter between 1 and {returnRemainingMax} pcs
                </p>
              )}
            </div>
            <div className="p-2.5 bg-[#0e1116] border border-[#262d38] rounded flex items-center justify-between text-[11px]">
              <span className="text-[#9aa5b4]">Estimated Rework Earnings ({returnTarget.alteration_worker_name})</span>
              <span className="font-mono tabular-nums text-emerald-300 font-semibold">
                {formatCurrency(estimatedReworkPay)}
              </span>
            </div>
            {returnTarget.source_balance_id && (
              <label className="flex items-start gap-2 p-2.5 bg-[#0e1116] border border-[#262d38] rounded cursor-pointer">
                <input
                  type="checkbox"
                  checked={reconcilePackerBalance}
                  onChange={(e) => setReconcilePackerBalance(e.target.checked)}
                  className="mt-0.5"
                />
                <span className="text-[11px] text-[#c9d1d9]">
                  Also reduce the linked Packer piece balance by {returnQty} corrected pc(s) immediately (uncheck if pieces stay with the packer for later FIFO reconciliation).
                </span>
              </label>
            )}
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setReturnTarget(null)}
                className="px-3.5 py-2 bg-[#1b2029] border border-[#262d38] rounded"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={returningAlt || returnQtyInvalid}
                onClick={() => void submitReturn()}
                className="px-4 py-2 font-medium text-white bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 rounded whitespace-nowrap"
              >
                {returningAlt ? 'Returning...' : `Confirm Return (${returnQty} pcs)`}
              </button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
