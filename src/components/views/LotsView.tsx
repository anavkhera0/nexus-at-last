import React, { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Copy,
  Eye,
  Layers,
  Pencil,
  Plus,
  Printer,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
} from 'lucide-react';
import { useNexusStore } from '../../hooks/useNexusStore';
import { apiRequest, getCachedApi } from '../../lib/api';
import { resolveSuggestedCutter } from '../../lib/autofill';
import {
  companyScopedStorageKey,
  computeLotAgeDays,
  createIdempotencyKey,
  estimateLotLabourCost,
  getMissingBaseRateStages,
  isLotLockedStatus,
  resolveLotNextAction,
} from '../../lib/smartErp';
import {
  basisLabel,
  computeSizeQuantitiesSummary,
  distributeTotalAcrossSizes,
  extractLotNumericPart,
  findMatchingCutter,
  formatCurrency,
  formatDate,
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
  default_cutter_id?: string | null;
  default_cutter_name?: string | null;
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
  stage_progress?: Record<string, number>;
  active_entries_count?: number;
  can_delete?: boolean;
  packer_outstanding: number;
  pending_alteration: number;
  defective_pieces: number;
  held_amount: number;
  total_labour_cost: number;
  completion_gate: { eligible: boolean; blockers: string[] };
  notes?: string;
  created_at?: string;
}

type LotSortKey = 'newest' | 'oldest' | 'lot_num' | 'held' | 'packer_bal';

export function LotsView() {
  const { session, companyEpoch, notify, setActiveView, navigateTo, navigationTarget, clearNavigationTarget } = useNexusStore();
  const activeCompanyId = session?.active_company?.company_id ?? null;

  const [lots, setLots] = useState<Lot[]>(
    () => getCachedApi<{ lots: Lot[] }>('/lots')?.lots ?? []
  );
  const [products, setProducts] = useState<Product[]>(
    () => getCachedApi<{ products: Product[] }>('/products')?.products ?? []
  );
  const [workers, setWorkers] = useState<WorkerRow[]>(
    () => getCachedApi<{ workers: WorkerRow[] }>('/workers')?.workers ?? []
  );
  const [lotSettings, setLotSettings] = useState(() => {
    const cached = getCachedApi<{ settings: { lot_prefix?: string; next_lot_seq?: number; cutter_range_mode?: string } }>('/settings/holds');
    return {
      lot_prefix: cached?.settings?.lot_prefix || 'LOT',
      next_lot_seq: Number(cached?.settings?.next_lot_seq || 1),
      cutter_range_mode: cached?.settings?.cutter_range_mode || 'WARN',
    };
  });
  const [refreshing, setRefreshing] = useState(false);

  // Modals
  const [lotModal, setLotModal] = useState(false);
  const [snapshotTarget, setSnapshotTarget] = useState<Lot | null>(null);
  const [jobCardTarget, setJobCardTarget] = useState<Lot | null>(null);
  const [editTarget, setEditTarget] = useState<Lot | null>(null);
  const [editCutterId, setEditCutterId] = useState('');
  const [editNotes, setEditNotes] = useState('');
  const [editSizes, setEditSizes] = useState<Record<string, number>>({});
  const [editOverrideReason, setEditOverrideReason] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<Lot | null>(null);
  const [deletingLot, setDeletingLot] = useState(false);
  const [completeTarget, setCompleteTarget] = useState<Lot | null>(null);
  const [completingLot, setCompletingLot] = useState(false);
  const [blockerTarget, setBlockerTarget] = useState<Lot | null>(null);

  // Filters & sorting
  const [search, setSearch] = useState('');
  const deferredSearch = useDeferredValue(search);
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [cutterFilter, setCutterFilter] = useState('ALL');
  const [sortBy, setSortBy] = useState<LotSortKey>('newest');

  // Create form state
  const [selectedProductId, setSelectedProductId] = useState('');
  const [selectedCutterId, setSelectedCutterId] = useState('');
  const [cutterManuallyPinned, setCutterManuallyPinned] = useState(false);
  const [customLotNumber, setCustomLotNumber] = useState('');
  const [sizeQuantities, setSizeQuantities] = useState<Record<string, number>>({});
  const [notes, setNotes] = useState('');
  const [cutterOverrideReason, setCutterOverrideReason] = useState('');
  const [creatingLot, setCreatingLot] = useState(false);
  const createKeyRef = useRef(createIdempotencyKey('lot'));

  // Quantity distribution helper
  const [distTotal, setDistTotal] = useState(120);
  const [distMode, setDistMode] = useState<'EVEN' | 'PERCENTAGE' | 'CUSTOM'>('EVEN');
  const [distWeights, setDistWeights] = useState<Record<string, number>>({});

  const load = useCallback(async (fresh = false) => {
    if (fresh) setRefreshing(true);
    try {
      const [lRes, pRes, wRes, sRes] = await Promise.all([
        apiRequest<{ lots: Lot[] }>('/lots', { fresh }),
        apiRequest<{ products: Product[] }>('/products', { fresh }),
        apiRequest<{ workers: WorkerRow[] }>('/workers', { fresh }),
        apiRequest<{ settings: { lot_prefix: string; next_lot_seq: number; cutter_range_mode?: string } }>('/settings/holds', { fresh }),
      ]);
      setLots(lRes.lots);
      setProducts(pRes.products);
      setWorkers(wRes.workers);
      setLotSettings({
        lot_prefix: sRes.settings.lot_prefix || 'LOT',
        next_lot_seq: Number(sRes.settings.next_lot_seq || 1),
        cutter_range_mode: sRes.settings.cutter_range_mode || 'WARN',
      });
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to load lots');
    } finally {
      setRefreshing(false);
    }
  }, [notify]);

  useEffect(() => {
    if (!session?.active_company) return;
    void load(false);
  }, [load, companyEpoch, session?.active_company?.company_id]);

  useEffect(() => {
    if (!navigationTarget || navigationTarget.view !== 'lots') return;
    if (navigationTarget.search !== undefined) setSearch(navigationTarget.search);
    if (navigationTarget.lotId && lots.length > 0) {
      const match = lots.find((l) => l.lot_id === navigationTarget.lotId);
      if (match) setSnapshotTarget(match);
    }
    clearNavigationTarget();
  }, [navigationTarget, lots, clearNavigationTarget]);

  const activeProducts = useMemo(() => products.filter((p) => p.active === 1 && p.status === 'ACTIVE'), [products]);
  const activeCutters = useMemo(() => workers.filter((w) => w.active === 1 && w.primary_category === 'CUTTER'), [workers]);

  const autoNextLotPreview = useMemo(() => {
    const existingSet = new Set(lots.map((l) => l.lot_number.toLowerCase()));
    const prefix = lotSettings.lot_prefix || 'LOT';
    let seq = Math.max(1, Number(lotSettings.next_lot_seq || 1));
    while (existingSet.has(`${prefix}-${String(seq).padStart(3, '0')}`.toLowerCase())) {
      seq += 1;
    }
    return `${prefix}-${String(seq).padStart(3, '0')}`;
  }, [lots, lotSettings]);

  const nextLotPreview = useMemo(
    () => (customLotNumber.trim() ? customLotNumber.trim().toUpperCase() : autoNextLotPreview),
    [customLotNumber, autoNextLotPreview]
  );

  const duplicateCustomLot = useMemo(() => {
    const custom = customLotNumber.trim().toLowerCase();
    if (!custom) return false;
    return lots.some((l) => l.lot_number.toLowerCase() === custom);
  }, [customLotNumber, lots]);

  const autoMatchedCutter = useMemo(
    () => findMatchingCutter(nextLotPreview, activeCutters),
    [nextLotPreview, activeCutters]
  );

  const selectedProduct = useMemo(
    () => activeProducts.find((p) => p.product_id === selectedProductId) ?? null,
    [activeProducts, selectedProductId]
  );

  const recentCutterIds = useMemo<string[]>(() => {
    if (typeof localStorage === 'undefined') return [];
    try {
      const key = companyScopedStorageKey(activeCompanyId, 'recent_lot_cutters');
      const raw = localStorage.getItem(key);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      return [];
    }
  }, [lotModal, activeCompanyId]);

  const recordRecentCutter = (cutterId: string) => {
    if (!cutterId || typeof localStorage === 'undefined') return;
    try {
      const key = companyScopedStorageKey(activeCompanyId, 'recent_lot_cutters');
      const next = [cutterId, ...recentCutterIds.filter((r) => r !== cutterId)].slice(0, 4);
      localStorage.setItem(key, JSON.stringify(next));
    } catch {
      // ignore
    }
  };

  const cutterSuggestion = useMemo(
    () =>
      resolveSuggestedCutter({
        lotNumber: nextLotPreview,
        cutters: activeCutters,
        productDefaultCutterId: selectedProduct?.default_cutter_id,
        recentCutterIds,
      }),
    [nextLotPreview, activeCutters, selectedProduct?.default_cutter_id, recentCutterIds]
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
    createKeyRef.current = createIdempotencyKey('lot');
    const firstProd = activeProducts.find((p) => getMissingBaseRateStages(p).length === 0) ?? activeProducts[0];
    const firstProdId = firstProd?.product_id ?? '';
    setSelectedProductId(firstProdId);
    initProductSizes(firstProdId);
    setCustomLotNumber('');
    setNotes('');
    setCutterOverrideReason('');
    setCutterManuallyPinned(false);
    const suggested = resolveSuggestedCutter({
      lotNumber: autoNextLotPreview,
      cutters: activeCutters,
      productDefaultCutterId: firstProd?.default_cutter_id,
      recentCutterIds,
    });
    setSelectedCutterId(suggested.cutter?.worker_id ?? activeCutters[0]?.worker_id ?? '');
    setLotModal(true);
  };

  const cloneLot = (lot: Lot) => {
    const prod = activeProducts.find((p) => p.product_id === lot.product_id);
    if (!prod) {
      notify('error', 'Source product is no longer ACTIVE and cannot be cloned.');
      return;
    }
    createKeyRef.current = createIdempotencyKey('lot');
    setSelectedProductId(prod.product_id);
    const nextSizes: Record<string, number> = {};
    const nextWeights: Record<string, number> = {};
    prod.sizes.forEach((s) => {
      nextSizes[s] = Number(lot.sizes[s] ?? 0);
      nextWeights[s] = 1;
    });
    setSizeQuantities(nextSizes);
    setDistWeights(nextWeights);
    setCustomLotNumber('');
    setNotes(`Cloned from ${lot.lot_number}`);
    setCutterOverrideReason('');
    const hasOrigCutter = Boolean(lot.cutter_id && activeCutters.some((c) => c.worker_id === lot.cutter_id));
    setCutterManuallyPinned(hasOrigCutter);
    setSelectedCutterId(
      hasOrigCutter && lot.cutter_id
        ? lot.cutter_id
        : activeCutters[0]?.worker_id || ''
    );
    setLotModal(true);
  };

  const openEditModal = (lot: Lot) => {
    setEditTarget(lot);
    setEditCutterId(lot.cutter_id || activeCutters[0]?.worker_id || '');
    setEditNotes(lot.notes || '');
    setEditOverrideReason('');
    const ordered = lot.snapshot_meta?.ordered_sizes?.length
      ? lot.snapshot_meta.ordered_sizes
      : Object.keys(lot.sizes || {});
    const nextEditSizes: Record<string, number> = {};
    ordered.forEach((sz) => {
      nextEditSizes[sz] = Number(lot.sizes?.[sz] ?? 0);
    });
    Object.entries(lot.sizes || {}).forEach(([sz, q]) => {
      if (!(sz in nextEditSizes)) nextEditSizes[sz] = Number(q ?? 0);
    });
    setEditSizes(nextEditSizes);
  };

  const hasFilters = Boolean(search.trim() || statusFilter !== 'ALL' || cutterFilter !== 'ALL' || sortBy !== 'newest');

  const clearFilters = () => {
    setSearch('');
    setStatusFilter('ALL');
    setCutterFilter('ALL');
    setSortBy('newest');
  };

  const filteredLots = useMemo(() => {
    const q = deferredSearch.trim().toLowerCase();
    const list = lots.filter((l) => {
      if (statusFilter !== 'ALL' && l.status !== statusFilter) return false;
      if (cutterFilter !== 'ALL' && (l.cutter_id || 'UNASSIGNED') !== cutterFilter) return false;
      if (!q) return true;
      return (
        l.lot_number.toLowerCase().includes(q) ||
        l.product_name.toLowerCase().includes(q) ||
        l.product_sku.toLowerCase().includes(q) ||
        (l.cutter_name || '').toLowerCase().includes(q) ||
        (l.notes || '').toLowerCase().includes(q)
      );
    });

    return [...list].sort((a, b) => {
      if (sortBy === 'oldest') {
        return new Date(a.created_at || 0).getTime() - new Date(b.created_at || 0).getTime();
      }
      if (sortBy === 'lot_num') {
        const na = extractLotNumericPart(a.lot_number) ?? 0;
        const nb = extractLotNumericPart(b.lot_number) ?? 0;
        return nb - na || b.lot_number.localeCompare(a.lot_number);
      }
      if (sortBy === 'held') return b.held_amount - a.held_amount;
      if (sortBy === 'packer_bal') return b.packer_outstanding - a.packer_outstanding;
      return new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime();
    });
  }, [lots, deferredSearch, statusFilter, cutterFilter, sortBy]);

  const summary = useMemo(() => {
    let activeCount = 0;
    let totalPieces = 0;
    let packerBal = 0;
    let pendingAlt = 0;
    let heldWages = 0;
    for (const l of lots) {
      if (l.status !== 'COMPLETED' && l.status !== 'CLOSED') activeCount += 1;
      totalPieces += l.total_pieces || l.planned_qty || 0;
      packerBal += l.packer_outstanding || 0;
      pendingAlt += l.pending_alteration || 0;
      heldWages += l.held_amount || 0;
    }
    return { activeCount, totalPieces, packerBal, pendingAlt, heldWages };
  }, [lots]);

  useEffect(() => {
    if (!lotModal) return;
    if (autoMatchedCutter && (!selectedCutterId || !cutterManuallyPinned)) {
      if (selectedCutterId !== autoMatchedCutter.worker_id) {
        setSelectedCutterId(autoMatchedCutter.worker_id);
      }
    }
  }, [autoMatchedCutter, lotModal, selectedCutterId, cutterManuallyPinned]);

  const qtySummary = useMemo(() => computeSizeQuantitiesSummary(sizeQuantities), [sizeQuantities]);
  const editQtySummary = useMemo(() => computeSizeQuantitiesSummary(editSizes), [editSizes]);
  const selectedProductMissingStages = useMemo(
    () => (selectedProduct ? getMissingBaseRateStages(selectedProduct) : []),
    [selectedProduct]
  );

  const labourEstimate = useMemo(() => {
    if (!selectedProduct) return null;
    return estimateLotLabourCost(
      qtySummary.totalPieces,
      selectedProduct.workflow,
      selectedProduct.printing_applicable,
      selectedProduct.rates || []
    );
  }, [selectedProduct, qtySummary.totalPieces]);

  const distributionPreview = useMemo(() => {
    if (!selectedProduct) return {};
    return distributeTotalAcrossSizes(selectedProduct.sizes, distTotal, distMode, distWeights);
  }, [selectedProduct, distTotal, distMode, distWeights]);

  const selectedCutter = useMemo(
    () => activeCutters.find((c) => c.worker_id === selectedCutterId) ?? null,
    [activeCutters, selectedCutterId]
  );

  const editCutter = useMemo(
    () => activeCutters.find((c) => c.worker_id === editCutterId) ?? null,
    [activeCutters, editCutterId]
  );

  const checkRangeMismatch = (lotNumber: string, cutter: WorkerRow | null) => {
    if (!cutter) return false;
    const lotNum = extractLotNumericPart(lotNumber);
    if (lotNum === null) return false;
    if (cutter.cutter_lot_range_start === null || cutter.cutter_lot_range_end === null) return false;
    return lotNum < cutter.cutter_lot_range_start || lotNum > cutter.cutter_lot_range_end;
  };

  const cutterRangeMismatch = useMemo(
    () => checkRangeMismatch(nextLotPreview, selectedCutter),
    [selectedCutter, nextLotPreview]
  );

  const editRangeMismatch = useMemo(
    () => Boolean(editTarget && editCutterId !== editTarget.cutter_id && checkRangeMismatch(editTarget.lot_number, editCutter)),
    [editTarget, editCutter, editCutterId]
  );

  const canManageLots = Boolean(session?.active_company?.permissions.manageLots);
  const canOverrideCutter = Boolean(session?.active_company?.permissions.overrideWorkflowWarnings);

  const createLot = async () => {
    if (creatingLot) return;
    if (!selectedProductId) {
      notify('error', 'Select an ACTIVE product first.');
      return;
    }
    if (selectedProductMissingStages.length > 0) {
      notify(
        'error',
        `Configure base rates for ${selectedProductMissingStages.map(stageLabel).join(', ')} in Products & Rates before creating a lot.`
      );
      return;
    }
    if (duplicateCustomLot) {
      notify('error', `Lot number "${customLotNumber.trim().toUpperCase()}" already exists.`);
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
    const needsOverride = lotSettings.cutter_range_mode === 'STRICT' && cutterRangeMismatch;
    if (needsOverride && !canOverrideCutter) {
      notify('error', 'Strict Cutter Range Mode: supervisor permission required to override this Cutter mismatch.');
      return;
    }
    if (needsOverride && cutterOverrideReason.trim().length < 5) {
      notify('error', 'Enter a written supervisor override reason (at least 5 characters) to override the cutter range.');
      return;
    }

    setCreatingLot(true);
    try {
      const res = await apiRequest<{
        lot_id: string;
        lot_number: string;
        total_pieces: number;
        total_dozens: number;
        cutter_warning?: string;
      }>('/lots', {
        method: 'POST',
        headers: { 'Idempotency-Key': createKeyRef.current },
        body: {
          product_id: selectedProductId,
          cutter_id: selectedCutterId,
          lot_number: customLotNumber.trim().toUpperCase() || undefined,
          sizes: sizeQuantities,
          planned_qty: qtySummary.totalPieces,
          notes: notes.trim(),
          ...(needsOverride ? { allow_override: true, override_reason: cutterOverrideReason.trim() } : {}),
        },
      });
      recordRecentCutter(selectedCutterId);
      notify(
        res.cutter_warning ? 'info' : 'success',
        res.cutter_warning
          ? `Created ${res.lot_number}. Note: ${res.cutter_warning}`
          : `Created ${res.lot_number} (${res.total_pieces} pcs / ${res.total_dozens} dz) with frozen rate snapshot.`,
        {
          label: 'Open on Floor',
          onClick: () => navigateTo({ view: 'production', lotId: res.lot_id }),
        }
      );
      setLotModal(false);
      await load(true);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to create lot');
    } finally {
      setCreatingLot(false);
    }
  };

  const saveEditLot = async () => {
    if (!editTarget || savingEdit) return;
    const isLocked = isLotLockedStatus(editTarget.status);
    if (!isLocked && !editCutterId) {
      notify('error', 'Assigned Cutter cannot be empty.');
      return;
    }
    if (editTarget.can_delete && editQtySummary.totalPieces <= 0) {
      notify('error', 'Total planned pieces must exceed zero.');
      return;
    }
    const needsOverride = !isLocked && lotSettings.cutter_range_mode === 'STRICT' && editRangeMismatch;
    if (needsOverride && !canOverrideCutter) {
      notify('error', 'Supervisor permission required to override Cutter range.');
      return;
    }
    if (needsOverride && editOverrideReason.trim().length < 5) {
      notify('error', 'Enter a written override reason (at least 5 characters).');
      return;
    }

    setSavingEdit(true);
    try {
      const payload: Record<string, unknown> = {
        notes: editNotes.trim(),
      };
      if (!isLocked) {
        payload.cutter_id = editCutterId;
        if (needsOverride) {
          payload.allow_override = true;
          payload.override_reason = editOverrideReason.trim();
        }
      }
      if (editTarget.can_delete) {
        payload.sizes = editSizes;
      }
      await apiRequest(`/lots/${editTarget.lot_id}`, {
        method: 'PATCH',
        body: payload,
      });
      if (!isLocked && editCutterId) recordRecentCutter(editCutterId);
      notify('success', `Updated ${editTarget.lot_number}.`);
      setEditTarget(null);
      await load(true);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to update lot');
    } finally {
      setSavingEdit(false);
    }
  };

  const confirmDeleteLot = async () => {
    if (!deleteTarget || deletingLot) return;
    setDeletingLot(true);
    try {
      await apiRequest(`/lots/${deleteTarget.lot_id}`, { method: 'DELETE' });
      notify('success', `Deleted empty lot ${deleteTarget.lot_number}.`);
      setDeleteTarget(null);
      await load(true);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to delete lot');
    } finally {
      setDeletingLot(false);
    }
  };

  const confirmCompleteLot = async () => {
    if (!completeTarget || completingLot) return;
    setCompletingLot(true);
    try {
      await apiRequest(`/lots/${completeTarget.lot_id}/complete`, {
        method: 'POST',
        headers: { 'Idempotency-Key': createIdempotencyKey(`done_${completeTarget.lot_id}`) },
      });
      notify('success', `${completeTarget.lot_number} completed. Eligible lot-level holds released.`);
      setCompleteTarget(null);
      await load(true);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Lot cannot be completed yet');
    } finally {
      setCompletingLot(false);
    }
  };

  const fieldCls =
    'w-full h-9 px-3 bg-[#0e1116] border border-[#262d38] rounded text-xs text-[#e6edf3] focus:outline-none focus:border-[#3b82f6]';
  const labelCls = 'block text-[11px] text-[#9aa5b4] mb-1';

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#262d38] pb-3">
        <div>
          <h1 className="text-lg font-semibold text-[#e6edf3]">Production Lots & Frozen Snapshots</h1>
          <p className="text-xs text-[#9aa5b4]">
            Every lot locks its product sizes, workflow stages, and worker rate matrix at creation.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void load(true)}
            disabled={refreshing}
            aria-label="Refresh lots"
            className="h-9 px-2.5 text-xs bg-[#151921] hover:bg-[#1b2029] border border-[#262d38] text-[#9aa5b4] hover:text-[#e6edf3] rounded inline-flex items-center gap-1.5"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
          </button>
          <button
            type="button"
            onClick={() => navigateTo({ view: 'masters', subTab: 'products' })}
            className="h-9 px-3 text-xs bg-[#1b2029] hover:bg-[#222834] border border-[#262d38] text-[#e6edf3] rounded flex items-center gap-1.5 whitespace-nowrap"
          >
            <Layers className="w-3.5 h-3.5 text-[#93c5fd]" />
            <span className="hidden sm:inline">Products & Rates</span>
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

      {/* Compact Lot Manager Summary Strip */}
      <div className="grid grid-cols-2 sm:grid-cols-5 border border-[#262d38] rounded-md bg-[#151921] divide-y sm:divide-y-0 sm:divide-x divide-[#262d38]">
        {[
          { label: 'Active Lots', value: formatNumber(summary.activeCount), sub: `${lots.length} total` },
          { label: 'Total Planned', value: `${formatNumber(summary.totalPieces)} pcs`, sub: `${(summary.totalPieces / 12).toFixed(1)} dz` },
          { label: 'Packer Balance', value: `${formatNumber(summary.packerBal)} pcs`, sub: 'Unreconciled', tone: summary.packerBal > 0 ? 'text-[#93c5fd]' : undefined },
          { label: 'Pending Alt', value: `${formatNumber(summary.pendingAlt)} pcs`, sub: 'Stitcher rework', tone: summary.pendingAlt > 0 ? 'text-amber-300' : undefined },
          { label: 'Held Wages', value: formatCurrency(summary.heldWages), sub: 'Across all lots', tone: summary.heldWages > 0 ? 'text-amber-300' : undefined },
        ].map((kpi) => (
          <div key={kpi.label} className="px-3.5 py-2.5">
            <p className="text-[10px] text-[#9aa5b4] uppercase tracking-wider">{kpi.label}</p>
            <p className={`mt-0.5 text-sm font-semibold font-mono tabular-nums ${kpi.tone ?? 'text-[#e6edf3]'}`}>{kpi.value}</p>
            <p className="text-[10px] text-[#6b7685]">{kpi.sub}</p>
          </div>
        ))}
      </div>

      {/* Search, Status, Cutter Filter & Sort Bar */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative flex-1 min-w-[200px]">
          <Search className="w-3.5 h-3.5 text-[#9aa5b4] absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            className="w-full h-9 pl-8 pr-3 bg-[#151921] border border-[#262d38] rounded text-xs text-[#e6edf3] placeholder-[#6b7685] focus:outline-none focus:border-[#3b82f6]"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search lot #, product, SKU, cutter, or notes..."
          />
        </div>
        <select
          aria-label="Filter lots by status"
          className="h-9 px-2.5 bg-[#151921] border border-[#262d38] rounded text-xs text-[#e6edf3]"
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
        >
          <option value="ALL">All Statuses</option>
          <option value="IN_PROGRESS">In Progress</option>
          <option value="COMPLETED">Completed</option>
          <option value="CLOSED">Closed</option>
        </select>
        <select
          aria-label="Filter lots by cutter"
          className="h-9 px-2.5 bg-[#151921] border border-[#262d38] rounded text-xs text-[#e6edf3]"
          value={cutterFilter}
          onChange={(e) => setCutterFilter(e.target.value)}
        >
          <option value="ALL">All Cutters</option>
          {activeCutters.map((c) => (
            <option key={c.worker_id} value={c.worker_id}>
              {c.name} ({c.code})
            </option>
          ))}
          <option value="UNASSIGNED">Unassigned</option>
        </select>
        <select
          aria-label="Sort lots"
          className="h-9 px-2.5 bg-[#151921] border border-[#262d38] rounded text-xs text-[#e6edf3]"
          value={sortBy}
          onChange={(e) => setSortBy(e.target.value as LotSortKey)}
        >
          <option value="newest">Sort: Newest</option>
          <option value="oldest">Sort: Oldest</option>
          <option value="lot_num">Sort: Lot #</option>
          <option value="held">Sort: Highest Held</option>
          <option value="packer_bal">Sort: Packer Bal</option>
        </select>
        {hasFilters && (
          <button
            type="button"
            onClick={clearFilters}
            className="h-9 px-2.5 text-xs text-[#93c5fd] hover:underline inline-flex items-center gap-1"
          >
            <RotateCcw className="w-3 h-3" />
            <span>Reset</span>
          </button>
        )}
        <span className="text-[11px] font-mono text-[#6b7685] ml-auto">
          {filteredLots.length}/{lots.length} lots
        </span>
      </div>

      {/* Lots Table */}
      <div className="border border-[#262d38] rounded-md bg-[#151921] overflow-x-auto scroll-pane">
        <table className="w-full text-xs">
          <thead className="bg-[#12161d] text-[#9aa5b4] border-b border-[#262d38]">
            <tr>
              <th className="text-left font-medium px-4 py-2.5 whitespace-nowrap">Lot & Actions</th>
              <th className="text-left font-medium px-4 py-2.5 whitespace-nowrap">Product</th>
              <th className="text-left font-medium px-3 py-2.5 whitespace-nowrap">Cutter</th>
              <th className="text-left font-medium px-3 py-2.5 whitespace-nowrap">Pipeline Progress</th>
              <th className="text-right font-medium px-3 py-2.5 whitespace-nowrap">Qty</th>
              <th className="text-right font-medium px-3 py-2.5 whitespace-nowrap">Def / Alt / Pack</th>
              <th className="text-right font-medium px-3 py-2.5 whitespace-nowrap">Labour / Held</th>
              <th className="text-right font-medium px-4 py-2.5 whitespace-nowrap">Completion Gate</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#262d38]">
            {filteredLots.map((l) => {
              const planned = Math.max(1, l.total_pieces || l.planned_qty || 1);
              const ageDays = computeLotAgeDays(l.created_at);
              const isOpen = l.status !== 'COMPLETED' && l.status !== 'CLOSED';
              const reqStages = (['CUTTING', 'PRINTING', 'STITCHING', 'PACKING'] as const).filter((st) =>
                l.snapshot_meta?.workflow_json
                  ? l.snapshot_meta.workflow_json[st] !== false
                  : st === 'PRINTING'
                  ? Number(l.snapshot_meta?.printing_applicable ?? l.printing_applicable ?? 1) === 1
                  : true
              );

              return (
                <tr key={l.lot_id} className="perf-row hover:bg-[#1b2029]/70 transition-colors">
                  <td className="px-4 py-3 font-mono whitespace-nowrap align-top">
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => navigateTo({ view: 'production', lotId: l.lot_id })}
                        className="font-semibold text-[#93c5fd] hover:underline"
                        title="Open in Production Floor"
                      >
                        {l.lot_number}
                      </button>
                      <span
                        className={`text-[10px] ${
                          isOpen && ageDays >= 7 ? 'text-amber-300' : 'text-[#6b7685]'
                        }`}
                        title={l.created_at ? `Created ${formatDate(l.created_at)}` : undefined}
                      >
                        {ageDays === 0 ? 'Today' : `${ageDays}d`}
                      </span>
                    </div>
                    <div className="mt-1.5 flex flex-wrap items-center gap-2.5 text-[10px]">
                      <button
                        type="button"
                        onClick={() => setSnapshotTarget(l)}
                        className="text-[#93c5fd] hover:underline inline-flex items-center gap-0.5"
                      >
                        <Eye className="w-3 h-3" />
                        <span>Rates</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setJobCardTarget(l)}
                        className="text-[#c9d1d9] hover:text-[#e6edf3] inline-flex items-center gap-0.5"
                      >
                        <Printer className="w-3 h-3" />
                        <span>Card</span>
                      </button>
                      {canManageLots && (
                        <>
                          <button
                            type="button"
                            onClick={() => openEditModal(l)}
                            className="text-[#c9d1d9] hover:text-[#e6edf3] inline-flex items-center gap-0.5"
                          >
                            <Pencil className="w-3 h-3" />
                            <span>Edit</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => cloneLot(l)}
                            className="text-[#c9d1d9] hover:text-[#e6edf3] inline-flex items-center gap-0.5"
                          >
                            <Copy className="w-3 h-3" />
                            <span>Clone</span>
                          </button>
                          {l.can_delete && (
                            <button
                              type="button"
                              onClick={() => setDeleteTarget(l)}
                              className="text-red-300 hover:underline inline-flex items-center gap-0.5"
                              title="Delete empty lot"
                            >
                              <Trash2 className="w-3 h-3" />
                              <span>Del</span>
                            </button>
                          )}
                        </>
                      )}
                    </div>
                  </td>

                  <td className="px-4 py-3 align-top">
                    <div className="text-[#e6edf3] font-medium">{l.product_name}</div>
                    <div className="text-[11px] font-mono text-[#9aa5b4]">
                      {l.product_sku} · {Number(l.printing_applicable ?? 1) === 0 ? '3-Stage' : '4-Stage'}
                    </div>
                    {l.notes && (
                      <div className="mt-0.5 text-[10px] text-[#6b7685] max-w-[200px] truncate" title={l.notes}>
                        {l.notes}
                      </div>
                    )}
                  </td>

                  <td className="px-3 py-3 align-top whitespace-nowrap">
                    {l.cutter_name && l.cutter_id ? (
                      <div>
                        <button
                          type="button"
                          onClick={() => navigateTo({ view: 'worker-pay', workerId: l.cutter_id!, search: l.cutter_name ?? '' })}
                          className="text-[#e6edf3] hover:text-[#93c5fd] hover:underline text-left"
                        >
                          {l.cutter_name}
                        </button>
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

                  <td className="px-3 py-3 align-top min-w-[165px]">
                    <div className="space-y-1">
                      {reqStages.map((st) => {
                        const done = l.stage_progress?.[st] ?? 0;
                        const pct = Math.min(1, Math.max(0, done / planned));
                        const shortLbl = st === 'CUTTING' ? 'CUT' : st === 'PRINTING' ? 'PRT' : st === 'STITCHING' ? 'STH' : 'PCK';
                        return (
                          <div key={st} className="flex items-center gap-2 text-[10px] font-mono tabular-nums">
                            <span className="w-7 text-[#9aa5b4] shrink-0">{shortLbl}</span>
                            <div className="flex-1 h-1.5 bg-[#0e1116] border border-[#262d38] rounded-sm overflow-hidden">
                              <div
                                className={`h-full origin-left ${pct >= 1 ? 'bg-emerald-500' : 'bg-[#3b82f6]'}`}
                                style={{ transform: `scaleX(${pct})` }}
                              />
                            </div>
                            <span className={`w-10 text-right shrink-0 ${pct >= 1 ? 'text-emerald-300' : 'text-[#c9d1d9]'}`}>
                              {formatNumber(done)}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  </td>

                  <td className="px-3 py-3 text-right font-mono tabular-nums whitespace-nowrap align-top">
                    <div className="text-[#e6edf3]">{formatNumber(l.total_pieces || l.planned_qty)} pcs</div>
                    <div className="text-[10px] text-[#9aa5b4]">{(l.total_dozens || l.planned_qty / 12).toFixed(2)} dz</div>
                  </td>

                  <td className="px-3 py-3 text-right font-mono tabular-nums whitespace-nowrap align-top">
                    <div className="text-[11px] flex items-center justify-end gap-1.5">
                      <span className={l.defective_pieces > 0 ? 'text-red-300' : 'text-[#6b7685]'} title="Defective pieces">
                        {formatNumber(l.defective_pieces ?? 0)}
                      </span>
                      <span className="text-[#6b7685]">/</span>
                      <span className={l.pending_alteration > 0 ? 'text-amber-300' : 'text-[#6b7685]'} title="Pending alteration">
                        {formatNumber(l.pending_alteration)}
                      </span>
                      <span className="text-[#6b7685]">/</span>
                      <span className={l.packer_outstanding > 0 ? 'text-[#93c5fd]' : 'text-[#6b7685]'} title="Packer balance">
                        {formatNumber(l.packer_outstanding)}
                      </span>
                    </div>
                    <div className="text-[10px] text-[#6b7685] mt-0.5">
                      {l.status.replace('_', ' ')}
                    </div>
                  </td>

                  <td className="px-3 py-3 text-right font-mono tabular-nums whitespace-nowrap align-top">
                    <div className="text-[#e6edf3]">{formatCurrency(l.total_labour_cost)}</div>
                    <div className={`text-[10px] ${l.held_amount > 0 ? 'text-amber-300' : 'text-[#6b7685]'}`}>
                      Held: {formatCurrency(l.held_amount)}
                    </div>
                  </td>

                  <td className="px-4 py-3 text-right align-top whitespace-nowrap">
                    {(() => {
                      const nextAct = resolveLotNextAction(l);
                      if (isLotLockedStatus(l.status)) {
                        return (
                          <div className="space-y-1">
                            <span className="text-emerald-300 font-medium inline-flex items-center gap-1">
                              <CheckCircle2 className="w-3.5 h-3.5" />
                              <span>{l.status === 'CLOSED' ? 'Closed' : 'Completed'}</span>
                            </span>
                            <div>
                              <button
                                type="button"
                                onClick={() => navigateTo({ view: nextAct.view, lotId: nextAct.lotId, search: nextAct.search })}
                                className="text-[10px] text-[#93c5fd] hover:underline"
                              >
                                {nextAct.label}
                              </button>
                            </div>
                          </div>
                        );
                      }
                      if (l.completion_gate.eligible) {
                        return (
                          <button
                            type="button"
                            disabled={!canManageLots}
                            onClick={() => setCompleteTarget(l)}
                            className="px-2.5 py-1.5 text-[11px] font-medium bg-[#2563eb] hover:bg-[#1d4ed8] disabled:bg-[#1b2029] disabled:text-[#6b7685] text-white rounded whitespace-nowrap"
                          >
                            Complete Lot
                          </button>
                        );
                      }
                      return (
                        <div className="space-y-1">
                          <div className="flex items-center justify-end gap-1.5">
                            <button
                              type="button"
                              onClick={() =>
                                navigateTo({
                                  view: nextAct.view,
                                  lotId: nextAct.lotId,
                                  stage: nextAct.stage,
                                  search: nextAct.search,
                                })
                              }
                              className="px-2 py-1 text-[11px] font-medium text-[#93c5fd] bg-[#1b2029] hover:bg-[#232935] border border-[#262d38] rounded whitespace-nowrap inline-flex items-center gap-1"
                            >
                              <span>{nextAct.label}</span>
                              <ArrowRight className="w-3 h-3" />
                            </button>
                            <button
                              type="button"
                              onClick={() => setBlockerTarget(l)}
                              className="px-2 py-1 text-[11px] font-medium text-amber-300 bg-amber-500/10 hover:bg-amber-500/15 border border-amber-500/30 rounded whitespace-nowrap"
                              title={l.completion_gate.blockers.join(' · ')}
                            >
                              {l.completion_gate.blockers.length} Block
                            </button>
                          </div>
                          <p className="text-[10px] text-[#9aa5b4] max-w-[200px] ml-auto truncate" title={l.completion_gate.blockers[0]}>
                            {l.completion_gate.blockers[0]}
                          </p>
                        </div>
                      );
                    })()}
                  </td>
                </tr>
              );
            })}
            {filteredLots.length === 0 && (
              <tr>
                <td colSpan={8} className="px-4 py-12 text-center">
                  <p className="text-xs text-[#9aa5b4]">
                    {hasFilters ? 'No lots match your active filters.' : 'No production lots created yet.'}
                  </p>
                  <div className="mt-3 flex justify-center gap-2">
                    {hasFilters && (
                      <button
                        type="button"
                        onClick={clearFilters}
                        className="h-8 px-3 text-xs text-[#e6edf3] bg-[#1b2029] border border-[#262d38] rounded"
                      >
                        Clear Filters
                      </button>
                    )}
                    {canManageLots && !hasFilters && (
                      <button
                        type="button"
                        onClick={openNewLotModal}
                        className="h-8 px-3 text-xs font-medium text-white bg-[#2563eb] hover:bg-[#1d4ed8] rounded"
                      >
                        Create First Lot
                      </button>
                    )}
                  </div>
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {/* CREATE LOT MODAL */}
      <Modal
        open={lotModal}
        onClose={() => !creatingLot && setLotModal(false)}
        title="Create Production Lot"
        subtitle={`Preview Lot #: ${nextLotPreview} · Snapshots active Product sizes & Worker Rates permanently.`}
        maxWidth="max-w-3xl"
      >
        <div
          className="space-y-4"
          onKeyDown={(e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
              e.preventDefault();
              void createLot();
            }
          }}
        >
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="sm:col-span-2">
              <label className={labelCls}>ACTIVE Product *</label>
              <HybridSelect
                value={selectedProductId}
                onChange={(val) => {
                  setSelectedProductId(val);
                  initProductSizes(val);
                  setCutterManuallyPinned(false);
                  const prod = activeProducts.find((p) => p.product_id === val);
                  const nextSug = resolveSuggestedCutter({
                    lotNumber: nextLotPreview,
                    cutters: activeCutters,
                    productDefaultCutterId: prod?.default_cutter_id,
                    recentCutterIds,
                  });
                  if (nextSug.cutter) setSelectedCutterId(nextSug.cutter.worker_id);
                }}
                recentKey="lot_products"
                clearable={false}
                placeholder="Select ACTIVE product..."
                options={activeProducts.map((p) => {
                  const missing = getMissingBaseRateStages(p);
                  return {
                    value: p.product_id,
                    label: p.name,
                    code: p.sku,
                    meta: missing.length > 0 ? `Missing rates: ${missing.join(', ')}` : p.size_group_name || p.sizes.join(', '),
                  };
                })}
                onCreateNew={() => {
                  setLotModal(false);
                  navigateTo({ view: 'masters', subTab: 'products' });
                }}
                createLabel="+ Open Masters to Create Product"
              />
              {activeProducts.length === 0 && (
                <p className="mt-1 text-[11px] text-amber-300">
                  No ACTIVE products found.{' '}
                  <button
                    type="button"
                    onClick={() => {
                      setLotModal(false);
                      navigateTo({ view: 'masters', subTab: 'products' });
                    }}
                    className="text-[#93c5fd] hover:underline"
                  >
                    Open Products & Rates
                  </button>
                </p>
              )}
              {selectedProduct && selectedProductMissingStages.length > 0 && (
                <p className="mt-1 text-[11px] text-amber-300">
                  Missing base rates for {selectedProductMissingStages.map(stageLabel).join(', ')}.{' '}
                  <button
                    type="button"
                    onClick={() => {
                      setLotModal(false);
                      navigateTo({ view: 'masters', subTab: 'products', search: selectedProduct.sku });
                    }}
                    className="text-[#93c5fd] hover:underline"
                  >
                    Configure Rates
                  </button>
                </p>
              )}
            </div>
            <div>
              <label className={labelCls}>Lot Number (blank = auto)</label>
              <input
                className={`${fieldCls} font-mono ${duplicateCustomLot ? 'border-red-500/70' : ''}`}
                value={customLotNumber}
                onChange={(e) => setCustomLotNumber(e.target.value.toUpperCase())}
                placeholder={autoNextLotPreview}
              />
              {duplicateCustomLot && (
                <p className="mt-1 text-[10px] text-red-300">Lot number already exists in this company.</p>
              )}
            </div>
          </div>

          {/* Mandatory Cutter selection with auto-matched lot range */}
          <div className="p-3 bg-[#0e1116] border border-[#262d38] rounded space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="text-[11px] font-medium text-[#e6edf3]">Assigned Cutter (Mandatory) *</label>
              {autoMatchedCutter && (
                <div className="flex items-center gap-2">
                  <span className="text-[11px] text-emerald-300 flex items-center gap-1 font-mono">
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    Range Match: {autoMatchedCutter.name} ({autoMatchedCutter.cutter_lot_range_start}–{autoMatchedCutter.cutter_lot_range_end})
                  </span>
                  {selectedCutterId !== autoMatchedCutter.worker_id && (
                    <button
                      type="button"
                      onClick={() => {
                        setCutterManuallyPinned(false);
                        setSelectedCutterId(autoMatchedCutter.worker_id);
                      }}
                      className="text-[10px] text-[#93c5fd] hover:underline"
                    >
                      Use Range Match
                    </button>
                  )}
                </div>
              )}
            </div>
            <HybridSelect
              value={selectedCutterId}
              onChange={(val) => {
                setCutterManuallyPinned(true);
                setSelectedCutterId(val);
              }}
              recentKey="lot_cutters"
              clearable={false}
              hintText={
                activeCutters.length === 0
                  ? 'No active Cutters found — add one in Masters'
                  : cutterSuggestion.cutter?.worker_id === selectedCutterId
                  ? cutterSuggestion.hint
                  : 'Manually selected cutter · Editable'
              }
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
            {activeCutters.length === 0 && (
              <p className="text-[11px] text-amber-300">
                Add at least one active Cutter before creating a lot.{' '}
                <button
                  type="button"
                  onClick={() => {
                    setLotModal(false);
                    navigateTo({ view: 'masters', subTab: 'workers' });
                  }}
                  className="text-[#93c5fd] hover:underline"
                >
                  Open Workers Master
                </button>
              </p>
            )}
            {cutterRangeMismatch && (
              <div className="space-y-2 pt-1">
                <div className="text-[11px] text-amber-300 flex items-center gap-1.5">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                  <span>
                    {lotSettings.cutter_range_mode === 'STRICT'
                      ? canOverrideCutter
                        ? 'Strict Cutter Range Mode: enter a supervisor override reason below to proceed.'
                        : 'Strict mode blocks submission when Cutter lot range does not include this Lot number.'
                      : 'Non-blocking warning: Lot number falls outside selected Cutter’s configured range.'}
                  </span>
                </div>
                {lotSettings.cutter_range_mode === 'STRICT' && canOverrideCutter && (
                  <input
                    className={fieldCls}
                    value={cutterOverrideReason}
                    onChange={(e) => setCutterOverrideReason(e.target.value)}
                    placeholder="Written supervisor override reason (required & audited)..."
                  />
                )}
              </div>
            )}
          </div>

          {/* Ordered Size Grid + Live Dozens & Estimated Labour Cost */}
          {selectedProduct && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-xs font-medium text-[#e6edf3]">
                    Size-Wise Quantities ({selectedProduct.size_mode === 'CUSTOM' ? 'Custom Sizes' : selectedProduct.size_group_name || 'Ordered Sizes'})
                  </h3>
                  <p className="text-[11px] text-[#9aa5b4]">Supports math (=12*4) and Shift+↑/↓ (±12 pcs).</p>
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
                      showDozenHint
                      value={sizeQuantities[sz] ?? 0}
                      ariaLabel={`Quantity for size ${sz}`}
                      onChange={(val) => setSizeQuantities((prev) => ({ ...prev, [sz]: val }))}
                    />
                  </div>
                ))}
              </div>

              {/* Explicit Distribute Quantity Helper */}
              <div className="p-3 bg-[#0e1116] border border-[#262d38] rounded space-y-2.5">
                <div className="flex flex-wrap items-end gap-2">
                  <div className="w-36">
                    <label className={labelCls}>Distribute Total (pcs)</label>
                    <CalcNumberInput integerOnly min={0} value={distTotal} onChange={setDistTotal} />
                  </div>
                  <div className="flex items-center gap-1 pb-0.5">
                    {[60, 120, 240, 360].map((preset) => (
                      <button
                        key={preset}
                        type="button"
                        onClick={() => setDistTotal(preset)}
                        className={`h-9 px-2 rounded border font-mono text-[11px] transition-colors ${
                          distTotal === preset
                            ? 'bg-[#2563eb]/20 border-[#3b82f6] text-[#93c5fd]'
                            : 'bg-[#151921] border-[#262d38] text-[#9aa5b4] hover:text-[#e6edf3]'
                        }`}
                      >
                        {preset}
                      </button>
                    ))}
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
                  Preview: {selectedProduct.sizes.map((sz) => `${sz}=${distributionPreview[sz] ?? 0}`).join(' · ')}
                </div>
              </div>

              {/* Live Labour Cost Estimate */}
              {labourEstimate && (
                <div className="p-3 bg-[#12161d] border border-[#262d38] rounded flex flex-wrap items-center justify-between gap-3 text-xs">
                  <div>
                    <div className="text-[11px] text-[#9aa5b4]">Estimated Stage Labour Cost (Base Rates)</div>
                    {labourEstimate.missingStages.length > 0 && (
                      <div className="text-[10px] text-amber-300 mt-0.5">
                        Missing base rates for: {labourEstimate.missingStages.map(stageLabel).join(', ')}
                      </div>
                    )}
                  </div>
                  <div className="font-mono tabular-nums text-right">
                    <span className="font-semibold text-[#e6edf3]">{formatCurrency(labourEstimate.total)}</span>
                    <span className="text-[10px] text-[#9aa5b4] ml-2">
                      ({formatCurrency(labourEstimate.perDozen)}/dz · {formatCurrency(labourEstimate.perPiece)}/pc)
                    </span>
                  </div>
                </div>
              )}
            </div>
          )}

          <div>
            <label className={labelCls}>Batch / Cutting Notes</label>
            <input className={fieldCls} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Optional production note" />
          </div>

          <div className="pt-2 flex items-center justify-between gap-2">
            <span className="hidden sm:inline text-[10px] font-mono text-[#6b7685]">Ctrl+Enter to submit</span>
            <div className="flex justify-end gap-2 ml-auto">
              <button
                type="button"
                disabled={creatingLot}
                onClick={() => setLotModal(false)}
                className="px-3.5 py-2 text-xs bg-[#1b2029] border border-[#262d38] rounded"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={creatingLot || duplicateCustomLot || qtySummary.totalPieces <= 0 || selectedProductMissingStages.length > 0 || !selectedCutterId}
                onClick={() => void createLot()}
                className="px-4 py-2 text-xs font-medium text-white bg-[#2563eb] hover:bg-[#1d4ed8] disabled:opacity-50 rounded"
              >
                {creatingLot ? 'Creating Lot…' : `Create Lot (${formatNumber(qtySummary.totalPieces)} pcs)`}
              </button>
            </div>
          </div>
        </div>
      </Modal>

      {/* EDIT LOT MODAL */}
      <Modal
        open={Boolean(editTarget)}
        onClose={() => !savingEdit && setEditTarget(null)}
        title={`Edit Lot — ${editTarget?.lot_number ?? ''}`}
        subtitle={
          editTarget?.can_delete
            ? 'Untouched empty lot — you can update sizes, planned quantities, cutter, or notes.'
            : isLotLockedStatus(editTarget?.status)
            ? 'Completed lot — only notes can be updated. Cutter, sizes, and frozen rates are locked.'
            : 'Update assigned cutter or notes. Frozen rates and size breakdown remain locked once work starts.'
        }
        maxWidth={editTarget?.can_delete ? 'max-w-xl' : 'max-w-md'}
      >
        {editTarget && (
          <div className="space-y-4 text-xs">
            <div>
              <label className={labelCls}>Assigned Cutter {isLotLockedStatus(editTarget.status) ? '(Locked)' : '*'}</label>
              {isLotLockedStatus(editTarget.status) ? (
                <input
                  readOnly
                  className={`${fieldCls} text-[#9aa5b4]`}
                  value={editTarget.cutter_name ? `${editTarget.cutter_name} (${editTarget.cutter_code || ''})` : 'Unassigned'}
                />
              ) : (
                <HybridSelect
                  value={editCutterId}
                  onChange={setEditCutterId}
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
              )}
              {!isLotLockedStatus(editTarget.status) && editRangeMismatch && (
                <div className="mt-2 space-y-2">
                  <p className="text-[11px] text-amber-300 flex items-center gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                    <span>
                      {lotSettings.cutter_range_mode === 'STRICT'
                        ? 'Strict Cutter Range Mode: written override reason required.'
                        : 'Warning: outside cutter’s assigned lot range.'}
                    </span>
                  </p>
                  {lotSettings.cutter_range_mode === 'STRICT' && canOverrideCutter && (
                    <input
                      className={fieldCls}
                      value={editOverrideReason}
                      onChange={(e) => setEditOverrideReason(e.target.value)}
                      placeholder="Written override reason (required & audited)..."
                    />
                  )}
                </div>
              )}
            </div>

            {editTarget.can_delete && (
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <label className="text-[11px] font-medium text-[#e6edf3]">Size Breakdown (Editable while empty)</label>
                  <span className="font-mono tabular-nums text-[11px] text-[#9aa5b4]">
                    Total: <strong className="text-[#e6edf3]">{formatNumber(editQtySummary.totalPieces)}</strong> pcs ({editQtySummary.totalDozens.toFixed(2)} dz)
                  </span>
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  {Object.keys(editSizes).map((sz) => (
                    <div key={sz} className="p-2 bg-[#0e1116] border border-[#262d38] rounded">
                      <div className="text-[10px] font-mono text-[#93c5fd] mb-1">Size {sz}</div>
                      <CalcNumberInput
                        integerOnly
                        min={0}
                        value={editSizes[sz] ?? 0}
                        ariaLabel={`Edit quantity for size ${sz}`}
                        onChange={(val) => setEditSizes((prev) => ({ ...prev, [sz]: val }))}
                      />
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div>
              <label className={labelCls}>Notes</label>
              <textarea
                rows={3}
                className="w-full p-2.5 bg-[#0e1116] border border-[#262d38] rounded text-xs text-[#e6edf3] focus:outline-none focus:border-[#3b82f6]"
                value={editNotes}
                onChange={(e) => setEditNotes(e.target.value)}
                placeholder="Batch / cutting notes..."
              />
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                disabled={savingEdit}
                onClick={() => setEditTarget(null)}
                className="px-3.5 py-2 bg-[#1b2029] border border-[#262d38] rounded"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={savingEdit || (editTarget.can_delete && editQtySummary.totalPieces <= 0)}
                onClick={() => void saveEditLot()}
                className="px-4 py-2 font-medium text-white bg-[#2563eb] hover:bg-[#1d4ed8] disabled:opacity-50 rounded"
              >
                {savingEdit ? 'Saving…' : 'Save Changes'}
              </button>
            </div>
          </div>
        )}
      </Modal>

      {/* COMPLETE LOT CONFIRMATION MODAL */}
      <Modal
        open={Boolean(completeTarget)}
        onClose={() => !completingLot && setCompleteTarget(null)}
        title={`Complete Lot — ${completeTarget?.lot_number ?? ''}`}
        subtitle="Marks this lot COMPLETED and re-evaluates all linked per-lot worker holds."
        maxWidth="max-w-md"
      >
        {completeTarget && (
          <div className="space-y-4 text-xs">
            <div className="p-3 bg-[#0e1116] border border-[#262d38] rounded space-y-1.5 font-mono tabular-nums">
              <div className="flex justify-between">
                <span className="text-[#9aa5b4]">Product</span>
                <span className="text-[#e6edf3]">{completeTarget.product_name}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-[#9aa5b4]">Planned Qty</span>
                <span className="text-[#e6edf3]">{formatNumber(completeTarget.total_pieces)} pcs</span>
              </div>
              <div className="flex justify-between">
                <span className="text-[#9aa5b4]">Packer / Alt Open</span>
                <span className="text-emerald-300">0 / 0 pcs</span>
              </div>
              <div className="flex justify-between pt-1.5 border-t border-[#262d38]">
                <span className="text-[#9aa5b4]">Current Held Wages</span>
                <span className="text-amber-300">{formatCurrency(completeTarget.held_amount)}</span>
              </div>
            </div>
            <p className="text-[11px] text-[#9aa5b4]">
              All completion gates are satisfied. Completing this lot creates an audited record and releases eligible per-lot holds immediately.
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                disabled={completingLot}
                onClick={() => setCompleteTarget(null)}
                className="px-3.5 py-2 bg-[#1b2029] border border-[#262d38] rounded"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={completingLot}
                onClick={() => void confirmCompleteLot()}
                className="px-4 py-2 font-medium text-white bg-[#2563eb] hover:bg-[#1d4ed8] disabled:opacity-50 rounded"
              >
                {completingLot ? 'Completing…' : 'Confirm Complete Lot'}
              </button>
            </div>
          </div>
        )}
      </Modal>

      {/* BLOCKERS RESOLVER MODAL */}
      <Modal
        open={Boolean(blockerTarget)}
        onClose={() => setBlockerTarget(null)}
        title={`Completion Blockers — ${blockerTarget?.lot_number ?? ''}`}
        subtitle="Resolve these items before marking the lot completed."
        maxWidth="max-w-md"
      >
        {blockerTarget && (
          <div className="space-y-3 text-xs">
            <ul className="space-y-2">
              {blockerTarget.completion_gate.blockers.map((b, idx) => {
                const lower = b.toLowerCase();
                const action = lower.includes('packer')
                  ? { label: 'Open Packer Balance', onClick: () => navigateTo({ view: 'packer-balance', search: blockerTarget.lot_number }) }
                  : lower.includes('alteration')
                  ? { label: 'Open Alteration Queue', onClick: () => navigateTo({ view: 'alteration', search: blockerTarget.lot_number }) }
                  : { label: 'Open Production Floor', onClick: () => navigateTo({ view: 'production', lotId: blockerTarget.lot_id }) };
                return (
                  <li key={idx} className="p-3 bg-[#0e1116] border border-[#262d38] rounded flex items-center justify-between gap-3">
                    <span className="text-amber-300 leading-snug">{b}</span>
                    <button
                      type="button"
                      onClick={() => {
                        setBlockerTarget(null);
                        action.onClick();
                      }}
                      className="text-[11px] font-medium text-[#93c5fd] hover:underline whitespace-nowrap shrink-0 inline-flex items-center gap-1"
                    >
                      <span>{action.label}</span>
                      <ArrowRight className="w-3 h-3" />
                    </button>
                  </li>
                );
              })}
            </ul>
            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => setBlockerTarget(null)}
                className="px-3.5 py-2 bg-[#1b2029] border border-[#262d38] rounded"
              >
                Close
              </button>
            </div>
          </div>
        )}
      </Modal>

      {/* DELETE EMPTY LOT MODAL */}
      <Modal
        open={Boolean(deleteTarget)}
        onClose={() => !deletingLot && setDeleteTarget(null)}
        title={`Delete Empty Lot — ${deleteTarget?.lot_number ?? ''}`}
        subtitle="Only lots with zero production entries, balances, alterations, defects, or wages can be deleted."
        maxWidth="max-w-md"
      >
        {deleteTarget && (
          <div className="space-y-4 text-xs">
            <p className="text-[#c9d1d9]">
              Delete <strong>{deleteTarget.lot_number}</strong> ({deleteTarget.product_name}, {formatNumber(deleteTarget.total_pieces)} pcs)? This action is recorded in the company audit log.
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                disabled={deletingLot}
                onClick={() => setDeleteTarget(null)}
                className="px-3.5 py-2 bg-[#1b2029] border border-[#262d38] rounded"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={deletingLot}
                onClick={() => void confirmDeleteLot()}
                className="px-4 py-2 font-medium text-white bg-red-600 hover:bg-red-700 disabled:opacity-50 rounded"
              >
                {deletingLot ? 'Deleting…' : 'Delete Lot'}
              </button>
            </div>
          </div>
        )}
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

            {snapshotTarget.notes && (
              <div className="p-2.5 bg-[#0e1116] border border-[#262d38] rounded text-[11px] text-[#c9d1d9]">
                <span className="text-[#9aa5b4]">Notes: </span>{snapshotTarget.notes}
              </div>
            )}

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

      {/* PRINTABLE LOT JOB CARD MODAL */}
      <Modal
        open={Boolean(jobCardTarget)}
        onClose={() => setJobCardTarget(null)}
        title={`Production Job Card — ${jobCardTarget?.lot_number ?? ''}`}
        subtitle={`${session?.active_company?.display_name ?? session?.active_company?.company_name ?? ''} · Cutting Floor Traveler`}
        maxWidth="max-w-2xl"
        printFriendly
      >
        {jobCardTarget && (
          <div className="space-y-4 text-xs print-surface">
            <div className="flex justify-end no-print">
              <button
                type="button"
                onClick={() => window.print()}
                className="h-8 px-3 bg-[#2563eb] text-white rounded inline-flex items-center gap-1.5"
              >
                <Printer className="w-3.5 h-3.5" />
                <span>Print Job Card</span>
              </button>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 p-3 bg-[#0e1116] border border-[#262d38] rounded">
              <div>
                <div className="text-[10px] text-[#9aa5b4]">Lot Number</div>
                <div className="font-mono font-semibold text-sm text-[#e6edf3]">{jobCardTarget.lot_number}</div>
              </div>
              <div>
                <div className="text-[10px] text-[#9aa5b4]">Product</div>
                <div className="font-medium text-[#e6edf3]">{jobCardTarget.product_name}</div>
                <div className="text-[10px] font-mono text-[#9aa5b4]">{jobCardTarget.product_sku}</div>
              </div>
              <div>
                <div className="text-[10px] text-[#9aa5b4]">Assigned Cutter</div>
                <div className="text-[#e6edf3]">{jobCardTarget.cutter_name || 'Unassigned'}</div>
              </div>
              <div>
                <div className="text-[10px] text-[#9aa5b4]">Total Planned</div>
                <div className="font-mono font-semibold text-[#e6edf3]">
                  {formatNumber(jobCardTarget.total_pieces)} pcs ({(jobCardTarget.total_dozens || 0).toFixed(2)} dz)
                </div>
              </div>
            </div>

            <div>
              <h3 className="font-medium text-[#e6edf3] mb-1.5">Ordered Size Breakdown</h3>
              <table className="w-full border border-[#262d38] rounded overflow-hidden font-mono text-[11px]">
                <thead className="bg-[#12161d] text-[#9aa5b4]">
                  <tr>
                    {Object.keys(jobCardTarget.sizes || {}).map((sz) => (
                      <th key={sz} className="px-2.5 py-1.5 text-center border-r border-[#262d38] last:border-r-0">
                        {sz}
                      </th>
                    ))}
                    <th className="px-2.5 py-1.5 text-center">TOTAL</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    {Object.entries(jobCardTarget.sizes || {}).map(([sz, q]) => (
                      <td key={sz} className="px-2.5 py-2 text-center border-r border-[#262d38] last:border-r-0">
                        {q}
                      </td>
                    ))}
                    <td className="px-2.5 py-2 text-center font-semibold">{jobCardTarget.total_pieces}</td>
                  </tr>
                </tbody>
              </table>
            </div>

            <div>
              <h3 className="font-medium text-[#e6edf3] mb-1.5">Stage Sign-Off Sheet</h3>
              <table className="w-full border border-[#262d38] rounded overflow-hidden text-[11px]">
                <thead className="bg-[#12161d] text-[#9aa5b4]">
                  <tr>
                    <th className="text-left px-3 py-1.5">Stage</th>
                    <th className="text-left px-3 py-1.5">Worker Name</th>
                    <th className="text-right px-3 py-1.5">Completed Qty</th>
                    <th className="text-right px-3 py-1.5">Rate</th>
                    <th className="text-center px-3 py-1.5">Sign / Date</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#262d38]">
                  {(['CUTTING', 'PRINTING', 'STITCHING', 'PACKING'] as const)
                    .filter((st) =>
                      jobCardTarget.snapshot_meta?.workflow_json
                        ? jobCardTarget.snapshot_meta.workflow_json[st] !== false
                        : st === 'PRINTING'
                        ? Number(jobCardTarget.snapshot_meta?.printing_applicable ?? jobCardTarget.printing_applicable ?? 1) === 1
                        : true
                    )
                    .map((st) => {
                      const baseRate = jobCardTarget.rate_snapshot.find((r) => r.stage === st && !r.worker_id && !r.size_code);
                      return (
                        <tr key={st}>
                          <td className="px-3 py-3 font-medium">{stageLabel(st)}</td>
                          <td className="px-3 py-3 text-[#6b7685]">____________________</td>
                          <td className="px-3 py-3 text-right text-[#6b7685]">__________ pcs</td>
                          <td className="px-3 py-3 text-right font-mono">
                            {baseRate ? `${formatCurrency(baseRate.rate)}/${baseRate.rate_basis.replace('PER_', '').toLowerCase()}` : '—'}
                          </td>
                          <td className="px-3 py-3 text-center text-[#6b7685]">____________</td>
                        </tr>
                      );
                    })}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
