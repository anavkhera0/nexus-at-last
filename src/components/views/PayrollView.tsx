import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2 } from 'lucide-react';
import { useNexusStore } from '../../hooks/useNexusStore';
import { apiRequest } from '../../lib/api';
import { categoryLabel, formatCurrency, formatDate, stageLabel } from '../../lib/validation';
import { CalcNumberInput } from '../ui/CalcNumberInput';
import { HybridSelect } from '../ui/HybridSelect';
import { Modal } from '../ui/Modal';

interface WorkerRow {
  worker_id: string;
  code: string;
  name: string;
  primary_category: string;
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
}

export function PayrollView() {
  const { session, companyEpoch, notify } = useNexusStore();
  const [workers, setWorkers] = useState<WorkerRow[]>([]);
  const [payments, setPayments] = useState<PaymentRow[]>([]);
  const [advances, setAdvances] = useState<AdvanceRow[]>([]);

  const [paymentModes, setPaymentModes] = useState<string[]>(['Cash', 'Bank', 'UPI']);
  const [maxRecoveryPct, setMaxRecoveryPct] = useState(50);
  const [allowPartialPayments, setAllowPartialPayments] = useState(true);

  const [payForm, setPayForm] = useState({ worker_id: '', amount: 0, advance_recovery: 0, payment_mode: 'Cash', reference: '' });
  const [advForm, setAdvForm] = useState({ worker_id: '', amount: 500, payment_mode: 'Cash', reference: '' });
  const [payableEarnings, setPayableEarnings] = useState<PayableEarningRow[]>([]);
  const [selectedEarningIds, setSelectedEarningIds] = useState<string[]>([]);
  const [allowRecoveryOverride, setAllowRecoveryOverride] = useState(false);
  const [confirmModalOpen, setConfirmModalOpen] = useState(false);

  const load = useCallback(async () => {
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
    setPaymentModes(modes);
    setMaxRecoveryPct(Number(sRes.settings.max_advance_recovery_pct ?? 50));
    setAllowPartialPayments(sRes.settings.allow_partial_payments !== false);

    if (!payForm.worker_id && wRes.workers.length) {
      setPayForm((p) => ({ ...p, worker_id: wRes.workers[0].worker_id, payment_mode: modes[0] }));
      setAdvForm((p) => ({ ...p, worker_id: wRes.workers[0].worker_id, payment_mode: modes[0] }));
    }
  }, [payForm.worker_id]);

  useEffect(() => {
    void load();
  }, [companyEpoch, session?.active_company?.company_id, load]);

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

  const selectedPayWorker = workers.find((w) => w.worker_id === payForm.worker_id);
  const canPay = Boolean(session?.active_company?.permissions.managePayments);
  const canOverrideCap = Boolean(session?.active_company?.permissions.manageHolds);

  const selectedPayableTotal = useMemo(() => {
    if (selectedEarningIds.length === 0) return selectedPayWorker?.total_payable ?? 0;
    return payableEarnings
      .filter((e) => selectedEarningIds.includes(e.earning_id))
      .reduce((s, e) => s + Number(e.payable_amount), 0);
  }, [selectedEarningIds, payableEarnings, selectedPayWorker]);

  const totalSettled = Math.round((Number(payForm.amount) + Number(payForm.advance_recovery)) * 100) / 100;
  const maxAllowedRecovery = Math.round(((totalSettled * maxRecoveryPct) / 100) * 100) / 100;
  const recoveryExceedsCap = payForm.advance_recovery > maxAllowedRecovery + 0.01;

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
    try {
      const res = await apiRequest<{ settled: number }>('/payments', {
        method: 'POST',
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
      await load();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Payment rejected');
    }
  };

  const postAdvance = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiRequest('/advances', { method: 'POST', body: { ...advForm, amount: Number(advForm.amount) } });
      notify('success', `Recorded worker advance (${formatCurrency(advForm.amount)}).`);
      setAdvForm((p) => ({ ...p, reference: '' }));
      await load();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Advance rejected');
    }
  };

  const toggleEarningSelect = (id: string) => {
    setSelectedEarningIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const fieldCls = 'w-full h-9 px-3 bg-[#0e1116] border border-[#262d38] rounded text-xs text-[#e6edf3] focus:outline-none focus:border-[#3b82f6]';
  const labelCls = 'block text-[11px] text-[#9aa5b4] mb-1';

  return (
    <div className="space-y-5">
      <div className="border-b border-[#262d38] pb-3">
        <h1 className="text-lg font-semibold text-[#e6edf3]">Payroll, Payments & Worker Advances</h1>
        <p className="text-xs text-[#9aa5b4]">
          Only eligible unpaid payable amounts can be settled. Held earnings remain locked until Piece/Lot release gates pass.
        </p>
      </div>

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
                onChange={(val) => setPayForm((p) => ({ ...p, worker_id: val }))}
                recentKey="payroll_workers"
                clearable={false}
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
              <label className={labelCls}>Advance Recovery (₹) · Open Adv: {formatCurrency(selectedPayWorker?.advance_balance ?? 0)}</label>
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

          {/* Optional specific earning allocation */}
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
                      <span className="font-mono text-[#e6edf3]">{er.lot_number}</span>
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
              {canOverrideCap && (
                <label className="flex items-center gap-2 cursor-pointer text-[#e6edf3]">
                  <input
                    type="checkbox"
                    checked={allowRecoveryOverride}
                    onChange={(e) => setAllowRecoveryOverride(e.target.checked)}
                  />
                  <span>Apply authorized supervisor recovery cap override</span>
                </label>
              )}
            </div>
          )}

          <div className="flex items-center justify-between pt-1">
            <span className="text-[11px] font-mono text-[#9aa5b4]">
              Total Settlement: <strong className="text-[#e6edf3]">{formatCurrency(totalSettled)}</strong>
            </span>
            <button type="submit" disabled={!canPay} className="px-4 py-2 text-xs font-medium text-white bg-[#2563eb] hover:bg-[#1d4ed8] disabled:opacity-50 rounded">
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
          <button type="submit" disabled={!canPay} className="px-4 py-2 text-xs bg-[#1b2029] hover:bg-[#232935] border border-[#262d38] disabled:opacity-50 rounded">
            Record Advance
          </button>
        </form>
      </div>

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
                <td className="px-4 py-2.5 font-medium text-[#e6edf3]">{p.worker_name}</td>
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
              </tr>
            </thead>
            <tbody className="divide-y divide-[#262d38]">
              {advances.map((a) => (
                <tr key={a.advance_id}>
                  <td className="px-4 py-2 font-mono text-[#9aa5b4]">{formatDate(a.advance_date)}</td>
                  <td className="px-4 py-2 font-medium text-[#e6edf3]">{a.worker_name}</td>
                  <td className="px-4 py-2 font-mono">{a.reference}</td>
                  <td className="px-4 py-2 text-right font-mono tabular-nums">{formatCurrency(a.amount)}</td>
                  <td className="px-4 py-2 text-right font-mono tabular-nums text-[#9aa5b4]">{formatCurrency(a.recovered_amount)}</td>
                  <td className="px-4 py-2 text-right font-mono tabular-nums text-amber-300">{formatCurrency(a.remaining_amount)}</td>
                  <td className="px-4 py-2 text-[#9aa5b4]">{a.status}</td>
                </tr>
              ))}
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
            <button type="button" onClick={() => void confirmAndPostPayment()} className="px-4 py-2 font-medium text-white bg-[#2563eb] hover:bg-[#1d4ed8] rounded">
              Post Payment Now
            </button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
