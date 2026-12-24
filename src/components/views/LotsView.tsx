import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, Eye, Layers, Plus } from 'lucide-react';
import { useNexusStore } from '../../hooks/useNexusStore';
import { apiRequest } from '../../lib/api';
import {
  basisLabel,
  computeSizeQuantitiesSummary,
  distributeTotalAcrossSizes,
  extractLotNumericPart,
  findMatchingCutter,
  formatCurrency,
  formatNumber,
  stageLabel,
} from '../../lib/validation';
import { CalcNumberInput } from '../ui/CalcNumberInput';
import { HybridSelect } from '../ui/HybridSelect';
import { Modal } from '../ui/Modal';

interface ProductRate {
  rate_id: string;
  stage: string;
  worker_category: string;
  worker_id?: string | null;
  size_code?: string | null;
  rate_basis: string;
  rate: number;
  alteration_rate: number;
  pricing_mode?: string;
  explain?: string;
}

interface Product {
  product_id: string;
  sku: string;
  name: string;
  status: 'DRAFT' | 'ACTIVE' | 'INACTIVE';
  active: number;
  size_mode?: 'SIZE_GROUP' | 'CUSTOM';
  sizes: string[];
  size_group_name?: string;
  printing_applicable: number;
  workflow?: Record<string, boolean>;
  alteration_hold_enabled: number;
  rates: ProductRate[];
}

interface WorkerRow {
  worker_id: string;
  code: string;
  name: string;
  primary_category: string;
  cutter_lot_range_start: number | null;
  cutter_lot_range_end: number | null;
  active: number;
}

interface Lot {
  lot_id: string;
  lot_number: string;
  product_id: string;
  product_name: string;
  product_sku: string;
  cutter_id: string | null;
  cutter_name: string | null;
  cutter_code: string | null;
  cutter_lot_range_start: number | null;
  cutter_lot_range_end: number | null;
  printing_applicable: number;
  workflow?: Record<string, boolean>;
  size_group_name: string | null;
  status: string;
  planned_qty: number;
  total_pieces: number;
  total_dozens: number;
  sizes: Record<string, number>;
  rate_snapshot: ProductRate[];
  snapshot_meta: {
    printing_applicable?: number;
    workflow_json?: Record<string, boolean>;
    size_mode?: string;
    ordered_sizes?: string[];
    alteration_hold_enabled?: number;
    alteration_hold_qty_cap?: number | null;
    size_group_name?: string;
  } | null;
  packer_outstanding: number;
  pending_alteration: number;
  defective_pieces: number;
  held_amount: number;
  total_labour_cost: number;
  completion_gate: { eligible: boolean; blockers: string[] };
}

export function LotsView() {
  const { session, companyEpoch, notify, setActiveView } = useNexusStore();
  const [lots, setLots] = useState<Lot[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [workers, setWorkers] = useState<WorkerRow[]>([]);
  const [lotSettings, setLotSettings] = useState({ lot_prefix: 'LOT', next_lot_seq: 1, cutter_range_mode: 'WARN' });

  const [lotModal, setLotModal] = useState(false);
  const [snapshotTarget, setSnapshotTarget] = useState<Lot | null>(null);

  const [selectedProductId, setSelectedProductId] = useState('');
  const [selectedCutterId, setSelectedCutterId] = useState('');
  const [customLotNumber, setCustomLotNumber] = useState('');
  const [sizeQuantities, setSizeQuantities] = useState<Record<string, number>>({});
  const [notes, setNotes] = useState('');

  // Quantity distribution helper (explicit preview + Apply Distribution)
  const [distTotal, setDistTotal] = useState(120);
  const [distMode, setDistMode] = useState<'EVEN' | 'PERCENTAGE' | 'CUSTOM'>('EVEN');
  const [distWeights, setDistWeights] = useState<Record<string, number>>({});

  const load = useCallback(async () => {
    const [lRes, pRes, wRes, sRes] = await Promise.all([
      apiRequest<{ lots: Lot[] }>('/lots'),
      apiRequest<{ products: Product[] }>('/products'),
      apiRequest<{ workers: WorkerRow[] }>('/workers'),
      apiRequest<{ settings: { lot_prefix: string; next_lot_seq: number; cutter_range_mode?: string } }>('/settings/holds'),
    ]);
    setLots(lRes.lots);
    setProducts(pRes.products);
    setWorkers(wRes.workers);
    setLotSettings({
      lot_prefix: sRes.settings.lot_prefix || 'LOT',
      next_lot_seq: Number(sRes.settings.next_lot_seq || 1),
      cutter_range_mode: sRes.settings.cutter_range_mode || 'WARN',
    });
  }, []);

  useEffect(() => {
    if (!session?.active_company) return;
    void load();
  }, [load, companyEpoch, session?.active_company?.company_id]);

  const activeProducts = useMemo(() => products.filter((p) => p.active === 1 && p.status === 'ACTIVE'), [products]);
  const activeCutters = useMemo(() => workers.filter((w) => w.active === 1 && w.primary_category === 'CUTTER'), [workers]);

  const nextLotPreview = useMemo(() => {
    if (customLotNumber.trim()) return customLotNumber.trim().toUpperCase();
    return `${lotSettings.lot_prefix}-${String(lotSettings.next_lot_seq).padStart(3, '0')}`;
  }, [customLotNumber, lotSettings]);

  const autoMatchedCutter = useMemo(
    () => findMatchingCutter(nextLotPreview, activeCutters),
    [nextLotPreview, activeCutters]
  );

  const selectedProduct = useMemo(
    () => activeProducts.find((p) => p.product_id === selectedProductId) ?? null,
    [activeProducts, selectedProductId]
  );

  const initProductSizes = (prodId: string) => {
    const prod = activeProducts.find((p) => p.product_id === prodId);
    const nextSizes: Record<string, number> = {};
    const nextWeights: Record<string, number> = {};
    (prod?.sizes ?? []).forEach((s) => {
      nextSizes[s] = 0;
      nextWeights[s] = 1;
    });
    setSizeQuantities(nextSizes);
    setDistWeights(nextWeights);
  };

  const openNewLotModal = () => {
    const firstProd = activeProducts[0]?.product_id ?? '';
    setSelectedProductId(firstProd);
    initProductSizes(firstProd);
    setCustomLotNumber('');
    setNotes('');
    const preview = `${lotSettings.lot_prefix}-${String(lotSettings.next_lot_seq).padStart(3, '0')}`;
    const matched = findMatchingCutter(preview, activeCutters);
    setSelectedCutterId(matched?.worker_id ?? activeCutters[0]?.worker_id ?? '');
    setLotModal(true);
  };

  useEffect(() => {
    if (!lotModal) return;
    if (autoMatchedCutter && !selectedCutterId) {
      setSelectedCutterId(autoMatchedCutter.worker_id);
    }
  }, [autoMatchedCutter, lotModal, selectedCutterId]);

  const qtySummary = useMemo(() => computeSizeQuantitiesSummary(sizeQuantities), [sizeQuantities]);

  const distributionPreview = useMemo(() => {
    if (!selectedProduct) return {};
    return distributeTotalAcrossSizes(selectedProduct.sizes, distTotal, distMode, distWeights);
  }, [selectedProduct, distTotal, distMode, distWeights]);

  const selectedCutter = useMemo(
    () => activeCutters.find((c) => c.worker_id === selectedCutterId) ?? null,
    [activeCutters, selectedCutterId]
  );

  const cutterRangeMismatch = useMemo(() => {
    if (!selectedCutter) return false;
    const lotNum = extractLotNumericPart(nextLotPreview);
    if (lotNum === null) return false;
    if (selectedCutter.cutter_lot_range_start === null || selectedCutter.cutter_lot_range_end === null) return false;
    return lotNum < selectedCutter.cutter_lot_range_start || lotNum > selectedCutter.cutter_lot_range_end;
  }, [selectedCutter, nextLotPreview]);

  const canManageLots = Boolean(session?.active_company?.permissions.manageLots);

  const createLot = async () => {
    try {
      if (!selectedProductId) {
        notify('error', 'Select an ACTIVE product first.');
        return;
      }
      if (!selectedCutterId) {
        notify('error', 'Selecting an active Cutter is mandatory.');
        return;
      }
      if (qtySummary.totalPieces <= 0) {
        notify('error', 'Enter positive quantities across one or more sizes.');
        return;
      }
      if (lotSettings.cutter_range_mode === 'STRICT' && cutterRangeMismatch) {
        notify('error', 'Strict Cutter Range Mode is enabled: selected Cutter range does not match this Lot number.');
        return;
      }

      const res = await apiRequest<{ lot_number: string; total_pieces: number; total_dozens: number }>('/lots', {
        method: 'POST',
        body: {
          product_id: selectedProductId,
          cutter_id: selectedCutterId,
          lot_number: customLotNumber.trim() || undefined,
          sizes: sizeQuantities,
          planned_qty: qtySummary.totalPieces,
          notes,
        },
      });
      notify(
        'success',
        `Created ${res.lot_number} (${res.total_pieces} pcs / ${res.total_dozens} dz) with frozen Product Rate Snapshot.`
      );
      setLotModal(false);
      await load();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to create lot');
    }
  };

  const completeLot = async (lot: Lot) => {
    try {
      await apiRequest(`/lots/${lot.lot_id}/complete`, { method: 'POST' });
      notify('success', `${lot.lot_number} completed. Eligible Lot-level holds released.`);
      await load();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Lot cannot be completed yet');
    }
  };

  const fieldCls =
    'w-full h-9 px-3 bg-[#0e1116] border border-[#262d38] rounded text-xs text-[#e6edf3] focus:outline-none focus:border-[#3b82f6]';
  const labelCls = 'block text-[11px] text-[#9aa5b4] mb-1';

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#262d38] pb-3">
        <div>
          <h1 className="text-lg font-semibold text-[#e6edf3]">Production Lots & Frozen Snapshots</h1>
          <p className="text-xs text-[#9aa5b4]">
            Every Lot snapshots its Product sizes, stage policy, and Worker Rate Matrix permanently at creation.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setActiveView('masters')}
            className="h-9 px-3 text-xs bg-[#1b2029] hover:bg-[#222834] border border-[#262d38] text-[#e6edf3] rounded flex items-center gap-1.5 whitespace-nowrap"
          >
            <Layers className="w-3.5 h-3.5 text-[#93c5fd]" />
            <span>Open Masters</span>
          </button>
          {canManageLots && (
            <button
              type="button"
              onClick={openNewLotModal}
              className="h-9 px-3.5 text-xs font-medium text-white bg-[#2563eb] hover:bg-[#1d4ed8] rounded flex items-center gap-1.5 whitespace-nowrap"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>New Lot</span>
            </button>
          )}
        </div>
      </div>

      <div className="border border-[#262d38] rounded-md bg-[#151921] overflow-x-auto">
        <table className="w-full text-xs">
          <thead className="bg-[#12161d] text-[#9aa5b4] border-b border-[#262d38]">
            <tr>
              <th className="text-left font-medium px-4 py-2.5">Lot</th>
              <th className="text-left font-medium px-4 py-2.5">Product</th>
              <th className="text-left font-medium px-4 py-2.5">Assigned Cutter</th>
              <th className="text-left font-medium px-3 py-2.5">Status</th>
              <th className="text-right font-medium px-4 py-2.5">Pieces / Dozens</th>
              <th className="text-right font-medium px-3 py-2.5">Defective</th>
              <th className="text-right font-medium px-3 py-2.5">Alt Queue</th>
              <th className="text-right font-medium px-3 py-2.5">Packer Bal</th>
              <th className="text-right font-medium px-4 py-2.5">Labour / Held</th>
              <th className="text-right font-medium px-4 py-2.5">Completion Gate</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#262d38]">
            {lots.map((l) => (
              <tr key={l.lot_id} className="hover:bg-[#1b2029]/60">
                <td className="px-4 py-3 font-mono font-medium text-[#e6edf3] whitespace-nowrap">
                  <div>{l.lot_number}</div>
                  <button
                    type="button"
                    onClick={() => setSnapshotTarget(l)}
                    className="mt-0.5 text-[10px] text-[#93c5fd] hover:underline inline-flex items-center gap-1"
                  >
                    <Eye className="w-3 h-3" />
                    <span>View Snapshot</span>
                  </button>
                </td>
                <td className="px-4 py-3">
                  <div className="text-[#e6edf3] font-medium">{l.product_name}</div>
                  <div className="text-[11px] font-mono text-[#9aa5b4]">
                    {l.product_sku} · {Number(l.printing_applicable ?? 1) === 0 ? 'No Printing' : '4-Stage'}
                  </div>
                </td>
                <td className="px-4 py-3">
                  {l.cutter_name ? (
                    <div>
                      <div className="text-[#e6edf3]">{l.cutter_name}</div>
                      <div className="text-[10px] font-mono text-[#9aa5b4]">
                        {l.cutter_code}
                        {l.cutter_lot_range_start !== null && l.cutter_lot_range_end !== null
                          ? ` (${l.cutter_lot_range_start}–${l.cutter_lot_range_end})`
                          : ''}
                      </div>
                    </div>
                  ) : (
                    <span className="text-[#6b7685]">Unassigned</span>
                  )}
                </td>
                <td className="px-3 py-3 text-[#9aa5b4] whitespace-nowrap">{l.status.replace('_', ' ')}</td>
                <td className="px-4 py-3 text-right font-mono tabular-nums whitespace-nowrap">
                  <div className="text-[#e6edf3]">{formatNumber(l.total_pieces || l.planned_qty)} pcs</div>
                  <div className="text-[10px] text-[#9aa5b4]">{(l.total_dozens || l.planned_qty / 12).toFixed(2)} dz</div>
                </td>
                <td className="px-3 py-3 text-right font-mono tabular-nums text-red-300">{formatNumber(l.defective_pieces ?? 0)}</td>
                <td className="px-3 py-3 text-right font-mono tabular-nums text-amber-300">{formatNumber(l.pending_alteration)}</td>
                <td className="px-3 py-3 text-right font-mono tabular-nums">{formatNumber(l.packer_outstanding)}</td>
                <td className="px-4 py-3 text-right font-mono tabular-nums whitespace-nowrap">
                  <div>{formatCurrency(l.total_labour_cost)}</div>
                  <div className="text-[10px] text-amber-300">Held: {formatCurrency(l.held_amount)}</div>
                </td>
                <td className="px-4 py-3 text-right">
                  {l.status === 'COMPLETED' || l.status === 'CLOSED' ? (
                    <span className="text-emerald-300 font-medium">Completed</span>
                  ) : (
                    <div>
                      <button
                        type="button"
                        disabled={!l.completion_gate.eligible || !canManageLots}
                        title={l.completion_gate.blockers.join(' · ') || 'Complete lot'}
                        onClick={() => void completeLot(l)}
                        className="px-2.5 py-1 text-[11px] font-medium bg-[#2563eb] hover:bg-[#1d4ed8] disabled:bg-[#1b2029] disabled:text-[#6b7685] text-white rounded whitespace-nowrap"
                      >
                        {l.completion_gate.eligible ? 'Complete Lot' : 'Blocked'}
                      </button>
                      {!l.completion_gate.eligible && (
                        <p className="text-[10px] text-amber-300/90 mt-1 max-w-[200px] ml-auto">
                          {l.completion_gate.blockers[0]}
                        </p>
                      )}
                    </div>
                  )}
                </td>
              </tr>
            ))}
            {lots.length === 0 && (
              <tr>
                <td colSpan={10} className="px-4 py-10 text-center text-[#9aa5b4]">
                  No lots created in this company yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {/* NEW LOT MODAL */}
      <Modal
        open={lotModal}
        onClose={() => setLotModal(false)}
        title="Create Production Lot"
        subtitle={`Preview Lot #: ${nextLotPreview} · Snapshots active Product sizes & Worker Rates permanently.`}
        maxWidth="max-w-3xl"
      >
        <div className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="sm:col-span-2">
              <label className={labelCls}>ACTIVE Product *</label>
              <HybridSelect
                value={selectedProductId}
                onChange={(val) => {
                  setSelectedProductId(val);
                  initProductSizes(val);
                }}
                recentKey="lot_products"
                clearable={false}
                placeholder="Select ACTIVE product..."
                options={activeProducts.map((p) => ({
                  value: p.product_id,
                  label: p.name,
                  code: p.sku,
                  meta: p.size_group_name || p.sizes.join(', '),
                }))}
                onCreateNew={() => {
                  setLotModal(false);
                  setActiveView('masters');
                }}
                createLabel="+ Open Masters to Create Product"
              />
            </div>
            <div>
              <label className={labelCls}>Lot Number (blank = auto)</label>
              <input
                className={`${fieldCls} font-mono`}
                value={customLotNumber}
                onChange={(e) => setCustomLotNumber(e.target.value.toUpperCase())}
                placeholder={nextLotPreview}
              />
            </div>
          </div>

          {/* Mandatory Cutter selection with auto-matched lot range */}
          <div className="p-3 bg-[#0e1116] border border-[#262d38] rounded space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="text-[11px] font-medium text-[#e6edf3]">Assigned Cutter (Mandatory) *</label>
              {autoMatchedCutter && (
                <span className="text-[11px] text-emerald-300 flex items-center gap-1 font-mono">
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  Range Match: {autoMatchedCutter.name} ({autoMatchedCutter.cutter_lot_range_start}–{autoMatchedCutter.cutter_lot_range_end})
                </span>
              )}
            </div>
            <HybridSelect
              value={selectedCutterId}
              onChange={setSelectedCutterId}
              recentKey="lot_cutters"
              clearable={false}
              placeholder="Select active Cutter..."
              options={activeCutters.map((c) => ({
                value: c.worker_id,
                label: c.name,
                code: c.code,
                meta:
                  c.cutter_lot_range_start !== null && c.cutter_lot_range_end !== null
                    ? `Lot # ${c.cutter_lot_range_start}–${c.cutter_lot_range_end}`
                    : 'No lot range',
              }))}
            />
            {cutterRangeMismatch && (
              <div className="text-[11px] text-amber-300 flex items-center gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                <span>
                  {lotSettings.cutter_range_mode === 'STRICT'
                    ? 'Strict mode blocks submission when Cutter lot range does not include this Lot number.'
                    : 'Non-blocking warning: Lot number falls outside selected Cutter’s configured range.'}
                </span>
              </div>
            )}
          </div>

          {/* Ordered Size Grid + Live Dozens */}
          {selectedProduct && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-xs font-medium text-[#e6edf3]">
                    Size-Wise Quantities ({selectedProduct.size_mode === 'CUSTOM' ? 'Custom Sizes' : selectedProduct.size_group_name || 'Ordered Sizes'})
                  </h3>
                  <p className="text-[11px] text-[#9aa5b4]">Supports calculator expressions like =12*4 in any cell.</p>
                </div>
                <div className="text-right font-mono tabular-nums text-xs">
                  <span className="text-[#e6edf3] font-semibold">{formatNumber(qtySummary.totalPieces)} pcs</span>
                  <span className="text-[#9aa5b4] ml-2">({qtySummary.totalDozens.toFixed(2)} dz)</span>
                </div>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-5 gap-2.5">
                {selectedProduct.sizes.map((sz) => (
                  <div key={sz} className="p-2 bg-[#0e1116] border border-[#262d38] rounded">
                    <div className="text-[11px] font-mono text-[#93c5fd] mb-1">Size {sz}</div>
                    <CalcNumberInput
                      integerOnly
                      min={0}
                      value={sizeQuantities[sz] ?? 0}
                      ariaLabel={`Quantity for size ${sz}`}
                      onChange={(val) => setSizeQuantities((prev) => ({ ...prev, [sz]: val }))}
                    />
                  </div>
                ))}
              </div>

              {/* Explicit Distribute Quantity Helper (preview + explicit Apply button) */}
              <div className="p-3 bg-[#0e1116] border border-[#262d38] rounded space-y-2.5">
                <div className="flex flex-wrap items-end gap-2">
                  <div className="w-36">
                    <label className={labelCls}>Distribute Total (pcs)</label>
                    <CalcNumberInput integerOnly min={0} value={distTotal} onChange={setDistTotal} />
                  </div>
                  <div className="w-40">
                    <label className={labelCls}>Mode</label>
                    <select
                      className="w-full h-9 px-2 bg-[#151921] border border-[#262d38] rounded text-xs"
                      value={distMode}
                      onChange={(e) => setDistMode(e.target.value as typeof distMode)}
                    >
                      <option value="EVEN">Even Split</option>
                      <option value="PERCENTAGE">Percentage / Ratio</option>
                      <option value="CUSTOM">Custom Weights</option>
                    </select>
                  </div>
                  <button
                    type="button"
                    onClick={() => setSizeQuantities(distributionPreview)}
                    className="h-9 px-3.5 text-xs font-medium text-white bg-[#2563eb] hover:bg-[#1d4ed8] rounded whitespace-nowrap"
                  >
                    Apply Distribution
                  </button>
                </div>

                {distMode !== 'EVEN' && (
                  <div className="grid grid-cols-3 sm:grid-cols-6 gap-2">
                    {selectedProduct.sizes.map((sz) => (
                      <div key={sz}>
                        <label className="block text-[10px] font-mono text-[#9aa5b4] mb-0.5">{sz} weight</label>
                        <input
                          type="number"
                          min={0}
                          className="w-full h-7 px-2 bg-[#151921] border border-[#262d38] rounded text-[11px] font-mono"
                          value={distWeights[sz] ?? 1}
                          onChange={(e) => setDistWeights((prev) => ({ ...prev, [sz]: Number(e.target.value) }))}
                        />
                      </div>
                    ))}
                  </div>
                )}

                <div className="text-[11px] font-mono text-[#9aa5b4]">
                  Preview:{' '}
                  {selectedProduct.sizes.map((sz) => `${sz}=${distributionPreview[sz] ?? 0}`).join(' · ')}
                </div>
              </div>
            </div>
          )}

          <div>
            <label className={labelCls}>Batch / Cutting Notes</label>
            <input className={fieldCls} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Optional production note" />
          </div>

          <div className="pt-2 flex justify-end gap-2">
            <button type="button" onClick={() => setLotModal(false)} className="px-3.5 py-2 text-xs bg-[#1b2029] border border-[#262d38] rounded">
              Cancel
            </button>
            <button type="button" onClick={() => void createLot()} className="px-4 py-2 text-xs font-medium text-white bg-[#2563eb] hover:bg-[#1d4ed8] rounded">
              Create Lot ({formatNumber(qtySummary.totalPieces)} pcs)
            </button>
          </div>
        </div>
      </Modal>

      {/* VIEW FROZEN SNAPSHOT MODAL */}
      <Modal
        open={Boolean(snapshotTarget)}
        onClose={() => setSnapshotTarget(null)}
        title={`Frozen Lot Snapshot — ${snapshotTarget?.lot_number ?? ''}`}
        subtitle="Immutable product & worker rate configuration captured at Lot creation."
        maxWidth="max-w-2xl"
      >
        {snapshotTarget && (
          <div className="space-y-4 text-xs">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 p-3 bg-[#0e1116] border border-[#262d38] rounded">
              <div>
                <div className="text-[10px] text-[#9aa5b4]">Product</div>
                <div className="font-medium text-[#e6edf3]">{snapshotTarget.product_name}</div>
              </div>
              <div>
                <div className="text-[10px] text-[#9aa5b4]">Total Qty</div>
                <div className="font-mono text-[#e6edf3]">
                  {formatNumber(snapshotTarget.total_pieces)} pcs ({(snapshotTarget.total_dozens || 0).toFixed(2)} dz)
                </div>
              </div>
              <div>
                <div className="text-[10px] text-[#9aa5b4]">Workflow</div>
                <div className="font-mono text-[#e6edf3]">
                  {(['CUTTING', 'PRINTING', 'STITCHING', 'PACKING'] as const)
                    .filter((st) =>
                      snapshotTarget.snapshot_meta?.workflow_json
                        ? snapshotTarget.snapshot_meta.workflow_json[st] !== false
                        : st === 'PRINTING'
                        ? Number(snapshotTarget.snapshot_meta?.printing_applicable ?? snapshotTarget.printing_applicable ?? 1) === 1
                        : true
                    )
                    .map((s) => stageLabel(s).slice(0, 3))
                    .join(' → ')}
                </div>
              </div>
              <div>
                <div className="text-[10px] text-[#9aa5b4]">Alt Hold Policy</div>
                <div className="font-mono text-[#e6edf3]">
                  {Number(snapshotTarget.snapshot_meta?.alteration_hold_enabled ?? 1) === 1 ? 'Enabled' : 'Disabled'}
                </div>
              </div>
            </div>

            <div>
              <h3 className="font-medium text-[#e6edf3] mb-1.5">
                Size Breakdown ({snapshotTarget.snapshot_meta?.size_mode === 'CUSTOM' ? 'Custom Ordered' : snapshotTarget.size_group_name || 'Standard'})
              </h3>
              <div className="flex flex-wrap gap-2">
                {Object.entries(snapshotTarget.sizes || {}).map(([sz, q]) => (
                  <span key={sz} className="px-2.5 py-1 bg-[#0e1116] border border-[#262d38] rounded font-mono">
                    {sz}: <strong>{q}</strong> pcs
                  </span>
                ))}
              </div>
            </div>

            <div>
              <h3 className="font-medium text-[#e6edf3] mb-1.5">Frozen Worker Rates</h3>
              <div className="border border-[#262d38] rounded overflow-hidden">
                <table className="w-full">
                  <thead className="bg-[#12161d] text-[#9aa5b4] border-b border-[#262d38]">
                    <tr>
                      <th className="text-left px-3 py-2 font-medium">Stage · Pricing Rule</th>
                      <th className="text-left px-3 py-2 font-medium">Size</th>
                      <th className="text-left px-3 py-2 font-medium">Basis</th>
                      <th className="text-right px-3 py-2 font-medium">Frozen Rate</th>
                      <th className="text-right px-3 py-2 font-medium">Alt Rate</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#262d38]">
                    {snapshotTarget.rate_snapshot.map((r, i) => (
                      <tr key={i}>
                        <td className="px-3 py-2">
                          <div className="font-medium text-[#e6edf3]">{stageLabel(r.stage)}</div>
                          {r.explain && <div className="text-[10px] text-[#93c5fd]">{r.explain}</div>}
                        </td>
                        <td className="px-3 py-2 font-mono text-[#9aa5b4]">{r.size_code || 'All'}</td>
                        <td className="px-3 py-2 text-[#9aa5b4]">{basisLabel(r.rate_basis)}</td>
                        <td className="px-3 py-2 text-right font-mono">{formatCurrency(r.rate)}</td>
                        <td className="px-3 py-2 text-right font-mono text-[#9aa5b4]">
                          {r.alteration_rate > 0 ? formatCurrency(r.alteration_rate) : '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
