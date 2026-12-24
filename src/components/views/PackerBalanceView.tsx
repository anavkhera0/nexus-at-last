import React, { useCallback, useDeferredValue, useEffect, useMemo, useState } from 'react';
import { Search } from 'lucide-react';
import { useNexusStore } from '../../hooks/useNexusStore';
import { apiRequest, getCachedApi } from '../../lib/api';
import { formatDate, formatNumber } from '../../lib/validation';
import { CalcNumberInput } from '../ui/CalcNumberInput';
import { HybridSelect } from '../ui/HybridSelect';

interface Balance {
  balance_id: string;
  packer_id: string;
  packer_name: string;
  original_stitcher_name: string | null;
  lot_number: string;
  product_name: string;
  size_code: string;
  initial_qty: number;
  outstanding_qty: number;
  reconciled_qty: number;
  status: string;
  created_at: string;
}

interface ReconLog {
  recon_id: string;
  packer_name: string;
  lot_number: string;
  size_code: string;
  qty_reconciled: number;
  notes: string;
  created_at: string;
}

interface WorkerRow {
  worker_id: string;
  code: string;
  name: string;
  primary_category: string;
  active: number;
}

interface LotRow {
  lot_id: string;
  lot_number: string;
  product_id: string;
  product_name: string;
  sizes: Record<string, number>;
}

export function PackerBalanceView() {
  const { session, companyEpoch, notify, navigateTo, navigationTarget, clearNavigationTarget } = useNexusStore();
  const [balances, setBalances] = useState<Balance[]>(
    () => getCachedApi<{ balances: Balance[]; logs: ReconLog[] }>('/packer-balances')?.balances ?? []
  );
  const [logs, setLogs] = useState<ReconLog[]>(
    () => getCachedApi<{ balances: Balance[]; logs: ReconLog[] }>('/packer-balances')?.logs ?? []
  );
  const [workers, setWorkers] = useState<WorkerRow[]>(
    () => getCachedApi<{ workers: WorkerRow[] }>('/workers')?.workers ?? []
  );
  const [lots, setLots] = useState<LotRow[]>(
    () => getCachedApi<{ lots: LotRow[] }>('/lots')?.lots ?? []
  );

  const [fifoForm, setFifoForm] = useState({ packer_id: '', qty: 10, notes: 'Packed & verified' });
  const [issueForm, setIssueForm] = useState({
    packer_id: '',
    lot_id: '',
    product_id: '',
    original_stitcher_id: '',
    size_code: 'ALL',
    qty: 10,
  });

  const [search, setSearch] = useState('');
  const deferredSearch = useDeferredValue(search);
  const [statusFilter, setStatusFilter] = useState('ALL');

  const packers = useMemo(() => workers.filter((w) => w.active === 1 && w.primary_category === 'PACKER'), [workers]);
  const stitchers = useMemo(() => workers.filter((w) => w.active === 1 && w.primary_category === 'STITCHER'), [workers]);

  const load = useCallback(async () => {
    try {
      const [bRes, wRes, lRes] = await Promise.all([
        apiRequest<{ balances: Balance[]; logs: ReconLog[] }>('/packer-balances'),
        apiRequest<{ workers: WorkerRow[] }>('/workers'),
        apiRequest<{ lots: LotRow[] }>('/lots'),
      ]);
      setBalances(bRes.balances);
      setLogs(bRes.logs);
      setWorkers(wRes.workers);
      setLots(lRes.lots);

      const pList = wRes.workers.filter((w) => w.active === 1 && w.primary_category === 'PACKER');
      const sList = wRes.workers.filter((w) => w.active === 1 && w.primary_category === 'STITCHER');
      if (pList.length) {
        setFifoForm((p) => (p.packer_id ? p : { ...p, packer_id: pList[0].worker_id }));
        const firstLot = lRes.lots[0];
        const firstSizes = Object.keys(firstLot?.sizes ?? {});
        setIssueForm((p) =>
          p.packer_id
            ? p
            : {
                ...p,
                packer_id: pList[0].worker_id,
                lot_id: firstLot?.lot_id || '',
                product_id: firstLot?.product_id || '',
                original_stitcher_id: sList[0]?.worker_id || '',
                size_code: firstSizes[0] || 'ALL',
              }
        );
      }
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to load packer balances');
    }
  }, [notify]);

  useEffect(() => {
    if (!session?.active_company) return;
    void load();
  }, [load, companyEpoch, session?.active_company?.company_id]);

  useEffect(() => {
    if (!navigationTarget || navigationTarget.view !== 'packer-balance') return;
    if (navigationTarget.search !== undefined) setSearch(navigationTarget.search);
    clearNavigationTarget();
  }, [navigationTarget, clearNavigationTarget]);

  const [lotStitcherHint, setLotStitcherHint] = useState<string | null>(null);

  useEffect(() => {
    if (!issueForm.lot_id) {
      setLotStitcherHint(null);
      return;
    }
    let cancelled = false;
    apiRequest<{ stitchers: Array<{ worker_id: string; worker_name: string }> }>(`/lots/${issueForm.lot_id}/stitchers`)
      .then((res) => {
        if (cancelled) return;
        const unique = Array.from(new Map(res.stitchers.map((s) => [s.worker_id, s])).values());
        if (unique.length === 1) {
          setIssueForm((prev) => ({ ...prev, original_stitcher_id: unique[0].worker_id }));
          setLotStitcherHint(`Auto-linked from Lot: ${unique[0].worker_name} · Editable`);
        } else if (unique.length > 1) {
          setLotStitcherHint(`${unique.length} stitchers worked on this Lot · Pick one`);
        } else {
          setLotStitcherHint(null);
        }
      })
      .catch(() => {
        if (!cancelled) setLotStitcherHint(null);
      });
    return () => {
      cancelled = true;
    };
  }, [issueForm.lot_id]);

  const filteredBalances = useMemo(() => {
    const q = deferredSearch.trim().toLowerCase();
    return balances.filter((b) => {
      if (statusFilter === 'OPEN' && b.outstanding_qty <= 0) return false;
      if (statusFilter === 'RECONCILED' && b.outstanding_qty > 0) return false;
      if (!q) return true;
      return (
        b.packer_name.toLowerCase().includes(q) ||
        b.lot_number.toLowerCase().includes(q) ||
        b.product_name.toLowerCase().includes(q) ||
        (b.original_stitcher_name || '').toLowerCase().includes(q) ||
        b.size_code.toLowerCase().includes(q)
      );
    });
  }, [balances, deferredSearch, statusFilter]);

  const fifoPackerOpenQty = useMemo(() => {
    if (!fifoForm.packer_id) return 0;
    return balances
      .filter((b) => b.packer_id === fifoForm.packer_id && b.outstanding_qty > 0)
      .reduce((sum, b) => sum + b.outstanding_qty, 0);
  }, [balances, fifoForm.packer_id]);

  const selectedIssueLot = useMemo(() => lots.find((l) => l.lot_id === issueForm.lot_id) ?? null, [lots, issueForm.lot_id]);
  const issueSizeOptions = useMemo(() => {
    const keys = Object.keys(selectedIssueLot?.sizes ?? {});
    return keys.length ? keys : ['ALL'];
  }, [selectedIssueLot]);

  const reconcileFifo = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const res = await apiRequest<{ reconciled: number; allocations: Array<{ size_code: string; allocated: number }> }>(
        '/packer-balances/reconcile-fifo',
        { method: 'POST', body: { ...fifoForm, qty: Number(fifoForm.qty) } }
      );
      notify(
        'success',
        `FIFO reconciled ${res.reconciled} pcs (${res.allocations.map((a) => `${a.size_code}: ${a.allocated}`).join(', ')}). Linked Stitcher holds re-evaluated.`
      );
      await load();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'FIFO reconciliation failed');
    }
  };

  const issuePackerBalance = async (e: React.FormEvent) => {
    e.preventDefault();
    const chosenLot = lots.find((l) => l.lot_id === issueForm.lot_id);
    if (!chosenLot) return;
    try {
      await apiRequest('/packer-balances', {
        method: 'POST',
        body: { ...issueForm, product_id: chosenLot.product_id, qty: Number(issueForm.qty) },
      });
      notify('success', `Issued ${issueForm.qty} physical pcs to Packer and updated linked Stitcher hold.`);
      await load();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Rejected');
    }
  };

  const totalOutstanding = balances.reduce((s, b) => s + b.outstanding_qty, 0);
  const fieldCls =
    'w-full h-9 px-3 bg-[#0e1116] border border-[#262d38] rounded text-xs text-[#e6edf3] focus:outline-none focus:border-[#3b82f6]';
  const labelCls = 'block text-[11px] text-[#9aa5b4] mb-1';

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[#262d38] pb-3">
        <div>
          <h1 className="text-lg font-semibold text-[#e6edf3]">Packer Piece Balance (Physical Accountability)</h1>
          <p className="text-xs text-[#9aa5b4]">
            Exclusively for Packing workers — enforced by PostgreSQL & server-side rules. Stitchers hold zero physical pieces.
          </p>
        </div>
        <div className="text-right">
          <p className="text-[11px] text-[#9aa5b4]">Total Outstanding With Packers</p>
          <p className="text-xl font-semibold font-mono tabular-nums text-[#e6edf3]">{formatNumber(totalOutstanding)} pcs</p>
        </div>
      </div>

      {/* Deterministic FIFO Reconciliation & Manual Issue */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <form onSubmit={(e) => void reconcileFifo(e)} className="p-4 bg-[#151921] border border-[#262d38] rounded-md space-y-3">
          <div>
            <h2 className="text-sm font-medium text-[#e6edf3]">FIFO Reconciliation</h2>
            <p className="text-[11px] text-[#9aa5b4]">
              Consumes earliest balance first (created_at ASC, balance_id ASC) and auto-releases linked Stitcher per-piece holds.
            </p>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className={labelCls}>Packer</label>
              <HybridSelect
                value={fifoForm.packer_id}
                onChange={(val) => setFifoForm({ ...fifoForm, packer_id: val })}
                clearable={false}
                hintText={fifoPackerOpenQty > 0 ? `${formatNumber(fifoPackerOpenQty)} pcs open` : 'No open balance'}
                options={packers.map((p) => {
                  const openQty = balances
                    .filter((b) => b.packer_id === p.worker_id && b.outstanding_qty > 0)
                    .reduce((s, b) => s + b.outstanding_qty, 0);
                  return {
                    value: p.worker_id,
                    label: p.name,
                    code: p.code,
                    meta: openQty > 0 ? `${openQty} pcs open` : 'Clear',
                  };
                })}
              />
            </div>
            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="text-[11px] text-[#9aa5b4]">Qty to Reconcile</label>
                {fifoPackerOpenQty > 0 && fifoForm.qty !== fifoPackerOpenQty && (
                  <button
                    type="button"
                    onClick={() => setFifoForm((prev) => ({ ...prev, qty: fifoPackerOpenQty }))}
                    className="text-[10px] font-mono text-[#93c5fd] hover:underline"
                  >
                    Fill Max ({formatNumber(fifoPackerOpenQty)})
                  </button>
                )}
              </div>
              <CalcNumberInput integerOnly min={1} value={fifoForm.qty} onChange={(v) => setFifoForm({ ...fifoForm, qty: v })} />
            </div>
            <div>
              <label className={labelCls}>Notes</label>
              <input className={fieldCls} value={fifoForm.notes} onChange={(e) => setFifoForm({ ...fifoForm, notes: e.target.value })} />
            </div>
          </div>
          <button
            type="submit"
            disabled={!packers.length || totalOutstanding === 0}
            className="px-4 py-2 text-xs font-medium text-white bg-[#2563eb] hover:bg-[#1d4ed8] disabled:opacity-50 rounded"
          >
            Reconcile FIFO
          </button>
        </form>

        <form onSubmit={(e) => void issuePackerBalance(e)} className="p-4 bg-[#151921] border border-[#262d38] rounded-md space-y-3">
          <div>
            <h2 className="text-sm font-medium text-[#e6edf3]">Assign Unresolved Pieces to Packer</h2>
            <p className="text-[11px] text-[#9aa5b4]">
              Links physical pieces to the original Stitcher for financial per-piece hold accountability.
            </p>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
            <div>
              <label className={labelCls}>Packer Only</label>
              <HybridSelect
                value={issueForm.packer_id}
                onChange={(val) => setIssueForm({ ...issueForm, packer_id: val })}
                clearable={false}
                options={packers.map((p) => ({ value: p.worker_id, label: p.name, code: p.code }))}
              />
            </div>
            <div>
              <label className={labelCls}>Lot</label>
              <HybridSelect
                value={issueForm.lot_id}
                onChange={(val) => {
                  const chosen = lots.find((l) => l.lot_id === val);
                  const sz = Object.keys(chosen?.sizes ?? {})[0] || 'ALL';
                  setIssueForm({ ...issueForm, lot_id: val, size_code: sz });
                }}
                clearable={false}
                options={lots.map((l) => ({ value: l.lot_id, label: l.product_name, code: l.lot_number }))}
              />
            </div>
            <div>
              <label className={labelCls}>Orig. Stitcher</label>
              <HybridSelect
                value={issueForm.original_stitcher_id}
                onChange={(val) => setIssueForm({ ...issueForm, original_stitcher_id: val })}
                hintText={lotStitcherHint}
                options={stitchers.map((s) => ({ value: s.worker_id, label: s.name, code: s.code }))}
              />
            </div>
            <div>
              <label className={labelCls}>Size</label>
              <select
                className={`${fieldCls} font-mono`}
                value={issueForm.size_code}
                onChange={(e) => setIssueForm({ ...issueForm, size_code: e.target.value })}
              >
                {issueSizeOptions.map((sz) => (
                  <option key={sz} value={sz}>
                    {sz}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className={labelCls}>Qty</label>
              <CalcNumberInput integerOnly min={1} value={issueForm.qty} onChange={(v) => setIssueForm({ ...issueForm, qty: v })} />
            </div>
            <div className="flex items-end">
              <button
                type="submit"
                disabled={!packers.length || !lots.length}
                className="w-full h-9 px-3 text-xs bg-[#1b2029] hover:bg-[#232935] border border-[#262d38] rounded"
              >
                Issue Balance
              </button>
            </div>
          </div>
        </form>
      </div>

      {/* Search & Filter */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative flex-1 min-w-[200px]">
          <Search className="w-3.5 h-3.5 text-[#9aa5b4] absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            className="w-full h-9 pl-8 pr-3 bg-[#151921] border border-[#262d38] rounded text-xs text-[#e6edf3] focus:outline-none focus:border-[#3b82f6]"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter by packer, lot, product, stitcher, or size..."
          />
        </div>
        <select
          aria-label="Filter balance status"
          className="h-9 px-2.5 bg-[#151921] border border-[#262d38] rounded text-xs text-[#e6edf3]"
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
        >
          <option value="ALL">All Balances</option>
          <option value="OPEN">Open Outstanding</option>
          <option value="RECONCILED">Fully Reconciled</option>
        </select>
      </div>

      {/* Size-Preserving FIFO Ledger */}
      <div className="border border-[#262d38] rounded-md bg-[#151921] overflow-x-auto">
        <table className="w-full text-xs">
          <thead className="bg-[#12161d] text-[#9aa5b4] border-b border-[#262d38]">
            <tr>
              <th className="text-left font-medium px-4 py-2.5">FIFO Order / Created</th>
              <th className="text-left font-medium px-4 py-2.5">Packer</th>
              <th className="text-left font-medium px-4 py-2.5">Lot · Product</th>
              <th className="text-left font-medium px-4 py-2.5">Size</th>
              <th className="text-left font-medium px-4 py-2.5">Orig. Stitcher</th>
              <th className="text-right font-medium px-4 py-2.5">Initial</th>
              <th className="text-right font-medium px-4 py-2.5">Reconciled</th>
              <th className="text-right font-medium px-4 py-2.5">Outstanding</th>
              <th className="text-left font-medium px-4 py-2.5">Status</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#262d38]">
            {filteredBalances.map((b, idx) => (
              <tr key={b.balance_id} className="perf-row hover:bg-[#1b2029]/60">
                <td className="px-4 py-2.5 font-mono text-[#9aa5b4]">
                  #{idx + 1} · {formatDate(b.created_at)}
                </td>
                <td className="px-4 py-2.5 font-medium">
                  <button
                    type="button"
                    onClick={() => navigateTo({ view: 'worker-pay', workerId: b.packer_id, search: b.packer_name })}
                    className="hover:text-[#93c5fd] hover:underline"
                  >
                    {b.packer_name}
                  </button>
                </td>
                <td className="px-4 py-2.5">
                  <button
                    type="button"
                    onClick={() => navigateTo({ view: 'lots', search: b.lot_number })}
                    className="font-mono text-[#93c5fd] hover:underline"
                  >
                    {b.lot_number}
                  </button>{' '}
                  · {b.product_name}
                </td>
                <td className="px-4 py-2.5 font-mono">{b.size_code}</td>
                <td className="px-4 py-2.5 text-[#9aa5b4]">
                  {b.original_stitcher_name ? (
                    <button
                      type="button"
                      onClick={() => navigateTo({ view: 'worker-pay', search: b.original_stitcher_name ?? '' })}
                      className="hover:text-[#93c5fd] hover:underline"
                    >
                      {b.original_stitcher_name}
                    </button>
                  ) : (
                    '—'
                  )}
                </td>
                <td className="px-4 py-2.5 text-right font-mono tabular-nums">{formatNumber(b.initial_qty)}</td>
                <td className="px-4 py-2.5 text-right font-mono tabular-nums text-emerald-300">
                  {formatNumber(b.reconciled_qty)}
                </td>
                <td className="px-4 py-2.5 text-right font-mono tabular-nums font-semibold">
                  {formatNumber(b.outstanding_qty)}
                </td>
                <td className="px-4 py-2.5 text-[#9aa5b4]">{b.status.replace('_', ' ')}</td>
              </tr>
            ))}
            {filteredBalances.length === 0 && (
              <tr>
                <td colSpan={9} className="px-4 py-10 text-center text-[#9aa5b4]">
                  No matching Packer piece balances found.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {logs.length > 0 && (
        <div className="border border-[#262d38] rounded-md bg-[#151921] overflow-x-auto">
          <div className="px-4 py-2.5 border-b border-[#262d38] text-xs font-medium text-[#e6edf3]">
            Recent FIFO Reconciliation History
          </div>
          <table className="w-full text-xs">
            <tbody className="divide-y divide-[#262d38]">
              {logs.map((log) => (
                <tr key={log.recon_id}>
                  <td className="px-4 py-2 font-mono text-[#9aa5b4]">{formatDate(log.created_at)}</td>
                  <td className="px-4 py-2">{log.packer_name}</td>
                  <td className="px-4 py-2 font-mono">
                    {log.lot_number} · {log.size_code}
                  </td>
                  <td className="px-4 py-2 text-right font-mono tabular-nums text-emerald-300">
                    +{formatNumber(log.qty_reconciled)} pcs
                  </td>
                  <td className="px-4 py-2 text-[#9aa5b4]">{log.notes}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
