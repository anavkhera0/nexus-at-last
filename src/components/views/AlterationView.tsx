import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useNexusStore } from '../../hooks/useNexusStore';
import { apiRequest } from '../../lib/api';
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
  original_stitcher_name: string | null;
  alteration_worker_name: string | null;
  qty: number;
  returned_qty: number;
  remaining_qty: number;
  reason: string;
  alteration_rate_snapshot: number;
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
  size_code: string;
  outstanding_qty: number;
}

export function AlterationView() {
  const { session, companyEpoch, notify } = useNexusStore();
  const [tab, setTab] = useState<'alterations' | 'defects'>('alterations');
  const [alterations, setAlterations] = useState<Alteration[]>([]);
  const [defects, setDefects] = useState<DefectRow[]>([]);
  const [workers, setWorkers] = useState<WorkerRow[]>([]);
  const [balances, setBalances] = useState<BalanceRow[]>([]);
  const [reasons, setReasons] = useState<ReasonMaster[]>([]);

  const [selectedWorker, setSelectedWorker] = useState<Record<string, string>>({});
  const [form, setForm] = useState({ source_balance_id: '', qty: 2, reason: '' });

  // Partial Return modal
  const [returnTarget, setReturnTarget] = useState<Alteration | null>(null);
  const [returnQty, setReturnQty] = useState(1);

  const load = useCallback(async () => {
    const [aRes, dRes, wRes, bRes, rRes] = await Promise.all([
      apiRequest<{ alterations: Alteration[] }>('/alterations'),
      apiRequest<{ defects: DefectRow[] }>('/defects'),
      apiRequest<{ workers: WorkerRow[] }>('/workers'),
      apiRequest<{ balances: BalanceRow[] }>('/packer-balances'),
      apiRequest<{ reasons: ReasonMaster[] }>('/reasons'),
    ]);
    setAlterations(aRes.alterations);
    setDefects(dRes.defects);
    setWorkers(wRes.workers);
    setReasons(rRes.reasons.filter((r) => r.active === 1 && r.reason_type === 'ALTERATION'));
    const open = bRes.balances.filter((b) => b.outstanding_qty > 0);
    setBalances(open);
    if (!form.source_balance_id && open.length > 0) setForm((p) => ({ ...p, source_balance_id: open[0].balance_id }));
  }, [form.source_balance_id]);

  useEffect(() => {
    if (!session?.active_company) return;
    void load();
  }, [load, companyEpoch, session?.active_company?.company_id]);

  const stitchers = useMemo(
    () => workers.filter((w) => w.active === 1 && w.eligible_stages.includes('STITCHING')),
    [workers]
  );

  const createAlt = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiRequest('/alterations', { method: 'POST', body: { ...form, qty: Number(form.qty) } });
      notify('success', 'Alteration created. Packer physical balance remains intact.');
      setForm({ ...form, reason: '' });
      await load();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to flag alteration');
    }
  };

  const assign = async (alterationId: string) => {
    const wid = selectedWorker[alterationId] || stitchers[0]?.worker_id;
    if (!wid) return;
    try {
      await apiRequest(`/alterations/${alterationId}/assign`, { method: 'POST', body: { alteration_worker_id: wid } });
      notify('success', 'Assigned eligible Stitching worker to alteration.');
      await load();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Assignment rejected');
    }
  };

  const openReturnModal = (a: Alteration) => {
    const rem = a.remaining_qty ?? Math.max(0, a.qty - (a.returned_qty ?? 0));
    setReturnTarget(a);
    setReturnQty(rem);
  };

  const submitReturn = async () => {
    if (!returnTarget) return;
    try {
      const res = await apiRequest<{ status: string; returned_qty: number; remaining_qty: number }>(
        `/alterations/${returnTarget.alteration_id}/return`,
        { method: 'POST', body: { return_qty: returnQty } }
      );
      notify(
        'success',
        `Returned ${returnQty} pcs to Packing (${res.status.replace('_', ' ')} · ${res.remaining_qty} remaining).`
      );
      setReturnTarget(null);
      await load();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Return failed');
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
        <div className="flex bg-[#151921] border border-[#262d38] rounded p-0.5 text-xs">
          <button
            type="button"
            onClick={() => setTab('alterations')}
            className={`px-3 py-1.5 rounded ${tab === 'alterations' ? 'bg-[#262d38] text-white font-medium' : 'text-[#9aa5b4]'}`}
          >
            Alteration Queue ({alterations.length})
          </button>
          <button
            type="button"
            onClick={() => setTab('defects')}
            className={`px-3 py-1.5 rounded ${tab === 'defects' ? 'bg-[#262d38] text-white font-medium' : 'text-[#9aa5b4]'}`}
          >
            Defect Register ({defects.length})
          </button>
        </div>
      </div>

      {tab === 'alterations' && (
        <>
          <form onSubmit={(e) => void createAlt(e)} className="p-4 bg-[#151921] border border-[#262d38] rounded-md grid grid-cols-1 md:grid-cols-4 gap-3 items-end">
            <div>
              <label className={labelCls}>Source Packer Piece Balance</label>
              <HybridSelect
                value={form.source_balance_id}
                onChange={(val) => setForm({ ...form, source_balance_id: val })}
                clearable={false}
                placeholder="Select Packer Balance..."
                options={balances.map((b) => ({
                  value: b.balance_id,
                  label: `${b.packer_name} (${b.size_code})`,
                  code: b.lot_number,
                  meta: `${b.outstanding_qty} pcs open`,
                }))}
              />
            </div>
            <div>
              <label className={labelCls}>Quantity</label>
              <CalcNumberInput integerOnly min={1} value={form.qty} onChange={(v) => setForm({ ...form, qty: v })} />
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
              disabled={!balances.length}
              className="h-9 px-4 text-xs font-medium text-white bg-[#2563eb] hover:bg-[#1d4ed8] disabled:opacity-50 rounded"
            >
              Flag For Alteration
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
                {alterations.map((a) => {
                  const returned = a.returned_qty ?? 0;
                  const remaining = a.remaining_qty ?? Math.max(0, a.qty - returned);
                  return (
                    <tr key={a.alteration_id} className="hover:bg-[#1b2029]/60">
                      <td className="px-4 py-3 font-mono">
                        {a.lot_number} · {a.size_code}
                      </td>
                      <td className="px-4 py-3">{a.packer_name}</td>
                      <td className="px-4 py-3 text-[#9aa5b4]">{a.original_stitcher_name ?? '—'}</td>
                      <td className="px-4 py-3 text-right font-mono tabular-nums">
                        <span className="text-[#e6edf3]">{formatNumber(returned)}</span> / {formatNumber(a.qty)}
                        <div className="text-[10px] text-amber-300">{remaining} open</div>
                      </td>
                      <td className="px-4 py-3 text-[#c9d1d9]">{a.reason}</td>
                      <td className="px-4 py-3 text-right font-mono tabular-nums">
                        {a.alteration_rate_snapshot > 0 ? formatCurrency(a.alteration_rate_snapshot) : '—'}
                      </td>
                      <td className="px-4 py-3">
                        {a.status === 'PENDING' ? (
                          <div className="min-w-[180px]">
                            <HybridSelect
                              value={selectedWorker[a.alteration_id] || stitchers[0]?.worker_id || ''}
                              onChange={(wid) => setSelectedWorker({ ...selectedWorker, [a.alteration_id]: wid })}
                              clearable={false}
                              options={stitchers.map((w) => ({
                                value: w.worker_id,
                                label: w.name,
                                code: w.code,
                                meta: 'Stitcher',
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
                            onClick={() => void assign(a.alteration_id)}
                            className="px-3 py-1.5 text-[11px] font-medium text-white bg-[#2563eb] hover:bg-[#1d4ed8] rounded whitespace-nowrap"
                          >
                            Assign Stitcher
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
                {alterations.length === 0 && (
                  <tr>
                    <td colSpan={8} className="px-4 py-10 text-center text-[#9aa5b4]">
                      No alteration cases queued.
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
            Defective pieces logged at Packing 3-Way Inspection or other stages are tracked separately here with optional penalties. They NEVER create Packer Piece Balances or Alteration holds.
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
                  <th className="text-right font-medium px-4 py-2.5">Penalty (₹)</th>
                  <th className="text-left font-medium px-4 py-2.5">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#262d38]">
                {defects.map((d) => (
                  <tr key={d.defect_id} className="hover:bg-[#1b2029]/60">
                    <td className="px-4 py-2.5 font-mono text-[#9aa5b4]">{formatDate(d.created_at)}</td>
                    <td className="px-4 py-2.5">
                      <span className="font-mono text-[#e6edf3]">{d.lot_number}</span> · {d.product_name}
                    </td>
                    <td className="px-4 py-2.5 font-mono text-[#9aa5b4]">
                      {stageLabel(d.stage)} · {d.size_code}
                    </td>
                    <td className="px-4 py-2.5">{d.worker_name}</td>
                    <td className="px-4 py-2.5 text-[#c9d1d9]">{d.defect_type}</td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums text-red-300 font-semibold">
                      {formatNumber(d.qty)}
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums">{formatCurrency(d.penalty_amount)}</td>
                    <td className="px-4 py-2.5 font-mono text-[11px] text-[#9aa5b4]">{d.status}</td>
                  </tr>
                ))}
                {defects.length === 0 && (
                  <tr>
                    <td colSpan={8} className="px-4 py-10 text-center text-[#9aa5b4]">
                      No defective pieces logged.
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
              Supports partial or full returns. Reconciles the Packer physical balance, re-evaluates linked Stitcher holds proportionally, and accrues Alteration earnings without creating Stitcher physical balance.
            </p>
            <div>
              <label className={labelCls}>
                Return Quantity (1 to{' '}
                {returnTarget.remaining_qty ?? Math.max(0, returnTarget.qty - (returnTarget.returned_qty ?? 0))})
              </label>
              <CalcNumberInput
                integerOnly
                min={1}
                max={returnTarget.remaining_qty ?? Math.max(0, returnTarget.qty - (returnTarget.returned_qty ?? 0))}
                value={returnQty}
                onChange={setReturnQty}
              />
            </div>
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
                onClick={() => void submitReturn()}
                className="px-4 py-2 font-medium text-white bg-emerald-600 hover:bg-emerald-500 rounded"
              >
                Confirm Return ({returnQty} pcs)
              </button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
