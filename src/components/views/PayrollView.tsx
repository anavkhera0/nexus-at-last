import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, RotateCcw, Users } from 'lucide-react';
import { useNexusStore } from '../../hooks/useNexusStore';
import { apiRequest, getCachedApi } from '../../lib/api';
import { computePayrollSuggestions, resolvePreferredPaymentMode } from '../../lib/autofill';
import { categoryLabel, formatCurrency, formatDate, stageLabel } from '../../lib/validation';
import { CalcNumberInput } from '../ui/CalcNumberInput';
import { HybridSelect } from '../ui/HybridSelect';
import { Modal } from '../ui/Modal';

interface WorkerRow {
  worker_id: string;
  code: string;
  name: string;
  primary_category: string;
  preferred_payment_mode?: string | null;
  total_payable: number;
  total_held: number;
  total_paid: number;
  advance_balance: number;
}

interface PayableEarningRow {
  earning_id: string;
  lot_number: string;
  product_name: string;
  stage: string;
  qty: number;
  payable_amount: number;
  rate_explain?: string;
}

interface PaymentRow {
  payment_id: string;
  worker_name: string;
  total_paid: number;
  advance_recovered: number;
  payment_mode: string;
  reference: string;
  payment_date: string;
  sync_status: string;
}

interface AdvanceRow {
  advance_id: string;
  worker_name: string;
  amount: number;
  recovered_amount: number;
  remaining_amount: number;
  payment_mode: string;
  reference: string;
  advance_date: string;
  status: string;
  reversal_reason?: string | null;
}

interface BulkDraftRow {
  selected: boolean;
  cash: number;
  recovery: number;
}

function makeIdempKey(): string {
  return typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID()
    : `idp-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function PayrollView() {
  const { session, companyEpoch, notify, navigateTo, navigationTarget, clearNavigationTarget } = useNexusStore();
  const [mode, setMode] = useState<'single' | 'bulk'>('single');
  const [workers, setWorkers] = useState<WorkerRow[]>(
    () => getCachedApi<{ workers: WorkerRow[] }>('/workers')?.workers ?? []
  );
  const [payments, setPayments] = useState<PaymentRow[]>(
    () => getCachedApi<{ payments: PaymentRow[] }>('/payments')?.payments ?? []
  );
  const [advances, setAdvances] = useState<AdvanceRow[]>(
    () => getCachedApi<{ advances: AdvanceRow[] }>('/advances')?.advances ?? []
  );

  const [paymentModes, setPaymentModes] = useState<string[]>(() => {
    const cached = getCachedApi<{ settings: { payment_modes?: string[] } }>('/settings/holds');
    return cached?.settings?.payment_modes?.length ? cached.settings.payment_modes : ['Cash', 'Bank', 'UPI'];
  });
  const [maxRecoveryPct, setMaxRecoveryPct] = useState(() => {
    const cached = getCachedApi<{ settings: { max_advance_recovery_pct?: number } }>('/settings/holds');
    return Number(cached?.settings?.max_advance_recovery_pct ?? 50);
  });
  const [allowPartialPayments, setAllowPartialPayments] = useState(() => {
    const cached = getCachedApi<{ settings: { allow_partial_payments?: boolean } }>('/settings/holds');
    return cached?.settings?.allow_partial_payments !== false;
  });

  const [payForm, setPayForm] = useState({ worker_id: '', amount: 0, advance_recovery: 0, payment_mode: 'Cash', reference: '' });
  const [advForm, setAdvForm] = useState({ worker_id: '', amount: 500, payment_mode: 'Cash', reference: '' });
  const [payableEarnings, setPayableEarnings] = useState<PayableEarningRow[]>([]);
  const [selectedEarningIds, setSelectedEarningIds] = useState<string[]>([]);
  const [allowRecoveryOverride, setAllowRecoveryOverride] = useState(false);
  const [confirmModalOpen, setConfirmModalOpen] = useState(false);

  // Submission locks & idempotency keys
  const [paying, setPaying] = useState(false);
  const [issuingAdv, setIssuingAdv] = useState(false);
  const payKeyRef = useRef(makeIdempKey());
  const advKeyRef = useRef(makeIdempKey());

  // Bulk payroll run state
  const [bulkMode, setBulkMode] = useState('Cash');
  const [bulkDrafts, setBulkDrafts] = useState<Record<string, BulkDraftRow>>({});
  const [bulkRunning, setBulkRunning] = useState(false);

  // Reverse advance modal
  const [reverseAdvTarget, setReverseAdvTarget] = useState<AdvanceRow | null>(null);
  const [reverseAdvReason, setReverseAdvReason] = useState('');
  const [reversingAdv, setReversingAdv] = useState(false);

  const load = useCallback(async () => {
    try {
      const [wRes, pRes, aRes, sRes] = await Promise.all([
        apiRequest<{ workers: WorkerRow[] }>('/workers'),
        apiRequest<{ payments: PaymentRow[] }>('/payments'),
        apiRequest<{ advances: AdvanceRow[] }>('/advances'),
        apiRequest<{ settings: { payment_modes?: string[]; max_advance_recovery_pct?: number; allow_partial_payments?: boolean } }>('/settings/holds'),
      ]);
      setWorkers(wRes.workers);
      setPayments(pRes.payments);
      setAdvances(aRes.advances);
      const modes = sRes.settings.payment_modes?.length ? sRes.settings.payment_modes : ['Cash', 'Bank', 'UPI'];
      const pct = Number(sRes.settings.max_advance_recovery_pct ?? 50);
      setPaymentModes(modes);
      setBulkMode((prev) => (modes.includes(prev) ? prev : modes[0]));
      setMaxRecoveryPct(pct);
      setAllowPartialPayments(sRes.settings.allow_partial_payments !== false);

      if (wRes.workers.length) {
        const firstW = wRes.workers[0];
        const pref = resolvePreferredPaymentMode({
          workerPreferredMode: firstW.preferred_payment_mode,
          availableModes: modes,
        }).mode;
        setPayForm((p) => (p.worker_id ? p : { ...p, worker_id: firstW.worker_id, payment_mode: pref }));
        setAdvForm((p) => (p.worker_id ? p : { ...p, worker_id: firstW.worker_id, payment_mode: pref }));
      }

      const nextBulk: Record<string, BulkDraftRow> = {};
      for (const w of wRes.workers) {
        if (w.total_payable > 0) {
          const sug = computePayrollSuggestions({
            payableTotal: w.total_payable,
            advanceBalance: w.advance_balance,
            maxRecoveryPct: pct,
          });
          nextBulk[w.worker_id] = {
            selected: false,
            cash: sug.fullWithMaxRecovery.cash,
            recovery: sug.fullWithMaxRecovery.recovery,
          };
        }
      }
      setBulkDrafts(nextBulk);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to load payroll data');
    }
  }, [notify]);

  useEffect(() => {
    void load();
  }, [companyEpoch, session?.active_company?.company_id, load]);

  useEffect(() => {
    if (!navigationTarget || navigationTarget.view !== 'payroll') return;
    if (navigationTarget.workerId) {
      const targetW = workers.find((w) => w.worker_id === navigationTarget.workerId);
      const pref = resolvePreferredPaymentMode({
        workerPreferredMode: targetW?.preferred_payment_mode,
        availableModes: paymentModes,
      }).mode;
      setPayForm((p) => ({ ...p, worker_id: navigationTarget.workerId!, amount: 0, advance_recovery: 0, payment_mode: pref }));
      setAllowRecoveryOverride(false);
    }
    clearNavigationTarget();
  }, [navigationTarget, workers, paymentModes, clearNavigationTarget]);

  useEffect(() => {
    if (!payForm.worker_id) {
      setPayableEarnings([]);
      setSelectedEarningIds([]);
      return;
    }
    apiRequest<{ earnings: PayableEarningRow[] }>(`/workers/${payForm.worker_id}/ledger`)
      .then((res) => {
        const unpaid = res.earnings.filter((e) => Number(e.payable_amount) > 0);
        setPayableEarnings(unpaid);
        setSelectedEarningIds([]);
      })
      .catch(() => setPayableEarnings([]));
  }, [payForm.worker_id, payments.length]);

  useEffect(() => {
    payKeyRef.current = makeIdempKey();
  }, [payForm.worker_id, payForm.amount, payForm.advance_recovery, selectedEarningIds, allowRecoveryOverride]);

  useEffect(() => {
    advKeyRef.current = makeIdempKey();
  }, [advForm.worker_id, advForm.amount, advForm.reference]);

  const selectedPayWorker = workers.find((w) => w.worker_id === payForm.worker_id);
  const canPay = Boolean(session?.active_company?.permissions.managePayments);
  // Fixed permission check: use overrideAdvanceRecoveryCap directly
  const canOverrideCap = Boolean(session?.active_company?.permissions.overrideAdvanceRecoveryCap);
  const canReverseAdvances = Boolean(session?.active_company?.permissions.reverseEntries);

  const selectedPayableTotal = useMemo(() => {
    if (selectedEarningIds.length === 0) return selectedPayWorker?.total_payable ?? 0;
    return payableEarnings
      .filter((e) => selectedEarningIds.includes(e.earning_id))
      .reduce((s, e) => s + Number(e.payable_amount), 0);
  }, [selectedEarningIds, payableEarnings, selectedPayWorker]);

  const totalSettled = Math.round((Number(payForm.amount) + Number(payForm.advance_recovery)) * 100) / 100;
  const maxAllowedRecovery = Math.round(((totalSettled * maxRecoveryPct) / 100) * 100) / 100;
  const recoveryExceedsCap = payForm.advance_recovery > maxAllowedRecovery + 0.01;

  const payrollSuggestions = useMemo(
    () =>
      computePayrollSuggestions({
        payableTotal: selectedPayableTotal,
        advanceBalance: selectedPayWorker?.advance_balance ?? 0,
        maxRecoveryPct,
      }),
    [selectedPayableTotal, selectedPayWorker?.advance_balance, maxRecoveryPct]
  );

  const autoFillMaxRecovery = () => {
    if (selectedPayableTotal <= 0) return;
    setPayForm((p) => ({
      ...p,
      advance_recovery: payrollSuggestions.fullWithMaxRecovery.recovery,
      amount: payrollSuggestions.fullWithMaxRecovery.cash,
    }));
    setAllowRecoveryOverride(false);
  };

  const autoFillCashOnly = () => {
    if (selectedPayableTotal <= 0) return;
    setPayForm((p) => ({
      ...p,
      advance_recovery: payrollSuggestions.fullCashOnly.recovery,
      amount: payrollSuggestions.fullCashOnly.cash,
    }));
    setAllowRecoveryOverride(false);
  };

  const openPaymentPreview = (e: React.FormEvent) => {
    e.preventDefault();
    if (!payForm.worker_id || totalSettled <= 0) {
      notify('error', 'Select a worker and enter a positive payment or advance recovery amount.');
      return;
    }
    if (totalSettled > selectedPayableTotal + 0.01) {
      notify('error', `Settlement (${formatCurrency(totalSettled)}) exceeds eligible payable balance (${formatCurrency(selectedPayableTotal)}).`);
      return;
    }
    if (!allowPartialPayments && totalSettled < selectedPayableTotal - 0.01) {
      notify('error', `Partial payments are disabled in Settings. Settle the full payable balance (${formatCurrency(selectedPayableTotal)}).`);
      return;
    }
    if (recoveryExceedsCap && !allowRecoveryOverride) {
      notify('error', `Advance recovery exceeds ${maxRecoveryPct}% policy cap (${formatCurrency(maxAllowedRecovery)}). Enable supervisor override or reduce recovery.`);
      return;
    }
    setConfirmModalOpen(true);
  };

  const confirmAndPostPayment = async () => {
    if (paying) return;
    setPaying(true);
    try {
      const res = await apiRequest<{ settled: number }>('/payments', {
        method: 'POST',
        headers: { 'Idempotency-Key': payKeyRef.current },
        body: {
          ...payForm,
          amount: Number(payForm.amount),
          advance_recovery: Number(payForm.advance_recovery),
          earning_ids: selectedEarningIds.length > 0 ? selectedEarningIds : undefined,
          allow_recovery_override: allowRecoveryOverride,
        },
      });
      notify('success', `Posted worker payment settlement (${formatCurrency(res.settled)}).`);
      setConfirmModalOpen(false);
      setPayForm((p) => ({ ...p, amount: 0, advance_recovery: 0, reference: '' }));
      setSelectedEarningIds([]);
      setAllowRecoveryOverride(false);
      payKeyRef.current = makeIdempKey();
      await load();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Payment rejected');
    } finally {
      setPaying(false);
    }
  };

  const postAdvance = async (e: React.FormEvent) => {
    e.preventDefault();
    if (issuingAdv) return;
    setIssuingAdv(true);
    try {
      await apiRequest('/advances', {
        method: 'POST',
        headers: { 'Idempotency-Key': advKeyRef.current },
        body: { ...advForm, amount: Number(advForm.amount) },
      });
      notify('success', `Recorded worker advance (${formatCurrency(advForm.amount)}).`);
      setAdvForm((p) => ({ ...p, reference: '' }));
      advKeyRef.current = makeIdempKey();
      await load();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Advance rejected');
    } finally {
      setIssuingAdv(false);
    }
  };

  const confirmReverseAdvance = async () => {
    if (!reverseAdvTarget || reverseAdvReason.trim().length < 3) return;
    setReversingAdv(true);
    try {
      await apiRequest(`/advances/${reverseAdvTarget.advance_id}/reverse`, {
        method: 'POST',
        body: { reason: reverseAdvReason.trim() },
      });
      notify('success', `Reversed advance ${reverseAdvTarget.reference || ''} for ${reverseAdvTarget.worker_name}.`);
      setReverseAdvTarget(null);
      setReverseAdvReason('');
      await load();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Could not reverse advance');
    } finally {
      setReversingAdv(false);
    }
  };

  const eligibleBulkWorkers = useMemo(() => workers.filter((w) => w.total_payable > 0), [workers]);

  const bulkSummary = useMemo(() => {
    let count = 0;
    let totalCash = 0;
    let totalRec = 0;
    for (const w of eligibleBulkWorkers) {
      const d = bulkDrafts[w.worker_id];
      if (d?.selected && d.cash + d.recovery > 0) {
        count += 1;
        totalCash += d.cash;
        totalRec += d.recovery;
      }
    }
    return { count, totalCash: Math.round(totalCash * 100) / 100, totalRec: Math.round(totalRec * 100) / 100 };
  }, [eligibleBulkWorkers, bulkDrafts]);

  const runBulkPayroll = async () => {
    if (bulkRunning || !canPay) return;
    const targets = eligibleBulkWorkers.filter((w) => {
      const d = bulkDrafts[w.worker_id];
      return d?.selected && d.cash + d.recovery > 0;
    });
    if (targets.length === 0) return;

    setBulkRunning(true);
    let succeeded = 0;
    let failed = 0;
    let firstError = '';
    const batchId = makeIdempKey();

    for (const w of targets) {
      const d = bulkDrafts[w.worker_id];
      try {
        await apiRequest('/payments/settle', {
          method: 'POST',
          headers: { 'Idempotency-Key': `${batchId}-${w.worker_id}` },
          body: {
            worker_id: w.worker_id,
            amount: Number(d.cash),
            advance_recovery: Number(d.recovery),
            payment_mode: bulkMode,
            reference: `BULK-${new Date().toISOString().slice(0, 10)}`,
          },
        });
        succeeded += 1;
      } catch (err) {
        failed += 1;
        if (!firstError) firstError = `${w.name}: ${err instanceof Error ? err.message : 'failed'}`;
      }
    }

    setBulkRunning(false);
    if (failed === 0) {
      notify('success', `Bulk payroll settled ${succeeded} worker(s) totaling ${formatCurrency(bulkSummary.totalCash + bulkSummary.totalRec)}.`);
    } else {
      notify('error', `Settled ${succeeded}, failed ${failed}. First issue: ${firstError}`);
    }
    await load();
  };

  const toggleEarningSelect = (id: string) => {
    setSelectedEarningIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const fieldCls = 'w-full h-9 px-3 bg-[#0e1116] border border-[#262d38] rounded text-xs text-[#e6edf3] focus:outline-none focus:border-[#3b82f6]';
  const labelCls = 'block text-[11px] text-[#9aa5b4] mb-1';

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#262d38] pb-3">
        <div>
          <h1 className="text-lg font-semibold text-[#e6edf3]">Payroll, Payments & Worker Advances</h1>
          <p className="text-xs text-[#9aa5b4]">
            Only eligible unpaid payable amounts can be settled. Held earnings remain locked until Piece/Lot release gates pass.
          </p>
        </div>
        <div className="flex bg-[#151921] border border-[#262d38] rounded p-0.5 text-xs">
          <button
            type="button"
            onClick={() => setMode('single')}
            className={`px-3 py-1.5 rounded ${mode === 'single' ? 'bg-[#262d38] text-white font-medium' : 'text-[#9aa5b4]'}`}
          >
            Single Payment & Advances
          </button>
          <button
            type="button"
            onClick={() => setMode('bulk')}
            className={`px-3 py-1.5 rounded flex items-center gap-1.5 ${mode === 'bulk' ? 'bg-[#262d38] text-white font-medium' : 'text-[#9aa5b4]'}`}
          >
            <Users className="w-3.5 h-3.5" />
            <span>Bulk Payroll Run ({eligibleBulkWorkers.length})</span>
          </button>
        </div>
      </div>

      {mode === 'single' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <form onSubmit={openPaymentPreview} className="p-4 bg-[#151921] border border-[#262d38] rounded-md space-y-3">
            <div className="flex items-start justify-between gap-2">
              <div>
                <h2 className="text-sm font-medium text-[#e6edf3]">Pay Worker (Full or Partial)</h2>
                <p className="text-[11px] text-[#9aa5b4]">
                  Prevents overpayment, respects max advance recovery cap ({maxRecoveryPct}%), and verifies settlement preview.
                </p>
              </div>
              {selectedPayWorker && (
                <div className="text-right text-[11px] font-mono tabular-nums shrink-0">
                  <div className="text-[#93c5fd]">Payable: {formatCurrency(selectedPayableTotal)}</div>
                  <div className="text-amber-300">Held: {formatCurrency(selectedPayWorker.total_held)}</div>
                </div>
              )}
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className={labelCls}>Worker *</label>
                <HybridSelect
                  value={payForm.worker_id}
                  onChange={(val) => {
                    const nextW = workers.find((w) => w.worker_id === val);
                    const pref = resolvePreferredPaymentMode({
                      workerPreferredMode: nextW?.preferred_payment_mode,
                      lastUsedMode: payForm.payment_mode,
                      availableModes: paymentModes,
                    }).mode;
                    setPayForm((p) => ({ ...p, worker_id: val, amount: 0, advance_recovery: 0, payment_mode: pref }));
                    setSelectedEarningIds([]);
                    setAllowRecoveryOverride(false);
                  }}
                  recentKey="payroll_workers"
                  clearable={false}
                  hintText={
                    selectedPayWorker?.preferred_payment_mode
                      ? `Preferred mode: ${selectedPayWorker.preferred_payment_mode} · Editable`
                      : null
                  }
                  placeholder="Select worker..."
                  options={workers.map((w) => ({
                    value: w.worker_id,
                    label: w.name,
                    code: w.code,
                    meta: `Payable ${formatCurrency(w.total_payable)}`,
                  }))}
                />
              </div>
              <div>
                <label className={labelCls}>Payment Mode</label>
                <select className={fieldCls} value={payForm.payment_mode} onChange={(e) => setPayForm({ ...payForm, payment_mode: e.target.value })}>
                  {paymentModes.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className={labelCls}>Cash / Bank / UPI Amount (₹)</label>
                <CalcNumberInput
                  min={0}
                  value={payForm.amount}
                  ariaLabel="Payment Amount"
                  onChange={(val) => setPayForm((p) => ({ ...p, amount: val }))}
                />
              </div>
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-[11px] text-[#9aa5b4]">
                    Adv. Recovery · Open {formatCurrency(selectedPayWorker?.advance_balance ?? 0)}
                  </label>
                  {(selectedPayWorker?.advance_balance ?? 0) > 0 && selectedPayableTotal > 0 && (
                    <button
                      type="button"
                      onClick={autoFillMaxRecovery}
                      className="text-[10px] text-[#93c5fd] hover:underline"
                    >
                      Auto-fill Max Allowed
                    </button>
                  )}
                </div>
                <CalcNumberInput
                  min={0}
                  max={selectedPayWorker?.advance_balance ?? 0}
                  value={payForm.advance_recovery}
                  ariaLabel="Advance Recovery"
                  onChange={(val) => setPayForm((p) => ({ ...p, advance_recovery: val }))}
                />
              </div>
              <div className="col-span-2">
                <label className={labelCls}>Reference / Voucher Note</label>
                <input
                  className={fieldCls}
                  value={payForm.reference}
                  onChange={(e) => setPayForm({ ...payForm, reference: e.target.value })}
                  placeholder="Auto-generated if left blank"
                />
              </div>
            </div>

            {selectedPayableTotal > 0 && (
              <div className="flex flex-wrap items-center gap-2 text-[11px]">
                <button
                  type="button"
                  onClick={autoFillMaxRecovery}
                  className="px-2.5 py-1 bg-[#1b2029] hover:bg-[#232935] border border-[#262d38] rounded text-[#93c5fd] font-mono"
                >
                  Pay Full + Max Recovery ({formatCurrency(payrollSuggestions.fullWithMaxRecovery.cash)} cash / {formatCurrency(payrollSuggestions.fullWithMaxRecovery.recovery)} rec)
                </button>
                <button
                  type="button"
                  onClick={autoFillCashOnly}
                  className="px-2.5 py-1 bg-[#1b2029] hover:bg-[#232935] border border-[#262d38] rounded text-[#e6edf3] font-mono"
                >
                  Pay Full Cash Only ({formatCurrency(payrollSuggestions.fullCashOnly.cash)})
                </button>
              </div>
            )}

            {payableEarnings.length > 0 && (
              <div className="p-2.5 bg-[#0e1116] border border-[#262d38] rounded space-y-1.5">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-[#9aa5b4]">
                    Optional: Pick Specific Unpaid Earnings ({selectedEarningIds.length === 0 ? 'All FIFO' : `${selectedEarningIds.length} selected`})
                  </span>
                  {selectedEarningIds.length > 0 && (
                    <button type="button" onClick={() => setSelectedEarningIds([])} className="text-[#93c5fd] hover:underline">
                      Clear (Use All FIFO)
                    </button>
                  )}
                </div>
                <div className="max-h-28 overflow-y-auto divide-y divide-[#262d38]">
                  {payableEarnings.map((er) => (
                    <label key={er.earning_id} className="flex items-center justify-between gap-2 py-1 text-[11px] cursor-pointer">
                      <span className="flex items-center gap-2 min-w-0">
                        <input
                          type="checkbox"
                          checked={selectedEarningIds.includes(er.earning_id)}
                          onChange={() => toggleEarningSelect(er.earning_id)}
                        />
                        <button
                          type="button"
                          onClick={(e) => {
                            e.preventDefault();
                            navigateTo({ view: 'lots', search: er.lot_number });
                          }}
                          className="font-mono text-[#93c5fd] hover:underline"
                        >
                          {er.lot_number}
                        </button>
                        <span className="text-[#9aa5b4] truncate">
                          {stageLabel(er.stage)} · {er.product_name}
                        </span>
                      </span>
                      <span className="font-mono text-[#93c5fd] shrink-0">{formatCurrency(er.payable_amount)}</span>
                    </label>
                  ))}
                </div>
              </div>
            )}

            {recoveryExceedsCap && (
              <div className="p-2.5 bg-amber-500/10 border border-amber-500/30 rounded text-[11px] text-amber-200 space-y-1.5">
                <div className="flex items-center gap-1.5 font-medium">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                  <span>
                    Recovery exceeds {maxRecoveryPct}% cap (Max {formatCurrency(maxAllowedRecovery)} for {formatCurrency(totalSettled)} settlement).
                  </span>
                </div>
                {canOverrideCap ? (
                  <label className="flex items-center gap-2 cursor-pointer text-[#e6edf3]">
                    <input
                      type="checkbox"
                      checked={allowRecoveryOverride}
                      onChange={(e) => setAllowRecoveryOverride(e.target.checked)}
                    />
                    <span>Apply authorized supervisor recovery cap override</span>
                  </label>
                ) : (
                  <p className="text-[10px] text-amber-200/80">Supervisor override permission required to exceed cap.</p>
                )}
              </div>
            )}

            <div className="flex items-center justify-between pt-1">
              <span className="text-[11px] font-mono text-[#9aa5b4]">
                Total Settlement: <strong className="text-[#e6edf3]">{formatCurrency(totalSettled)}</strong>
              </span>
              <button type="submit" disabled={!canPay || paying} className="px-4 py-2 text-xs font-medium text-white bg-[#2563eb] hover:bg-[#1d4ed8] disabled:opacity-50 rounded">
                {canPay ? 'Preview & Confirm Payment' : 'Admin Permission Required'}
              </button>
            </div>
          </form>

          <form onSubmit={(e) => void postAdvance(e)} className="p-4 bg-[#151921] border border-[#262d38] rounded-md space-y-3">
            <div>
              <h2 className="text-sm font-medium text-[#e6edf3]">Issue Worker Advance</h2>
              <p className="text-[11px] text-[#9aa5b4]">Tracked separately from earned wages and recovered safely during payroll runs.</p>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className={labelCls}>Worker *</label>
                <HybridSelect
                  value={advForm.worker_id}
                  onChange={(val) => setAdvForm((p) => ({ ...p, worker_id: val }))}
                  recentKey="advance_workers"
                  clearable={false}
                  placeholder="Select worker..."
                  options={workers.map((w) => ({
                    value: w.worker_id,
                    label: w.name,
                    code: w.code,
                    meta: categoryLabel(w.primary_category),
                  }))}
                />
              </div>
              <div>
                <label className={labelCls}>Payment Mode</label>
                <select className={fieldCls} value={advForm.payment_mode} onChange={(e) => setAdvForm({ ...advForm, payment_mode: e.target.value })}>
                  {paymentModes.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className={labelCls}>Advance Amount (₹)</label>
                <CalcNumberInput
                  min={1}
                  value={advForm.amount}
                  ariaLabel="Advance Amount"
                  onChange={(val) => setAdvForm((p) => ({ ...p, amount: val }))}
                />
              </div>
              <div>
                <label className={labelCls}>Reference</label>
                <input
                  className={fieldCls}
                  value={advForm.reference}
                  onChange={(e) => setAdvForm({ ...advForm, reference: e.target.value })}
                  placeholder="ADV-001"
                />
              </div>
            </div>
            <button type="submit" disabled={!canPay || issuingAdv} className="px-4 py-2 text-xs bg-[#1b2029] hover:bg-[#232935] border border-[#262d38] disabled:opacity-50 rounded">
              {issuingAdv ? 'Recording...' : 'Record Advance'}
            </button>
          </form>
        </div>
      )}

      {mode === 'bulk' && (
        <div className="p-4 bg-[#151921] border border-[#262d38] rounded-md space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-medium text-[#e6edf3]">Bulk Payroll Settlement Run</h2>
              <p className="text-[11px] text-[#9aa5b4]">
                Select workers to settle together. Default values automatically cap advance recovery at {maxRecoveryPct}% of payable.
              </p>
            </div>
            <div className="flex items-center gap-2 text-xs">
              <select className="h-9 px-2.5 bg-[#0e1116] border border-[#262d38] rounded" value={bulkMode} onChange={(e) => setBulkMode(e.target.value)}>
                {paymentModes.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={() =>
                  setBulkDrafts((prev) => {
                    const allSelected = eligibleBulkWorkers.every((w) => prev[w.worker_id]?.selected);
                    const next = { ...prev };
                    for (const w of eligibleBulkWorkers) {
                      if (next[w.worker_id]) next[w.worker_id] = { ...next[w.worker_id], selected: !allSelected };
                    }
                    return next;
                  })
                }
                className="h-9 px-3 bg-[#1b2029] border border-[#262d38] rounded"
              >
                Toggle All
              </button>
            </div>
          </div>

          <div className="border border-[#262d38] rounded overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-[#12161d] text-[#9aa5b4] border-b border-[#262d38]">
                <tr>
                  <th className="px-3 py-2 text-left">Pick</th>
                  <th className="px-3 py-2 text-left">Worker</th>
                  <th className="px-3 py-2 text-right">Payable</th>
                  <th className="px-3 py-2 text-right">Open Adv.</th>
                  <th className="px-3 py-2 text-right">Cash/Bank (₹)</th>
                  <th className="px-3 py-2 text-right">Adv. Recovery (₹)</th>
                  <th className="px-3 py-2 text-right">Row Total</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#262d38]">
                {eligibleBulkWorkers.map((w) => {
                  const d = bulkDrafts[w.worker_id] || { selected: false, cash: 0, recovery: 0 };
                  const rowTotal = Math.round((d.cash + d.recovery) * 100) / 100;
                  const rowCap = Math.round(((rowTotal * maxRecoveryPct) / 100) * 100) / 100;
                  const overCap = d.recovery > rowCap + 0.01;
                  const overPayable = rowTotal > w.total_payable + 0.01;
                  return (
                    <tr key={w.worker_id} className="hover:bg-[#1b2029]/60">
                      <td className="px-3 py-2">
                        <input
                          type="checkbox"
                          checked={d.selected}
                          onChange={(e) =>
                            setBulkDrafts((prev) => ({
                              ...prev,
                              [w.worker_id]: { ...d, selected: e.target.checked },
                            }))
                          }
                        />
                      </td>
                      <td className="px-3 py-2">
                        <div className="font-medium text-[#e6edf3]">{w.name}</div>
                        <div className="text-[10px] font-mono text-[#9aa5b4]">{w.code} · {categoryLabel(w.primary_category)}</div>
                      </td>
                      <td className="px-3 py-2 text-right font-mono text-[#93c5fd]">{formatCurrency(w.total_payable)}</td>
                      <td className="px-3 py-2 text-right font-mono text-[#9aa5b4]">{formatCurrency(w.advance_balance)}</td>
                      <td className="px-3 py-2 text-right">
                        <input
                          type="number"
                          min={0}
                          step="0.01"
                          className="w-24 h-8 px-2 bg-[#0e1116] border border-[#262d38] rounded text-right font-mono"
                          value={d.cash}
                          onChange={(e) =>
                            setBulkDrafts((prev) => ({
                              ...prev,
                              [w.worker_id]: { ...d, cash: Math.max(0, Number(e.target.value) || 0) },
                            }))
                          }
                        />
                      </td>
                      <td className="px-3 py-2 text-right">
                        <input
                          type="number"
                          min={0}
                          max={w.advance_balance}
                          step="0.01"
                          className={`w-24 h-8 px-2 bg-[#0e1116] border rounded text-right font-mono ${overCap ? 'border-amber-400' : 'border-[#262d38]'}`}
                          value={d.recovery}
                          onChange={(e) =>
                            setBulkDrafts((prev) => ({
                              ...prev,
                              [w.worker_id]: { ...d, recovery: Math.max(0, Number(e.target.value) || 0) },
                            }))
                          }
                        />
                      </td>
                      <td className={`px-3 py-2 text-right font-mono font-semibold ${overPayable ? 'text-red-300' : 'text-[#e6edf3]'}`}>
                        {formatCurrency(rowTotal)}
                      </td>
                    </tr>
                  );
                })}
                {eligibleBulkWorkers.length === 0 && (
                  <tr>
                    <td colSpan={7} className="px-4 py-8 text-center text-[#9aa5b4]">
                      No workers currently have payable balances.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-1 text-xs font-mono">
            <div className="text-[#9aa5b4]">
              Selected: <strong className="text-[#e6edf3]">{bulkSummary.count}</strong> · Cash:{' '}
              <strong className="text-emerald-300">{formatCurrency(bulkSummary.totalCash)}</strong> · Recovery:{' '}
              <strong className="text-amber-300">{formatCurrency(bulkSummary.totalRec)}</strong>
            </div>
            <button
              type="button"
              disabled={!canPay || bulkRunning || bulkSummary.count === 0}
              onClick={() => void runBulkPayroll()}
              className="h-9 px-4 text-xs font-sans font-medium text-white bg-[#2563eb] hover:bg-[#1d4ed8] disabled:opacity-50 rounded"
            >
              {bulkRunning ? 'Settling Payroll...' : `Settle ${bulkSummary.count} Selected Worker(s)`}
            </button>
          </div>
        </div>
      )}

      {/* Payment History */}
      <div className="border border-[#262d38] rounded-md bg-[#151921] overflow-x-auto">
        <div className="px-4 py-2.5 border-b border-[#262d38] text-xs font-medium text-[#e6edf3]">Payment History</div>
        <table className="w-full text-xs">
          <thead className="bg-[#12161d] text-[#9aa5b4] border-b border-[#262d38]">
            <tr>
              <th className="text-left font-medium px-4 py-2">Date</th>
              <th className="text-left font-medium px-4 py-2">Worker</th>
              <th className="text-left font-medium px-4 py-2">Reference</th>
              <th className="text-left font-medium px-4 py-2">Mode</th>
              <th className="text-right font-medium px-4 py-2">Cash/Bank Paid</th>
              <th className="text-right font-medium px-4 py-2">Advance Recovered</th>
              <th className="text-left font-medium px-4 py-2">Status</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#262d38]">
            {payments.map((p) => (
              <tr key={p.payment_id}>
                <td className="px-4 py-2.5 font-mono text-[#9aa5b4]">{formatDate(p.payment_date)}</td>
                <td className="px-4 py-2.5 font-medium text-[#e6edf3]">
                  <button
                    type="button"
                    onClick={() => navigateTo({ view: 'worker-pay', search: p.worker_name })}
                    className="hover:text-[#93c5fd] hover:underline"
                  >
                    {p.worker_name}
                  </button>
                </td>
                <td className="px-4 py-2.5 font-mono">{p.reference}</td>
                <td className="px-4 py-2.5 text-[#9aa5b4]">{p.payment_mode}</td>
                <td className="px-4 py-2.5 text-right font-mono tabular-nums text-emerald-300">{formatCurrency(p.total_paid)}</td>
                <td className="px-4 py-2.5 text-right font-mono tabular-nums text-[#9aa5b4]">{formatCurrency(p.advance_recovered)}</td>
                <td className="px-4 py-2.5 font-mono text-emerald-300">{p.sync_status}</td>
              </tr>
            ))}
            {payments.length === 0 && (
              <tr>
                <td colSpan={7} className="px-4 py-8 text-center text-[#9aa5b4]">
                  No worker payments posted yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {/* Advances History */}
      {advances.length > 0 && (
        <div className="border border-[#262d38] rounded-md bg-[#151921] overflow-x-auto">
          <div className="px-4 py-2.5 border-b border-[#262d38] text-xs font-medium text-[#e6edf3]">Worker Advances Receivable</div>
          <table className="w-full text-xs">
            <thead className="bg-[#12161d] text-[#9aa5b4] border-b border-[#262d38]">
              <tr>
                <th className="text-left font-medium px-4 py-2">Date</th>
                <th className="text-left font-medium px-4 py-2">Worker</th>
                <th className="text-left font-medium px-4 py-2">Reference</th>
                <th className="text-right font-medium px-4 py-2">Amount</th>
                <th className="text-right font-medium px-4 py-2">Recovered</th>
                <th className="text-right font-medium px-4 py-2">Remaining</th>
                <th className="text-left font-medium px-4 py-2">Status</th>
                <th className="text-right font-medium px-4 py-2">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#262d38]">
              {advances.map((a) => {
                const canReverseThis = canReverseAdvances && a.status !== 'REVERSED' && a.recovered_amount <= 0;
                return (
                  <tr key={a.advance_id} className={a.status === 'REVERSED' ? 'opacity-60' : ''}>
                    <td className="px-4 py-2 font-mono text-[#9aa5b4]">{formatDate(a.advance_date)}</td>
                    <td className="px-4 py-2 font-medium text-[#e6edf3]">{a.worker_name}</td>
                    <td className="px-4 py-2 font-mono">{a.reference}</td>
                    <td className="px-4 py-2 text-right font-mono tabular-nums">{formatCurrency(a.amount)}</td>
                    <td className="px-4 py-2 text-right font-mono tabular-nums text-[#9aa5b4]">{formatCurrency(a.recovered_amount)}</td>
                    <td className="px-4 py-2 text-right font-mono tabular-nums text-amber-300">{formatCurrency(a.remaining_amount)}</td>
                    <td className="px-4 py-2">
                      <div className={a.status === 'REVERSED' ? 'text-red-300' : 'text-[#9aa5b4]'}>{a.status}</div>
                      {a.reversal_reason && (
                        <div className="text-[10px] text-[#9aa5b4] max-w-[160px] truncate" title={a.reversal_reason}>
                          {a.reversal_reason}
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-2 text-right">
                      {canReverseThis ? (
                        <button
                          type="button"
                          onClick={() => {
                            setReverseAdvTarget(a);
                            setReverseAdvReason('');
                          }}
                          className="px-2.5 py-1 text-[11px] bg-[#1b2029] hover:bg-red-500/15 border border-[#262d38] hover:border-red-500/40 text-red-200 rounded inline-flex items-center gap-1"
                        >
                          <RotateCcw className="w-3 h-3" />
                          <span>Reverse</span>
                        </button>
                      ) : (
                        <span className="text-[#6b7685]">—</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* PAYMENT CONFIRMATION PREVIEW MODAL */}
      <Modal
        open={confirmModalOpen}
        onClose={() => setConfirmModalOpen(false)}
        title="Confirm Worker Payment Settlement"
        subtitle="Verify amounts before posting immutable payroll allocation."
        maxWidth="max-w-md"
      >
        <div className="space-y-3 text-xs">
          <div className="p-3 bg-[#0e1116] border border-[#262d38] rounded space-y-2">
            <div className="flex justify-between">
              <span className="text-[#9aa5b4]">Worker</span>
              <span className="font-medium text-[#e6edf3]">{selectedPayWorker?.name}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-[#9aa5b4]">Payment Mode</span>
              <span className="font-mono text-[#e6edf3]">{payForm.payment_mode}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-[#9aa5b4]">Cash / Bank Disbursed</span>
              <span className="font-mono text-emerald-300">{formatCurrency(payForm.amount)}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-[#9aa5b4]">Advance Recovered</span>
              <span className="font-mono text-amber-300">{formatCurrency(payForm.advance_recovery)}</span>
            </div>
            <div className="flex justify-between pt-2 border-t border-[#262d38] font-semibold">
              <span className="text-[#e6edf3]">Total Payable Settled</span>
              <span className="font-mono text-[#93c5fd]">{formatCurrency(totalSettled)}</span>
            </div>
            <div className="flex justify-between text-[11px] text-[#9aa5b4]">
              <span>Allocation Scope</span>
              <span>{selectedEarningIds.length > 0 ? `${selectedEarningIds.length} selected earning(s)` : 'FIFO across all payable earnings'}</span>
            </div>
          </div>

          <div className="flex items-center gap-1.5 text-[11px] text-emerald-300">
            <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
            <span>Idempotent ledger posting; held earnings remain locked.</span>
          </div>

          <div className="flex justify-end gap-2 pt-1">
            <button type="button" onClick={() => setConfirmModalOpen(false)} className="px-3.5 py-2 bg-[#1b2029] border border-[#262d38] rounded">
              Back
            </button>
            <button
              type="button"
              disabled={paying}
              onClick={() => void confirmAndPostPayment()}
              className="px-4 py-2 font-medium text-white bg-[#2563eb] hover:bg-[#1d4ed8] disabled:opacity-50 rounded"
            >
              {paying ? 'Posting...' : 'Post Payment Now'}
            </button>
          </div>
        </div>
      </Modal>

      {/* REVERSE ADVANCE MODAL */}
      <Modal
        open={Boolean(reverseAdvTarget)}
        onClose={() => setReverseAdvTarget(null)}
        title="Reverse Unrecovered Advance"
        subtitle={reverseAdvTarget ? `${reverseAdvTarget.worker_name} · ${formatCurrency(reverseAdvTarget.amount)}` : ''}
        maxWidth="max-w-md"
      >
        {reverseAdvTarget && (
          <div className="space-y-3 text-xs">
            <p className="text-[#9aa5b4]">
              Only advances with zero recovered amount can be reversed. Reversal decrements the worker’s advance balance and is permanently audited.
            </p>
            <div>
              <label className={labelCls}>Written Reversal Reason (required)</label>
              <textarea
                rows={3}
                className="w-full p-2.5 bg-[#0e1116] border border-[#262d38] rounded text-xs text-[#e6edf3]"
                value={reverseAdvReason}
                onChange={(e) => setReverseAdvReason(e.target.value)}
                placeholder="Explain why this advance entry is being reversed..."
              />
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <button type="button" onClick={() => setReverseAdvTarget(null)} className="px-3.5 py-2 bg-[#1b2029] border border-[#262d38] rounded">
                Cancel
              </button>
              <button
                type="button"
                disabled={reversingAdv || reverseAdvReason.trim().length < 3}
                onClick={() => void confirmReverseAdvance()}
                className="px-4 py-2 font-medium text-white bg-red-600 hover:bg-red-500 disabled:opacity-50 rounded"
              >
                {reversingAdv ? 'Reversing...' : 'Confirm Reversal'}
              </button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
