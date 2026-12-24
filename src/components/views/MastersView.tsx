import React, { useCallback, useDeferredValue, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, ArrowLeft, ArrowRight, Check, Copy, Edit3, History, Plus, Power, Search, Trash2, X } from 'lucide-react';
import { useNexusStore } from '../../hooks/useNexusStore';
import { apiRequest, getCachedApi } from '../../lib/api';
import {
  suggestGroupCode,
  suggestReasonCode,
  suggestSkuFromName,
  suggestWorkerCode,
} from '../../lib/autofill';
import {
  basisLabel,
  categoryLabel,
  computeStandardLabourCost,
  convertRateDisplay,
  formatCurrency,
  formatDate,
  formatRatePair,
  stageLabel,
} from '../../lib/validation';
import type {
  Brand,
  DefectPenaltyRule,
  ProductGroup,
  ProductType,
  ProductWorkflow,
  ProductionStage,
  RateBasis,
  RatePricingMode,
  ReasonMaster,
  SizeGroup,
  WorkerCategory,
} from '../../types';
import { CalcNumberInput } from '../ui/CalcNumberInput';
import { HybridSelect } from '../ui/HybridSelect';
import { Modal } from '../ui/Modal';

type MastersTab = 'products' | 'product-groups' | 'size-groups' | 'types-brands' | 'workers' | 'rates' | 'reasons';
type ProductFormTab = 'basic' | 'sizes' | 'workflow' | 'rates' | 'hold' | 'summary';

interface ProductRateRow {
  rate_id?: string;
  stage: ProductionStage;
  worker_category: WorkerCategory;
  worker_id: string | null;
  worker_name?: string | null;
  size_code: string | null;
  rate_basis: RateBasis;
  rate: number;
  pricing_mode?: RatePricingMode;
  delta_amount?: number;
  delta_basis?: RateBasis | null;
  override_reason?: string;
  alteration_rate: number;
  effective_from?: string;
  version?: number;
  updated_at?: string;
  effective_rate?: number;
  effective_basis?: RateBasis;
  explain?: string;
}

interface ProductMasterRow {
  product_id: string;
  sku: string;
  product_code: string | null;
  name: string;
  category: string;
  unit: string;
  product_group_id: string | null;
  product_group_name?: string | null;
  product_type_id: string | null;
  product_type_name?: string | null;
  brand_id: string | null;
  brand_name?: string | null;
  size_group_id: string | null;
  size_group_name: string;
  resolved_size_group_name?: string | null;
  size_mode?: 'SIZE_GROUP' | 'CUSTOM';
  custom_sizes?: string[];
  sizes: string[];
  selling_price: number;
  status: 'DRAFT' | 'ACTIVE' | 'INACTIVE';
  printing_applicable: number;
  workflow?: ProductWorkflow;
  workflow_inherited?: number;
  alteration_hold_enabled: number;
  alteration_hold_qty_cap: number | null;
  default_cutter_id?: string | null;
  default_defect_rule_id?: string | null;
  notes: string;
  active: number;
  lot_count?: number;
  earning_count?: number;
  rates: ProductRateRow[];
  effective_rates?: Record<string, { rate: number; rate_basis: RateBasis; pricing_mode: RatePricingMode; explain: string }>;
  rate_history?: ProductRateRow[];
  missing_stages?: string[];
  standard_cost_per_piece?: number;
  standard_cost_per_dozen?: number;
}

interface WorkerMasterRow {
  worker_id: string;
  code: string;
  name: string;
  primary_category: WorkerCategory;
  eligible_stages: ProductionStage[];
  phone: string;
  preferred_payment_mode?: string | null;
  cutter_lot_range_start: number | null;
  cutter_lot_range_end: number | null;
  active: number;
  cutter_lot_count?: number;
  assignment_count?: number;
}

interface StageRateDraft {
  pricing_mode: RatePricingMode;
  basis: RateBasis;
  rate: number;
  delta_amount: number;
  delta_basis: RateBasis;
  override_reason: string;
  alteration_rate: number;
}

interface ProductDraftForm {
  editingId: string | null;
  originalSizeGroupId: string | null;
  lotCount: number;
  sku: string;
  product_code: string;
  name: string;
  product_group_id: string;
  product_type_id: string;
  brand_id: string;
  unit: string;
  selling_price: number;
  printing_applicable: boolean;
  workflow: ProductWorkflow;
  workflow_inherited: boolean;
  notes: string;
  size_mode: 'SIZE_GROUP' | 'CUSTOM';
  size_group_id: string;
  custom_sizes: string[];
  customSizeInput: string;
  sizes: string[];
  alteration_hold_enabled: boolean;
  alteration_hold_qty_cap: string;
  default_cutter_id: string;
  default_defect_rule_id: string;
  autofillBanner: string | null;
  stageRates: Record<ProductionStage, StageRateDraft>;
  overrides: Array<{
    stage: ProductionStage;
    worker_id: string | null;
    size_code: string | null;
    rate_basis: RateBasis;
    rate: number;
    alteration_rate: number;
  }>;
}

interface GroupRateImpactPreview {
  product_group_id: string;
  group_name: string;
  total_linked_products: number;
  inherited_products: Array<{
    product_id: string;
    sku: string;
    name: string;
    stage: ProductionStage;
    before_rate: number;
    before_basis: RateBasis;
    after_rate: number;
    after_basis: RateBasis;
  }>;
  delta_products: Array<{
    product_id: string;
    sku: string;
    name: string;
    stage: ProductionStage;
    delta_amount: number;
    before_rate: number;
    after_rate: number;
    basis: RateBasis;
  }>;
  fixed_override_products: Array<{
    product_id: string;
    sku: string;
    name: string;
    stage: ProductionStage;
    fixed_rate: number;
    basis: RateBasis;
  }>;
  existing_lots_affected: number;
}

const DEFAULT_WORKFLOW: ProductWorkflow = {
  CUTTING: true,
  PRINTING: true,
  STITCHING: true,
  PACKING: true,
};

const STAGE_TO_CATEGORY: Record<ProductionStage, WorkerCategory> = {
  CUTTING: 'CUTTER',
  PRINTING: 'PRINTING_WORKER',
  STITCHING: 'STITCHER',
  PACKING: 'PACKER',
};

const EMPTY_STAGE_RATES = (): Record<ProductionStage, StageRateDraft> => ({
  CUTTING: { pricing_mode: 'FIXED_OVERRIDE', basis: 'PER_DOZEN', rate: 0, delta_amount: 0, delta_basis: 'PER_DOZEN', override_reason: '', alteration_rate: 0 },
  PRINTING: { pricing_mode: 'FIXED_OVERRIDE', basis: 'PER_DOZEN', rate: 0, delta_amount: 0, delta_basis: 'PER_DOZEN', override_reason: '', alteration_rate: 0 },
  STITCHING: { pricing_mode: 'FIXED_OVERRIDE', basis: 'PER_DOZEN', rate: 0, delta_amount: 0, delta_basis: 'PER_DOZEN', override_reason: '', alteration_rate: 0 },
  PACKING: { pricing_mode: 'FIXED_OVERRIDE', basis: 'PER_DOZEN', rate: 0, delta_amount: 0, delta_basis: 'PER_DOZEN', override_reason: '', alteration_rate: 0 },
});

const EMPTY_PRODUCT_FORM = (defaultSgId: string, defaultSgSizes: string[]): ProductDraftForm => ({
  editingId: null,
  originalSizeGroupId: null,
  lotCount: 0,
  sku: '',
  product_code: '',
  name: '',
  product_group_id: '',
  product_type_id: '',
  brand_id: '',
  unit: 'PCS',
  selling_price: 0,
  printing_applicable: true,
  workflow: { ...DEFAULT_WORKFLOW },
  workflow_inherited: true,
  notes: '',
  size_mode: 'SIZE_GROUP',
  size_group_id: defaultSgId,
  custom_sizes: [],
  customSizeInput: '',
  sizes: defaultSgSizes,
  alteration_hold_enabled: true,
  alteration_hold_qty_cap: '',
  default_cutter_id: '',
  default_defect_rule_id: '',
  autofillBanner: null,
  stageRates: EMPTY_STAGE_RATES(),
  overrides: [],
});

export function MastersView() {
  const { session, companyEpoch, notify } = useNexusStore();
  const [tab, setTab] = useState<MastersTab>('products');
  const [loading, setLoading] = useState(() => !getCachedApi<{ products: ProductMasterRow[] }>('/products'));

  const [products, setProducts] = useState<ProductMasterRow[]>(
    () => getCachedApi<{ products: ProductMasterRow[] }>('/products')?.products ?? []
  );
  const [productGroups, setProductGroups] = useState<ProductGroup[]>(
    () => getCachedApi<{ product_groups: ProductGroup[] }>('/product-groups')?.product_groups ?? []
  );
  const [productTypes, setProductTypes] = useState<ProductType[]>(
    () => getCachedApi<{ product_types: ProductType[] }>('/product-types')?.product_types ?? []
  );
  const [brands, setBrands] = useState<Brand[]>(
    () => getCachedApi<{ brands: Brand[] }>('/brands')?.brands ?? []
  );
  const [sizeGroups, setSizeGroups] = useState<SizeGroup[]>(
    () => getCachedApi<{ size_groups: SizeGroup[] }>('/size-groups')?.size_groups ?? []
  );
  const [workers, setWorkers] = useState<WorkerMasterRow[]>(
    () => getCachedApi<{ workers: WorkerMasterRow[] }>('/workers')?.workers ?? []
  );
  const [reasons, setReasons] = useState<ReasonMaster[]>(
    () => getCachedApi<{ reasons: ReasonMaster[] }>('/reasons')?.reasons ?? []
  );
  const [penaltyRules, setPenaltyRules] = useState<DefectPenaltyRule[]>(
    () => getCachedApi<{ rules: DefectPenaltyRule[] }>('/defect-penalty-rules')?.rules ?? []
  );

  // Filters
  const [prodQuery, setProdQuery] = useState('');
  const deferredProdQuery = useDeferredValue(prodQuery);
  const [prodStatus, setProdStatus] = useState<'ALL' | 'ACTIVE' | 'DRAFT' | 'INACTIVE'>('ALL');
  const [prodGroupFilter, setProdGroupFilter] = useState('');
  const [prodSgFilter, setProdSgFilter] = useState('');
  const [workerQuery, setWorkerQuery] = useState('');
  const deferredWorkerQuery = useDeferredValue(workerQuery);
  const [workerCatFilter, setWorkerCatFilter] = useState<'ALL' | WorkerCategory>('ALL');

  // Product 5-tab modal
  const [productModalOpen, setProductModalOpen] = useState(false);
  const [productFormTab, setProductFormTab] = useState<ProductFormTab>('basic');
  const [prodForm, setProdForm] = useState<ProductDraftForm>(() => EMPTY_PRODUCT_FORM('', []));
  const [overrideDraft, setOverrideDraft] = useState<{
    stage: ProductionStage;
    size_code: string;
    worker_id: string;
    rate_basis: RateBasis;
    rate: number;
    alteration_rate: number;
  }>({ stage: 'STITCHING', size_code: '', worker_id: '', rate_basis: 'PER_PIECE', rate: 0, alteration_rate: 0 });
  const [historyTarget, setHistoryTarget] = useState<ProductMasterRow | null>(null);

  // Inline quick-create modals inside Product form
  const [inlineModal, setInlineModal] = useState<null | 'group' | 'type' | 'brand' | 'size-group'>(null);
  const [inlineGroup, setInlineGroup] = useState({ code: '', name: '', description: '' });
  const [inlineName, setInlineName] = useState('');
  const [inlineSg, setInlineSg] = useState({ name: '', description: '', sizesText: 'S, M, L, XL' });

  const [cloneModal, setCloneModal] = useState<{
    open: boolean;
    sourceProduct: ProductMasterRow | null;
    name: string;
    sku: string;
    product_code: string;
  }>({ open: false, sourceProduct: null, name: '', sku: '', product_code: '' });

  // CRUD modals for tabs 2-7
  const [pgForm, setPgForm] = useState<{
    open: boolean;
    editingId: string | null;
    code: string;
    name: string;
    description: string;
    default_size_group_id: string;
    default_workflow: ProductWorkflow;
    default_alteration_hold_enabled: boolean;
    default_alteration_hold_qty_cap: string;
    rates: Record<ProductionStage, { rate_basis: RateBasis; rate: number; alteration_rate: number }>;
  }>({
    open: false,
    editingId: null,
    code: '',
    name: '',
    description: '',
    default_size_group_id: '',
    default_workflow: { ...DEFAULT_WORKFLOW },
    default_alteration_hold_enabled: true,
    default_alteration_hold_qty_cap: '',
    rates: {
      CUTTING: { rate_basis: 'PER_DOZEN', rate: 0, alteration_rate: 0 },
      PRINTING: { rate_basis: 'PER_DOZEN', rate: 0, alteration_rate: 0 },
      STITCHING: { rate_basis: 'PER_DOZEN', rate: 0, alteration_rate: 0 },
      PACKING: { rate_basis: 'PER_DOZEN', rate: 0, alteration_rate: 0 },
    },
  });
  const [pgImpactModal, setPgImpactModal] = useState<{
    open: boolean;
    preview: GroupRateImpactPreview | null;
  }>({ open: false, preview: null });
  const [sgForm, setSgForm] = useState<{ open: boolean; editingId: string | null; name: string; description: string; sizesText: string; display_order: number }>({
    open: false,
    editingId: null,
    name: '',
    description: '',
    sizesText: '',
    display_order: 10,
  });
  const [tbForm, setTbForm] = useState<{ open: boolean; kind: 'type' | 'brand'; editingId: string | null; name: string }>({
    open: false,
    kind: 'type',
    editingId: null,
    name: '',
  });
  const [workerModal, setWorkerModal] = useState<{
    open: boolean;
    editingId: string | null;
    code: string;
    name: string;
    primary_category: WorkerCategory;
    eligible_stages: ProductionStage[];
    phone: string;
    preferred_payment_mode: string;
    cutter_lot_range_start: string;
    cutter_lot_range_end: string;
  }>({
    open: false,
    editingId: null,
    code: '',
    name: '',
    primary_category: 'STITCHER',
    eligible_stages: ['STITCHING'],
    phone: '',
    preferred_payment_mode: '',
    cutter_lot_range_start: '',
    cutter_lot_range_end: '',
  });
  const [quickRateModal, setQuickRateModal] = useState<{
    open: boolean;
    product_id: string;
    product_name: string;
    stage: ProductionStage;
    rate_basis: RateBasis;
    rate: number;
    alteration_rate: number;
  }>({ open: false, product_id: '', product_name: '', stage: 'STITCHING', rate_basis: 'PER_PIECE', rate: 0, alteration_rate: 0 });
  const [reasonForm, setReasonForm] = useState<{
    open: boolean;
    editingId: string | null;
    reason_type: 'ALTERATION' | 'DEFECT' | 'HOLD_RELEASE' | 'ADJUSTMENT';
    code: string;
    name: string;
    penalty_mode: 'NONE' | 'FIXED' | 'PER_PIECE';
    penalty_amount: number;
    default_penalty_rule_id: string;
  }>({ open: false, editingId: null, reason_type: 'ALTERATION', code: '', name: '', penalty_mode: 'NONE', penalty_amount: 0, default_penalty_rule_id: '' });
  const [penaltyForm, setPenaltyForm] = useState<{
    open: boolean;
    editingId: string | null;
    product_id: string;
    stage: string;
    defect_category: string;
    penalty_basis: 'FIXED' | 'PER_PIECE';
    penalty_amount: number;
  }>({ open: false, editingId: null, product_id: '', stage: 'PACKING', defect_category: '', penalty_basis: 'PER_PIECE', penalty_amount: 0 });

  const canManageProducts = Boolean(session?.active_company?.permissions.manageProducts);
  const canManageWorkers = Boolean(session?.active_company?.permissions.manageWorkers);

  const loadAll = useCallback(async () => {
    setLoading((prev) => prev && !getCachedApi<{ products: ProductMasterRow[] }>('/products'));
    try {
      const [pRes, pgRes, ptRes, brRes, sgRes, wRes, rRes, dprRes] = await Promise.all([
        apiRequest<{ products: ProductMasterRow[] }>('/products'),
        apiRequest<{ product_groups: ProductGroup[] }>('/product-groups'),
        apiRequest<{ product_types: ProductType[] }>('/product-types'),
        apiRequest<{ brands: Brand[] }>('/brands'),
        apiRequest<{ size_groups: SizeGroup[] }>('/size-groups'),
        apiRequest<{ workers: WorkerMasterRow[] }>('/workers'),
        apiRequest<{ reasons: ReasonMaster[] }>('/reasons'),
        apiRequest<{ rules: DefectPenaltyRule[] }>('/defect-penalty-rules'),
      ]);
      setProducts(pRes.products);
      setProductGroups(pgRes.product_groups);
      setProductTypes(ptRes.product_types);
      setBrands(brRes.brands);
      setSizeGroups(sgRes.size_groups);
      setWorkers(wRes.workers);
      setReasons(rRes.reasons);
      setPenaltyRules(dprRes.rules);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to load master records');
    } finally {
      setLoading(false);
    }
  }, [notify]);

  useEffect(() => {
    if (!session?.active_company) return;
    void loadAll();
  }, [loadAll, companyEpoch, session?.active_company?.company_id]);

  // Derived lists
  const activeSizeGroups = useMemo(() => sizeGroups.filter((g) => g.active === 1), [sizeGroups]);
  const workerById = useMemo(() => new Map(workers.map((w) => [w.worker_id, w])), [workers]);
  const penaltyRuleById = useMemo(() => new Map(penaltyRules.map((pr) => [pr.penalty_rule_id, pr])), [penaltyRules]);

  const filteredProducts = useMemo(() => {
    const q = deferredProdQuery.trim().toLowerCase();
    return products.filter((p) => {
      if (prodStatus !== 'ALL' && p.status !== prodStatus) return false;
      if (prodGroupFilter && p.product_group_id !== prodGroupFilter) return false;
      if (prodSgFilter && p.size_group_id !== prodSgFilter) return false;
      if (q) {
        const cutterName = p.default_cutter_id ? workerById.get(p.default_cutter_id)?.name ?? '' : '';
        const ruleName = p.default_defect_rule_id ? penaltyRuleById.get(p.default_defect_rule_id)?.defect_category ?? '' : '';
        const hay = `${p.name} ${p.sku} ${p.product_code ?? ''} ${p.product_group_name ?? ''} ${p.brand_name ?? ''} ${cutterName} ${ruleName}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [products, deferredProdQuery, prodStatus, prodGroupFilter, prodSgFilter, workerById, penaltyRuleById]);

  const filteredWorkers = useMemo(() => {
    const q = deferredWorkerQuery.trim().toLowerCase();
    return workers.filter((w) => {
      if (workerCatFilter !== 'ALL' && w.primary_category !== workerCatFilter) return false;
      if (q && !`${w.name} ${w.code} ${w.phone} ${w.preferred_payment_mode ?? ''}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [workers, deferredWorkerQuery, workerCatFilter]);

  // Product Form Helpers
  const applyGroupDefaultsToForm = useCallback(
    (form: ProductDraftForm, groupId: string, forceApply = false): ProductDraftForm => {
      if (!groupId) {
        return { ...form, product_group_id: '', autofillBanner: null };
      }
      const group = productGroups.find((g) => g.product_group_id === groupId);
      if (!group) {
        return { ...form, product_group_id: groupId, autofillBanner: null };
      }
      if (!forceApply && form.editingId) {
        return { ...form, product_group_id: groupId };
      }

      const defaultSgId = group.default_size_group_id || form.size_group_id || activeSizeGroups[0]?.size_group_id || '';
      const matchedSg = sizeGroups.find((s) => s.size_group_id === defaultSgId);
      const nextSizes = matchedSg ? matchedSg.sizes.map((s) => s.name) : form.sizes;
      const nextWf: ProductWorkflow = group.default_workflow
        ? { ...group.default_workflow, CUTTING: true, STITCHING: true, PACKING: true }
        : { ...DEFAULT_WORKFLOW };
      const nextStageRates: Record<ProductionStage, StageRateDraft> = { ...form.stageRates };
      for (const st of ['CUTTING', 'PRINTING', 'STITCHING', 'PACKING'] as ProductionStage[]) {
        const grpRate = group.rates?.find((r) => r.stage === st);
        nextStageRates[st] = {
          pricing_mode: grpRate ? 'INHERIT_GROUP' : 'FIXED_OVERRIDE',
          basis: grpRate?.rate_basis ?? 'PER_DOZEN',
          rate: grpRate ? Number(grpRate.rate) : 0,
          delta_amount: 0,
          delta_basis: grpRate?.rate_basis ?? 'PER_DOZEN',
          override_reason: '',
          alteration_rate: grpRate ? Number(grpRate.alteration_rate ?? 0) : 0,
        };
      }

      return {
        ...form,
        product_group_id: groupId,
        size_mode: 'SIZE_GROUP',
        size_group_id: defaultSgId,
        sizes: nextSizes,
        workflow: nextWf,
        workflow_inherited: true,
        printing_applicable: Boolean(nextWf.PRINTING),
        alteration_hold_enabled: group.default_alteration_hold_enabled !== 0,
        alteration_hold_qty_cap:
          group.default_alteration_hold_qty_cap !== null && group.default_alteration_hold_qty_cap !== undefined
            ? String(group.default_alteration_hold_qty_cap)
            : '',
        stageRates: nextStageRates,
        autofillBanner: `Autofilled defaults & inherited rates from "${group.name}"`,
      };
    },
    [productGroups, sizeGroups, activeSizeGroups]
  );

  const openNewProduct = () => {
    const firstSg = activeSizeGroups[0];
    setProdForm(EMPTY_PRODUCT_FORM(firstSg?.size_group_id ?? '', firstSg ? firstSg.sizes.map((s) => s.name) : []));
    setProductFormTab('basic');
    setProductModalOpen(true);
  };

  const openEditProduct = (p: ProductMasterRow, initialTab: ProductFormTab = 'basic') => {
    const stageRates = EMPTY_STAGE_RATES();
    const overrides: ProductDraftForm['overrides'] = [];
    for (const r of p.rates) {
      if (!r.worker_id && !r.size_code) {
        stageRates[r.stage] = {
          pricing_mode: r.pricing_mode || 'FIXED_OVERRIDE',
          basis: r.rate_basis,
          rate: Number(r.rate),
          delta_amount: Number(r.delta_amount ?? 0),
          delta_basis: r.delta_basis ?? r.rate_basis,
          override_reason: r.override_reason ?? '',
          alteration_rate: Number(r.alteration_rate ?? 0),
        };
      } else {
        overrides.push({
          stage: r.stage,
          worker_id: r.worker_id ?? null,
          size_code: r.size_code ?? null,
          rate_basis: r.rate_basis,
          rate: Number(r.rate),
          alteration_rate: Number(r.alteration_rate ?? 0),
        });
      }
    }
    const wf: ProductWorkflow = p.workflow
      ? { ...p.workflow, CUTTING: true, STITCHING: true, PACKING: true }
      : { CUTTING: true, PRINTING: Number(p.printing_applicable ?? 1) === 1, STITCHING: true, PACKING: true };

    setProdForm({
      editingId: p.product_id,
      originalSizeGroupId: p.size_group_id,
      lotCount: Number(p.lot_count ?? 0),
      sku: p.sku,
      product_code: p.product_code ?? p.sku,
      name: p.name,
      product_group_id: p.product_group_id ?? '',
      product_type_id: p.product_type_id ?? '',
      brand_id: p.brand_id ?? '',
      unit: p.unit || 'PCS',
      selling_price: Number(p.selling_price ?? 0),
      printing_applicable: Boolean(wf.PRINTING),
      workflow: wf,
      workflow_inherited: Number(p.workflow_inherited ?? 1) === 1,
      notes: p.notes || '',
      size_mode: p.size_mode === 'CUSTOM' ? 'CUSTOM' : 'SIZE_GROUP',
      size_group_id: p.size_group_id ?? activeSizeGroups[0]?.size_group_id ?? '',
      custom_sizes: p.custom_sizes && p.custom_sizes.length > 0 ? p.custom_sizes : p.size_mode === 'CUSTOM' ? p.sizes : [],
      customSizeInput: '',
      sizes: p.sizes,
      alteration_hold_enabled: Number(p.alteration_hold_enabled ?? 1) === 1,
      alteration_hold_qty_cap: p.alteration_hold_qty_cap !== null && p.alteration_hold_qty_cap !== undefined ? String(p.alteration_hold_qty_cap) : '',
      default_cutter_id: p.default_cutter_id ?? '',
      default_defect_rule_id: p.default_defect_rule_id ?? '',
      autofillBanner: null,
      stageRates,
      overrides,
    });
    setProductFormTab(initialTab);
    setProductModalOpen(true);
  };

  const selectedSizeGroup = useMemo(
    () => sizeGroups.find((g) => g.size_group_id === prodForm.size_group_id) ?? null,
    [sizeGroups, prodForm.size_group_id]
  );

  const selectedProductGroup = useMemo(
    () => productGroups.find((g) => g.product_group_id === prodForm.product_group_id) ?? null,
    [productGroups, prodForm.product_group_id]
  );

  const resolveDraftStagePreview = useCallback(
    (stage: ProductionStage): { rate: number; basis: RateBasis; explain: string; groupBase: { rate: number; basis: RateBasis } | null; valid: boolean } => {
      const sr = prodForm.stageRates[stage];
      const grpRate = selectedProductGroup?.rates?.find((r) => r.stage === stage) ?? null;
      const groupBase = grpRate ? { rate: Number(grpRate.rate), basis: grpRate.rate_basis } : null;

      if (sr.pricing_mode === 'INHERIT_GROUP') {
        if (groupBase && groupBase.rate > 0) {
          return {
            rate: groupBase.rate,
            basis: groupBase.basis,
            explain: `${selectedProductGroup?.name ?? 'Group'} Base ${formatRatePair(groupBase.rate, groupBase.basis)}`,
            groupBase,
            valid: true,
          };
        }
        return {
          rate: 0,
          basis: sr.basis,
          explain: 'No active Product Group base rate configured for this stage',
          groupBase,
          valid: false,
        };
      }

      if (sr.pricing_mode === 'GROUP_DELTA') {
        if (groupBase && groupBase.rate > 0) {
          const convDelta = convertRateDisplay(sr.delta_amount, sr.delta_basis, groupBase.basis);
          const net = Math.round((groupBase.rate + convDelta + Number.EPSILON) * 100) / 100;
          const sign = sr.delta_amount >= 0 ? '+' : '';
          return {
            rate: net,
            basis: groupBase.basis,
            explain: `${selectedProductGroup?.name ?? 'Group'} ${formatRatePair(groupBase.rate, groupBase.basis)} ${sign}${formatRatePair(sr.delta_amount, sr.delta_basis)} = ${formatRatePair(net, groupBase.basis)}`,
            groupBase,
            valid: net > 0,
          };
        }
        return {
          rate: 0,
          basis: sr.delta_basis,
          explain: 'Select a Product Group with an active base rate first',
          groupBase,
          valid: false,
        };
      }

      return {
        rate: sr.rate,
        basis: sr.basis,
        explain: sr.rate > 0 ? `Fixed Override: ${formatRatePair(sr.rate, sr.basis)}` : 'Rate not configured',
        groupBase,
        valid: sr.rate > 0,
      };
    },
    [prodForm.stageRates, selectedProductGroup]
  );

  const handleProductSizeGroupChange = (nextSgId: string) => {
    const sg = sizeGroups.find((g) => g.size_group_id === nextSgId);
    const nextSizes = sg ? sg.sizes.map((s) => s.name) : [];
    const prunedOverrides = prodForm.overrides.filter((ov) => !ov.size_code || nextSizes.includes(ov.size_code));
    setProdForm((prev) => ({
      ...prev,
      size_mode: 'SIZE_GROUP',
      size_group_id: nextSgId,
      sizes: nextSizes,
      overrides: prunedOverrides,
    }));
  };

  const toggleProductSize = (sizeName: string) => {
    setProdForm((prev) => {
      const exists = prev.sizes.includes(sizeName);
      const next = exists ? prev.sizes.filter((s) => s !== sizeName) : [...prev.sizes, sizeName];
      return {
        ...prev,
        sizes: next,
        overrides: prev.overrides.filter((ov) => !ov.size_code || next.includes(ov.size_code)),
      };
    });
  };

  const addCustomSizeChip = () => {
    const clean = prodForm.customSizeInput.trim();
    if (!clean) return;
    if (prodForm.custom_sizes.some((s) => s.toLowerCase() === clean.toLowerCase())) {
      notify('error', `Custom size "${clean}" already exists.`);
      return;
    }
    const next = [...prodForm.custom_sizes, clean];
    setProdForm((prev) => ({
      ...prev,
      custom_sizes: next,
      sizes: next,
      customSizeInput: '',
    }));
  };

  const moveCustomSize = (idx: number, dir: -1 | 1) => {
    const target = idx + dir;
    if (target < 0 || target >= prodForm.custom_sizes.length) return;
    const next = [...prodForm.custom_sizes];
    const tmp = next[idx];
    next[idx] = next[target];
    next[target] = tmp;
    setProdForm((prev) => ({ ...prev, custom_sizes: next, sizes: next }));
  };

  const removeCustomSize = (sz: string) => {
    const next = prodForm.custom_sizes.filter((s) => s !== sz);
    const prunedCount = prodForm.overrides.filter((ov) => ov.size_code === sz).length;
    setProdForm((prev) => ({
      ...prev,
      custom_sizes: next,
      sizes: next,
      overrides: prev.overrides.filter((ov) => ov.size_code !== sz),
    }));
    if (prunedCount > 0) {
      notify('info', `Removed custom size "${sz}" and pruned ${prunedCount} size-specific rate override(s).`);
    }
  };

  const compiledRatesPayload = useMemo(() => {
    const list: Array<{
      stage: ProductionStage;
      worker_category: WorkerCategory;
      worker_id: string | null;
      size_code: string | null;
      pricing_mode: RatePricingMode;
      rate_basis: RateBasis;
      rate: number;
      delta_amount: number;
      delta_basis: RateBasis | null;
      override_reason: string;
      alteration_rate: number;
    }> = [];
    const stages: ProductionStage[] = prodForm.workflow.PRINTING
      ? ['CUTTING', 'PRINTING', 'STITCHING', 'PACKING']
      : ['CUTTING', 'STITCHING', 'PACKING'];

    for (const st of stages) {
      const sr = prodForm.stageRates[st];
      const preview = resolveDraftStagePreview(st);
      if (sr.pricing_mode === 'INHERIT_GROUP' || sr.pricing_mode === 'GROUP_DELTA' || sr.rate > 0) {
        list.push({
          stage: st,
          worker_category: STAGE_TO_CATEGORY[st],
          worker_id: null,
          size_code: null,
          pricing_mode: sr.pricing_mode,
          rate_basis: preview.basis,
          rate: sr.pricing_mode === 'FIXED_OVERRIDE' ? sr.rate : preview.rate,
          delta_amount: sr.pricing_mode === 'GROUP_DELTA' ? sr.delta_amount : 0,
          delta_basis: sr.pricing_mode === 'GROUP_DELTA' ? sr.delta_basis : null,
          override_reason: sr.override_reason,
          alteration_rate: st === 'STITCHING' ? sr.alteration_rate : 0,
        });
      }
    }
    for (const ov of prodForm.overrides) {
      if (!prodForm.workflow.PRINTING && ov.stage === 'PRINTING') continue;
      if (ov.rate > 0) {
        list.push({
          stage: ov.stage,
          worker_category: STAGE_TO_CATEGORY[ov.stage],
          worker_id: ov.worker_id || null,
          size_code: ov.size_code || null,
          pricing_mode: 'FIXED_OVERRIDE',
          rate_basis: ov.rate_basis,
          rate: ov.rate,
          delta_amount: 0,
          delta_basis: null,
          override_reason: 'Worker/Size Override',
          alteration_rate: ov.stage === 'STITCHING' ? ov.alteration_rate : 0,
        });
      }
    }
    return list;
  }, [prodForm, resolveDraftStagePreview]);

  const effectiveSummaryRates = useMemo(() => {
    const stages: ProductionStage[] = prodForm.workflow.PRINTING
      ? ['CUTTING', 'PRINTING', 'STITCHING', 'PACKING']
      : ['CUTTING', 'STITCHING', 'PACKING'];
    return stages
      .map((st) => {
        const res = resolveDraftStagePreview(st);
        return res.valid ? { stage: st, rate_basis: res.basis, rate: res.rate } : null;
      })
      .filter((x): x is { stage: ProductionStage; rate_basis: RateBasis; rate: number } => Boolean(x));
  }, [prodForm.workflow.PRINTING, resolveDraftStagePreview]);

  const labourSummary = useMemo(
    () => computeStandardLabourCost(effectiveSummaryRates, prodForm.workflow.PRINTING),
    [effectiveSummaryRates, prodForm.workflow.PRINTING]
  );

  const saveProduct = async (targetStatus: 'DRAFT' | 'ACTIVE') => {
    try {
      if (!prodForm.name.trim() || !prodForm.sku.trim()) {
        notify('error', 'Product Name and SKU are required.');
        setProductFormTab('basic');
        return;
      }
      if (prodForm.size_mode === 'CUSTOM') {
        if (prodForm.custom_sizes.length === 0) {
          notify('error', 'Add at least one custom size.');
          setProductFormTab('sizes');
          return;
        }
      } else {
        if (!prodForm.size_group_id) {
          notify('error', 'Selecting a Size Group is mandatory (or switch to Custom Sizes).');
          setProductFormTab('sizes');
          return;
        }
        if (prodForm.sizes.length === 0) {
          notify('error', 'Select at least one active size from the Size Group.');
          setProductFormTab('sizes');
          return;
        }
      }
      if (targetStatus === 'ACTIVE' && labourSummary.missingStages.length > 0) {
        notify(
          'error',
          `Cannot activate yet: RATE NOT CONFIGURED for ${labourSummary.missingStages.map(stageLabel).join(', ')}. Configure rates or Save as Draft.`
        );
        setProductFormTab('rates');
        return;
      }

      const activeSizes = prodForm.size_mode === 'CUSTOM' ? prodForm.custom_sizes : prodForm.sizes;
      const payload = {
        sku: prodForm.sku.trim().toUpperCase(),
        product_code: (prodForm.product_code || prodForm.sku).trim().toUpperCase(),
        name: prodForm.name.trim(),
        product_group_id: prodForm.product_group_id || null,
        product_type_id: prodForm.product_type_id || null,
        brand_id: prodForm.brand_id || null,
        unit: prodForm.unit || 'PCS',
        selling_price: Number(prodForm.selling_price || 0),
        printing_applicable: prodForm.workflow.PRINTING,
        workflow: prodForm.workflow,
        workflow_inherited: prodForm.workflow_inherited,
        notes: prodForm.notes,
        size_mode: prodForm.size_mode,
        size_group_id: prodForm.size_mode === 'SIZE_GROUP' ? prodForm.size_group_id : null,
        custom_sizes: prodForm.size_mode === 'CUSTOM' ? prodForm.custom_sizes : [],
        sizes: activeSizes,
        status: targetStatus,
        alteration_hold_enabled: prodForm.alteration_hold_enabled,
        alteration_hold_qty_cap: prodForm.alteration_hold_qty_cap === '' ? null : Number(prodForm.alteration_hold_qty_cap),
        default_cutter_id: prodForm.default_cutter_id || null,
        default_defect_rule_id: prodForm.default_defect_rule_id || null,
        rates: compiledRatesPayload,
      };

      if (prodForm.editingId) {
        const res = await apiRequest<{ pruned_size_rates?: number }>(`/products/${prodForm.editingId}`, {
          method: 'PATCH',
          body: payload,
        });
        notify(
          'success',
          `Updated ${payload.name} (${targetStatus})${res.pruned_size_rates ? ` · pruned ${res.pruned_size_rates} stale size rate(s)` : ''}`
        );
      } else {
        await apiRequest('/products', { method: 'POST', body: payload });
        notify('success', `Created ${payload.name} as ${targetStatus}`);
      }
      setProductModalOpen(false);
      await loadAll();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to save product');
    }
  };

  // Inline create handlers inside Product Modal
  const submitInlineCreate = async () => {
    try {
      if (inlineModal === 'group') {
        const res = await apiRequest<{ product_group_id: string }>('/product-groups', { method: 'POST', body: inlineGroup });
        await loadAll();
        setProdForm((p) => ({ ...p, product_group_id: res.product_group_id }));
        setInlineGroup({ code: '', name: '', description: '' });
      } else if (inlineModal === 'type') {
        const res = await apiRequest<{ product_type_id: string }>('/product-types', { method: 'POST', body: { name: inlineName } });
        await loadAll();
        setProdForm((p) => ({ ...p, product_type_id: res.product_type_id }));
        setInlineName('');
      } else if (inlineModal === 'brand') {
        const res = await apiRequest<{ brand_id: string }>('/brands', { method: 'POST', body: { name: inlineName } });
        await loadAll();
        setProdForm((p) => ({ ...p, brand_id: res.brand_id }));
        setInlineName('');
      } else if (inlineModal === 'size-group') {
        const sizes = inlineSg.sizesText.split(',').map((s) => s.trim()).filter(Boolean);
        const res = await apiRequest<{ size_group_id: string; sizes: string[] }>('/size-groups', {
          method: 'POST',
          body: { name: inlineSg.name, description: inlineSg.description, sizes },
        });
        await loadAll();
        setProdForm((p) => ({ ...p, size_mode: 'SIZE_GROUP', size_group_id: res.size_group_id, sizes: res.sizes }));
        setInlineSg({ name: '', description: '', sizesText: 'S, M, L, XL' });
      }
      notify('success', 'Master created and selected.');
      setInlineModal(null);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Quick create failed');
    }
  };

  const openCloneProduct = (p: ProductMasterRow) => {
    const stageRates = EMPTY_STAGE_RATES();
    const overrides: ProductDraftForm['overrides'] = [];
    for (const r of p.rates) {
      if (!r.worker_id && !r.size_code) {
        stageRates[r.stage] = {
          pricing_mode: r.pricing_mode || 'FIXED_OVERRIDE',
          basis: r.rate_basis,
          rate: Number(r.rate),
          delta_amount: Number(r.delta_amount ?? 0),
          delta_basis: r.delta_basis ?? r.rate_basis,
          override_reason: r.override_reason ?? '',
          alteration_rate: Number(r.alteration_rate ?? 0),
        };
      } else {
        overrides.push({
          stage: r.stage,
          worker_id: r.worker_id ?? null,
          size_code: r.size_code ?? null,
          rate_basis: r.rate_basis,
          rate: Number(r.rate),
          alteration_rate: Number(r.alteration_rate ?? 0),
        });
      }
    }
    const wf: ProductWorkflow = p.workflow
      ? { ...p.workflow, CUTTING: true, STITCHING: true, PACKING: true }
      : { CUTTING: true, PRINTING: Number(p.printing_applicable ?? 1) === 1, STITCHING: true, PACKING: true };

    setProdForm({
      editingId: null,
      originalSizeGroupId: null,
      lotCount: 0,
      sku: '',
      product_code: '',
      name: `${p.name} (Copy)`,
      product_group_id: p.product_group_id ?? '',
      product_type_id: p.product_type_id ?? '',
      brand_id: p.brand_id ?? '',
      unit: p.unit || 'PCS',
      selling_price: Number(p.selling_price ?? 0),
      printing_applicable: Boolean(wf.PRINTING),
      workflow: wf,
      workflow_inherited: Number(p.workflow_inherited ?? 1) === 1,
      notes: p.notes || '',
      size_mode: p.size_mode === 'CUSTOM' ? 'CUSTOM' : 'SIZE_GROUP',
      size_group_id: p.size_group_id ?? activeSizeGroups[0]?.size_group_id ?? '',
      custom_sizes: p.custom_sizes && p.custom_sizes.length > 0 ? p.custom_sizes : p.size_mode === 'CUSTOM' ? p.sizes : [],
      customSizeInput: '',
      sizes: p.sizes,
      alteration_hold_enabled: Number(p.alteration_hold_enabled ?? 1) === 1,
      alteration_hold_qty_cap: p.alteration_hold_qty_cap !== null && p.alteration_hold_qty_cap !== undefined ? String(p.alteration_hold_qty_cap) : '',
      default_cutter_id: p.default_cutter_id ?? '',
      default_defect_rule_id: p.default_defect_rule_id ?? '',
      autofillBanner: `Cloned from "${p.name}" — enter a unique SKU and customize any delta/override rates before saving.`,
      stageRates,
      overrides,
    });
    setProductFormTab('basic');
    setProductModalOpen(true);
  };

  const submitCloneProduct = async () => {
    if (!cloneModal.sourceProduct) return;
    try {
      const res = await apiRequest<{ product_id: string; product: ProductMasterRow }>(
        `/products/${cloneModal.sourceProduct.product_id}/clone`,
        {
          method: 'POST',
          body: {
            name: cloneModal.name.trim(),
            sku: cloneModal.sku.trim().toUpperCase(),
            product_code: cloneModal.product_code.trim().toUpperCase(),
          },
        }
      );
      setCloneModal({ open: false, sourceProduct: null, name: '', sku: '', product_code: '' });
      notify('success', `Cloned variant "${res.product.name}" — opening Rate Matrix to customize delta/overrides.`);
      await loadAll();
      openEditProduct(res.product, 'rates');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Clone failed');
    }
  };

  const openNewProductGroup = () => {
    setPgForm({
      open: true,
      editingId: null,
      code: '',
      name: '',
      description: '',
      default_size_group_id: activeSizeGroups[0]?.size_group_id ?? '',
      default_workflow: { ...DEFAULT_WORKFLOW },
      default_alteration_hold_enabled: true,
      default_alteration_hold_qty_cap: '',
      rates: {
        CUTTING: { rate_basis: 'PER_DOZEN', rate: 0, alteration_rate: 0 },
        PRINTING: { rate_basis: 'PER_DOZEN', rate: 0, alteration_rate: 0 },
        STITCHING: { rate_basis: 'PER_DOZEN', rate: 0, alteration_rate: 0 },
        PACKING: { rate_basis: 'PER_DOZEN', rate: 0, alteration_rate: 0 },
      },
    });
  };

  const openEditProductGroup = (g: ProductGroup) => {
    const rateMap = {
      CUTTING: { rate_basis: 'PER_DOZEN' as RateBasis, rate: 0, alteration_rate: 0 },
      PRINTING: { rate_basis: 'PER_DOZEN' as RateBasis, rate: 0, alteration_rate: 0 },
      STITCHING: { rate_basis: 'PER_DOZEN' as RateBasis, rate: 0, alteration_rate: 0 },
      PACKING: { rate_basis: 'PER_DOZEN' as RateBasis, rate: 0, alteration_rate: 0 },
    };
    for (const r of g.rates ?? []) {
      rateMap[r.stage] = {
        rate_basis: r.rate_basis,
        rate: Number(r.rate),
        alteration_rate: Number(r.alteration_rate ?? 0),
      };
    }
    setPgForm({
      open: true,
      editingId: g.product_group_id,
      code: g.code ?? '',
      name: g.name,
      description: g.description,
      default_size_group_id: g.default_size_group_id ?? '',
      default_workflow: g.default_workflow ? { ...g.default_workflow } : { ...DEFAULT_WORKFLOW },
      default_alteration_hold_enabled: g.default_alteration_hold_enabled !== 0,
      default_alteration_hold_qty_cap:
        g.default_alteration_hold_qty_cap !== null && g.default_alteration_hold_qty_cap !== undefined
          ? String(g.default_alteration_hold_qty_cap)
          : '',
      rates: rateMap,
    });
  };

  const compiledGroupRates = useCallback(() => {
    return (['CUTTING', 'PRINTING', 'STITCHING', 'PACKING'] as ProductionStage[])
      .map((st) => ({
        stage: st,
        rate_basis: pgForm.rates[st].rate_basis,
        rate: pgForm.rates[st].rate,
        alteration_rate: st === 'STITCHING' ? pgForm.rates[st].alteration_rate : 0,
      }))
      .filter((r) => r.rate > 0);
  }, [pgForm.rates]);

  const executeProductGroupSave = async () => {
    try {
      const groupBody = {
        code: pgForm.code,
        name: pgForm.name,
        description: pgForm.description,
        default_size_group_id: pgForm.default_size_group_id || null,
        default_workflow: pgForm.default_workflow,
        default_alteration_hold_enabled: pgForm.default_alteration_hold_enabled,
        default_alteration_hold_qty_cap: pgForm.default_alteration_hold_qty_cap === '' ? null : Number(pgForm.default_alteration_hold_qty_cap),
        rates: compiledGroupRates(),
      };
      if (pgForm.editingId) {
        await apiRequest(`/product-groups/${pgForm.editingId}`, { method: 'PATCH', body: groupBody });
        if (groupBody.rates.length > 0) {
          await apiRequest(`/product-groups/${pgForm.editingId}/rates`, {
            method: 'POST',
            body: { rates: groupBody.rates },
          });
        }
      } else {
        await apiRequest('/product-groups', { method: 'POST', body: groupBody });
      }
      setPgImpactModal({ open: false, preview: null });
      setPgForm((prev) => ({ ...prev, open: false }));
      notify('success', 'Product Group & default stage rates saved.');
      await loadAll();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Save failed');
    }
  };

  const handleSaveProductGroupClick = async () => {
    const rates = compiledGroupRates();
    if (!pgForm.editingId || rates.length === 0) {
      await executeProductGroupSave();
      return;
    }
    try {
      const preview = await apiRequest<GroupRateImpactPreview>(`/product-groups/${pgForm.editingId}/rate-impact-preview`, {
        method: 'POST',
        body: { rates },
      });
      const hasChanges = preview.inherited_products.length > 0 || preview.delta_products.length > 0;
      if (preview.total_linked_products > 0 && hasChanges) {
        setPgImpactModal({ open: true, preview });
      } else {
        await executeProductGroupSave();
      }
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to preview group impact');
    }
  };

  const toggleProductActive = async (p: ProductMasterRow) => {
    try {
      const res = await apiRequest<{ status: string }>(`/products/${p.product_id}/toggle-active`, { method: 'POST' });
      notify('success', `${p.name} marked ${res.status}`);
      await loadAll();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Toggle failed');
    }
  };

  const deleteProduct = async (p: ProductMasterRow) => {
    try {
      await apiRequest(`/products/${p.product_id}`, { method: 'DELETE' });
      notify('success', `Deleted unused product ${p.name}`);
      await loadAll();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Delete blocked');
    }
  };

  const fieldCls =
    'w-full h-9 px-3 bg-[#0e1116] border border-[#262d38] rounded text-xs text-[#e6edf3] focus:outline-none focus:border-[#3b82f6]';
  const labelCls = 'block text-[11px] text-[#9aa5b4] mb-1';

  if (loading && products.length === 0) {
    return <div className="py-12 text-xs text-[#9aa5b4]">Loading normalized masters & rate matrices...</div>;
  }

  return (
    <div className="space-y-5">
      {/* Header + 7 wrapping tabs */}
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#262d38] pb-3">
        <div>
          <h1 className="text-lg font-semibold text-[#e6edf3]">Masters & Rate Configuration</h1>
          <p className="text-xs text-[#9aa5b4]">
            Normalized Product Groups, Size Groups, Workers & Cutters, Stage Rates, and Alteration/Defect Rules. Historical lot snapshots never drift.
          </p>
        </div>
        <div className="flex flex-wrap bg-[#151921] border border-[#262d38] rounded p-0.5 text-xs gap-0.5">
          {[
            ['products', `Products (${products.length})`],
            ['product-groups', `Product Groups (${productGroups.length})`],
            ['size-groups', `Size Groups (${sizeGroups.length})`],
            ['types-brands', 'Types & Brands'],
            ['workers', `Workers & Cutters (${workers.length})`],
            ['rates', 'Rate Matrix'],
            ['reasons', 'Reasons & Penalties'],
          ].map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setTab(id as MastersTab)}
              className={`px-3 py-1.5 rounded whitespace-nowrap transition-colors ${
                tab === id ? 'bg-[#262d38] text-white font-medium' : 'text-[#9aa5b4] hover:text-[#e6edf3]'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {/* TAB 1: PRODUCTS / ITEMS */}
      {tab === 'products' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-3 justify-between">
            <div className="flex flex-wrap items-center gap-2 flex-1">
              <div className="relative min-w-[210px] flex-1 max-w-xs">
                <Search className="w-3.5 h-3.5 text-[#6b7685] absolute left-3 top-2.5" />
                <input
                  value={prodQuery}
                  onChange={(e) => setProdQuery(e.target.value)}
                  placeholder="Search SKU, code, or name..."
                  className={`${fieldCls} pl-8`}
                />
              </div>
              <select
                value={prodStatus}
                onChange={(e) => setProdStatus(e.target.value as typeof prodStatus)}
                aria-label="Filter product status"
                className="h-9 px-3 bg-[#0e1116] border border-[#262d38] rounded text-xs text-[#e6edf3]"
              >
                <option value="ALL">All Statuses</option>
                <option value="ACTIVE">ACTIVE</option>
                <option value="DRAFT">DRAFT</option>
                <option value="INACTIVE">INACTIVE</option>
              </select>
              <select
                value={prodGroupFilter}
                onChange={(e) => setProdGroupFilter(e.target.value)}
                aria-label="Filter product group"
                className="h-9 px-3 bg-[#0e1116] border border-[#262d38] rounded text-xs text-[#e6edf3]"
              >
                <option value="">All Product Groups</option>
                {productGroups.map((g) => (
                  <option key={g.product_group_id} value={g.product_group_id}>
                    {g.name}
                  </option>
                ))}
              </select>
              <select
                value={prodSgFilter}
                onChange={(e) => setProdSgFilter(e.target.value)}
                aria-label="Filter size group"
                className="h-9 px-3 bg-[#0e1116] border border-[#262d38] rounded text-xs text-[#e6edf3]"
              >
                <option value="">All Size Groups</option>
                {sizeGroups.map((g) => (
                  <option key={g.size_group_id} value={g.size_group_id}>
                    {g.name}
                  </option>
                ))}
              </select>
            </div>
            {canManageProducts && (
              <button
                type="button"
                onClick={openNewProduct}
                className="h-9 px-3.5 text-xs font-medium text-white bg-[#2563eb] hover:bg-[#1d4ed8] rounded flex items-center gap-1.5 whitespace-nowrap"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>New Product</span>
              </button>
            )}
          </div>

          <div className="border border-[#262d38] rounded-md bg-[#151921] overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-[#12161d] text-[#9aa5b4] border-b border-[#262d38]">
                <tr>
                  <th className="text-left font-medium px-4 py-2.5">SKU / Code</th>
                  <th className="text-left font-medium px-4 py-2.5">Product Name</th>
                  <th className="text-left font-medium px-4 py-2.5">Group · Type · Brand</th>
                  <th className="text-left font-medium px-4 py-2.5">Size Group & Sizes</th>
                  <th className="text-center font-medium px-3 py-2.5">Printing</th>
                  <th className="text-right font-medium px-4 py-2.5">Std Cost / Pc</th>
                  <th className="text-left font-medium px-3 py-2.5">Status</th>
                  <th className="text-right font-medium px-3 py-2.5">Lots</th>
                  <th className="text-right font-medium px-4 py-2.5">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#262d38]">
                {filteredProducts.map((p) => {
                  const defaultCutter = p.default_cutter_id ? workerById.get(p.default_cutter_id) : null;
                  const defaultRule = p.default_defect_rule_id ? penaltyRuleById.get(p.default_defect_rule_id) : null;
                  return (
                  <tr key={p.product_id} className="perf-row hover:bg-[#1b2029]/60">
                    <td className="px-4 py-3 font-mono text-[#93c5fd] whitespace-nowrap">
                      <div>{p.sku}</div>
                      {p.product_code && p.product_code !== p.sku && (
                        <div className="text-[10px] text-[#6b7685]">{p.product_code}</div>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      <div className="font-medium text-[#e6edf3]">{p.name}</div>
                      {(defaultCutter || defaultRule) && (
                        <div className="text-[10px] text-[#9aa5b4] mt-0.5">
                          {[
                            defaultCutter ? `Cutter: ${defaultCutter.name}` : null,
                            defaultRule ? `Defect Rule: ${defaultRule.defect_category}` : null,
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </div>
                      )}
                      {p.missing_stages && p.missing_stages.length > 0 && (
                        <div className="text-[10px] text-amber-300 font-mono mt-0.5">
                          RATE NOT CONFIGURED ({p.missing_stages.join(', ')})
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-3 text-[#9aa5b4]">
                      <div>{p.product_group_name || p.category}</div>
                      <div className="text-[11px] text-[#6b7685]">
                        {[p.product_type_name, p.brand_name].filter(Boolean).join(' · ') || '—'}
                      </div>
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-1.5 text-[#e6edf3]">
                        <span>{p.size_mode === 'CUSTOM' ? 'Custom Ordered' : p.resolved_size_group_name || p.size_group_name}</span>
                        {p.size_mode === 'CUSTOM' && (
                          <span className="px-1.5 py-0.5 rounded bg-purple-500/15 border border-purple-500/30 text-purple-300 font-mono text-[10px]">
                            CUSTOM
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] font-mono text-[#9aa5b4]">{p.sizes.join(', ')}</div>
                    </td>
                    <td className="px-3 py-3 text-center font-mono text-[11px]">
                      {p.workflow?.PRINTING ?? Number(p.printing_applicable ?? 1) === 1 ? (
                        <span className="text-[#e6edf3]">YES</span>
                      ) : (
                        <span className="px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 text-[10px]">NO PRINT</span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-right font-mono tabular-nums">
                      <div className="text-[#e6edf3]">{formatCurrency(p.standard_cost_per_piece ?? 0)}</div>
                      <div className="text-[10px] text-[#9aa5b4]">{formatCurrency(p.standard_cost_per_dozen ?? 0)}/dz</div>
                    </td>
                    <td className="px-3 py-3">
                      <span
                        className={`font-mono text-[11px] font-medium ${
                          p.status === 'ACTIVE'
                            ? 'text-emerald-300'
                            : p.status === 'DRAFT'
                            ? 'text-amber-300'
                            : 'text-[#6b7685]'
                        }`}
                      >
                        {p.status}
                      </span>
                    </td>
                    <td className="px-3 py-3 text-right font-mono tabular-nums text-[#9aa5b4]">{p.lot_count ?? 0}</td>
                    <td className="px-4 py-3 text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => setHistoryTarget(p)}
                          aria-label={`View history for ${p.name}`}
                          className="p-1.5 text-[#9aa5b4] hover:text-[#e6edf3] bg-[#1b2029] border border-[#262d38] rounded"
                          title="Usage & Rate Version History"
                        >
                          <History className="w-3.5 h-3.5" />
                        </button>
                        {canManageProducts && (
                          <>
                            <button
                              type="button"
                              onClick={() => openCloneProduct(p)}
                              aria-label={`Clone ${p.name}`}
                              className="p-1.5 text-[#93c5fd] hover:text-white bg-[#1b2029] border border-[#262d38] rounded"
                              title="1-Click Clone Product as Variant"
                            >
                              <Copy className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => openEditProduct(p)}
                              aria-label={`Edit ${p.name}`}
                              className="p-1.5 text-[#9aa5b4] hover:text-[#e6edf3] bg-[#1b2029] border border-[#262d38] rounded"
                              title="Edit Product"
                            >
                              <Edit3 className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => void toggleProductActive(p)}
                              aria-label={`Toggle active ${p.name}`}
                              className="p-1.5 text-[#9aa5b4] hover:text-[#e6edf3] bg-[#1b2029] border border-[#262d38] rounded"
                              title={p.active ? 'Deactivate' : 'Activate'}
                            >
                              <Power className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => void deleteProduct(p)}
                              aria-label={`Delete ${p.name}`}
                              className="p-1.5 text-red-300/80 hover:text-red-300 bg-[#1b2029] border border-[#262d38] rounded"
                              title="Attempt Guarded Delete"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                  );
                })}
                {filteredProducts.length === 0 && (
                  <tr>
                    <td colSpan={9} className="px-4 py-10 text-center text-[#9aa5b4]">
                      No products match the active filter.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* TAB 2: PRODUCT GROUPS */}
      {tab === 'product-groups' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-[#9aa5b4]">
              Configure group-level default Size Group, Workflow, Hold Policy, and 4-Stage Labour Rates. Products inherit or apply +/– deltas for future lots without touching closed/existing lot snapshots.
            </p>
            {canManageProducts && (
              <button
                type="button"
                onClick={openNewProductGroup}
                className="h-9 px-3.5 text-xs font-medium text-white bg-[#2563eb] hover:bg-[#1d4ed8] rounded flex items-center gap-1.5"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>New Product Group</span>
              </button>
            )}
          </div>
          <div className="border border-[#262d38] rounded-md bg-[#151921] overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-[#12161d] text-[#9aa5b4] border-b border-[#262d38]">
                <tr>
                  <th className="text-left font-medium px-4 py-2.5">Code & Group Name</th>
                  <th className="text-left font-medium px-4 py-2.5">Default Size Group & Workflow</th>
                  <th className="text-left font-medium px-4 py-2.5">Default Stage Labour Rates</th>
                  <th className="text-right font-medium px-4 py-2.5">Products</th>
                  <th className="text-left font-medium px-4 py-2.5">Status</th>
                  <th className="text-right font-medium px-4 py-2.5">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#262d38]">
                {productGroups.map((g) => (
                  <tr key={g.product_group_id} className="perf-row hover:bg-[#1b2029]/50">
                    <td className="px-4 py-3">
                      <div className="font-mono text-[#93c5fd] text-[11px]">{g.code || '—'}</div>
                      <div className="font-medium text-[#e6edf3]">{g.name}</div>
                      {g.description && <div className="text-[11px] text-[#9aa5b4]">{g.description}</div>}
                    </td>
                    <td className="px-4 py-3 text-[11px] text-[#9aa5b4] space-y-0.5">
                      <div>
                        Size Group: <span className="text-[#e6edf3]">{g.default_size_group_name || 'Not set'}</span>
                      </div>
                      <div className="font-mono">
                        Workflow: {g.default_workflow?.PRINTING === false ? 'Cutting → Stitching → Packing' : '4-Stage (incl. Printing)'}
                      </div>
                    </td>
                    <td className="px-4 py-3">
                      {g.rates && g.rates.length > 0 ? (
                        <div className="flex flex-wrap gap-1.5">
                          {g.rates.map((r) => (
                            <span
                              key={r.stage}
                              className="px-2 py-0.5 bg-[#0e1116] border border-[#262d38] rounded font-mono text-[10px] text-[#c9d1d9]"
                            >
                              {stageLabel(r.stage)}: {formatRatePair(r.rate, r.rate_basis)}
                            </span>
                          ))}
                        </div>
                      ) : (
                        <span className="text-[11px] text-[#6b7685]">No default rates set</span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-right font-mono tabular-nums">{g.product_count ?? 0}</td>
                    <td className="px-4 py-3 font-mono text-[11px]">
                      <span className={g.active ? 'text-emerald-300' : 'text-[#6b7685]'}>{g.active ? 'ACTIVE' : 'INACTIVE'}</span>
                    </td>
                    <td className="px-4 py-3 text-right whitespace-nowrap space-x-1.5">
                      {canManageProducts && (
                        <>
                          <button
                            type="button"
                            onClick={() => openEditProductGroup(g)}
                            className="px-2.5 py-1 bg-[#1b2029] border border-[#262d38] hover:bg-[#222834] rounded text-[#e6edf3]"
                          >
                            Defaults & Rates
                          </button>
                          <button
                            type="button"
                            onClick={async () => {
                              try {
                                await apiRequest(`/product-groups/${g.product_group_id}/toggle-active`, { method: 'POST' });
                                notify('success', `${g.name} ${g.active ? 'deactivated' : 'activated'}.`);
                                await loadAll();
                              } catch (err) {
                                notify('error', err instanceof Error ? err.message : 'Status update failed');
                              }
                            }}
                            className="px-2.5 py-1 bg-[#1b2029] border border-[#262d38] rounded"
                          >
                            {g.active ? 'Deactivate' : 'Activate'}
                          </button>
                          <button
                            type="button"
                            onClick={async () => {
                              try {
                                await apiRequest(`/product-groups/${g.product_group_id}`, { method: 'DELETE' });
                                notify('success', `Deleted group ${g.name}`);
                                await loadAll();
                              } catch (err) {
                                notify('error', err instanceof Error ? err.message : 'Delete blocked');
                              }
                            }}
                            className="px-2.5 py-1 bg-[#1b2029] border border-[#262d38] text-red-300 rounded"
                          >
                            Delete
                          </button>
                        </>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* TAB 3: SIZE GROUPS & SIZES */}
      {tab === 'size-groups' && (
        <div className="space-y-4">
          <div className="flex items-center justify-between">
            <p className="text-xs text-[#9aa5b4]">
              Every product requires an authoritative Size Group (default groups seeded: 6 Piece, 3 Piece Suit, T-Shirt).
            </p>
            {canManageProducts && (
              <button
                type="button"
                onClick={() => setSgForm({ open: true, editingId: null, name: '', description: '', sizesText: 'S, M, L, XL', display_order: 20 })}
                className="h-9 px-3.5 text-xs font-medium text-white bg-[#2563eb] hover:bg-[#1d4ed8] rounded flex items-center gap-1.5"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>New Size Group</span>
              </button>
            )}
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {sizeGroups.map((sg) => (
              <div key={sg.size_group_id} className="p-4 bg-[#151921] border border-[#262d38] rounded-md space-y-3">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <h3 className="text-sm font-medium text-[#e6edf3]">{sg.name}</h3>
                    <p className="text-[11px] text-[#9aa5b4]">{sg.description || 'Ordered size scale'}</p>
                  </div>
                  <span className={`font-mono text-[11px] ${sg.active ? 'text-emerald-300' : 'text-[#6b7685]'}`}>
                    {sg.active ? 'ACTIVE' : 'INACTIVE'}
                  </span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {sg.sizes.map((s) => (
                    <span key={s.size_id} className="px-2 py-0.5 bg-[#0e1116] border border-[#262d38] rounded font-mono text-[11px] text-[#e6edf3]">
                      {s.name}
                    </span>
                  ))}
                </div>
                <div className="pt-2 border-t border-[#262d38] flex items-center justify-between text-[11px] text-[#9aa5b4]">
                  <span className="font-mono">{sg.product_count ?? 0} product(s)</span>
                  {canManageProducts && (
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() =>
                          setSgForm({
                            open: true,
                            editingId: sg.size_group_id,
                            name: sg.name,
                            description: sg.description,
                            sizesText: sg.sizes.map((s) => s.name).join(', '),
                            display_order: sg.display_order,
                          })
                        }
                        className="px-2 py-1 bg-[#1b2029] border border-[#262d38] rounded text-[#e6edf3]"
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        onClick={async () => {
                          try {
                            await apiRequest(`/size-groups/${sg.size_group_id}/toggle-active`, { method: 'POST' });
                            notify('success', `${sg.name} ${sg.active ? 'disabled' : 'enabled'}.`);
                            await loadAll();
                          } catch (err) {
                            notify('error', err instanceof Error ? err.message : 'Status update failed');
                          }
                        }}
                        className="px-2 py-1 bg-[#1b2029] border border-[#262d38] rounded"
                      >
                        {sg.active ? 'Disable' : 'Enable'}
                      </button>
                      <button
                        type="button"
                        onClick={async () => {
                          try {
                            await apiRequest(`/size-groups/${sg.size_group_id}`, { method: 'DELETE' });
                            notify('success', `Deleted Size Group ${sg.name}`);
                            await loadAll();
                          } catch (err) {
                            notify('error', err instanceof Error ? err.message : 'Delete blocked');
                          }
                        }}
                        className="px-2 py-1 bg-[#1b2029] border border-[#262d38] rounded text-red-300"
                      >
                        Delete
                      </button>
                    </div>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* TAB 4: TYPES & BRANDS */}
      {tab === 'types-brands' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div className="border border-[#262d38] rounded-md bg-[#151921] overflow-hidden">
            <div className="px-4 py-3 border-b border-[#262d38] flex items-center justify-between">
              <h2 className="text-sm font-medium text-[#e6edf3]">Product Types ({productTypes.length})</h2>
              {canManageProducts && (
                <button
                  type="button"
                  onClick={() => setTbForm({ open: true, kind: 'type', editingId: null, name: '' })}
                  className="px-2.5 py-1 text-xs font-medium text-white bg-[#2563eb] rounded"
                >
                  + Add Type
                </button>
              )}
            </div>
            <table className="w-full text-xs">
              <tbody className="divide-y divide-[#262d38]">
                {productTypes.map((t) => (
                  <tr key={t.product_type_id}>
                    <td className="px-4 py-2.5 font-medium text-[#e6edf3]">{t.name}</td>
                    <td className="px-4 py-2.5 font-mono text-[#9aa5b4]">{t.product_count ?? 0} items</td>
                    <td className="px-4 py-2.5 font-mono text-[11px]">{t.active ? <span className="text-emerald-300">ACTIVE</span> : 'INACTIVE'}</td>
                    <td className="px-4 py-2.5 text-right space-x-1.5">
                      {canManageProducts && (
                        <>
                          <button
                            type="button"
                            onClick={() => setTbForm({ open: true, kind: 'type', editingId: t.product_type_id, name: t.name })}
                            className="px-2 py-1 bg-[#1b2029] border border-[#262d38] rounded"
                          >
                            Edit
                          </button>
                          <button
                            type="button"
                            onClick={async () => {
                              try {
                                await apiRequest(`/product-types/${t.product_type_id}/toggle-active`, { method: 'POST' });
                                notify('success', `${t.name} ${t.active ? 'deactivated' : 'activated'}.`);
                                await loadAll();
                              } catch (err) {
                                notify('error', err instanceof Error ? err.message : 'Status update failed');
                              }
                            }}
                            className="px-2 py-1 bg-[#1b2029] border border-[#262d38] rounded"
                          >
                            Toggle
                          </button>
                        </>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="border border-[#262d38] rounded-md bg-[#151921] overflow-hidden">
            <div className="px-4 py-3 border-b border-[#262d38] flex items-center justify-between">
              <h2 className="text-sm font-medium text-[#e6edf3]">Brands ({brands.length})</h2>
              {canManageProducts && (
                <button
                  type="button"
                  onClick={() => setTbForm({ open: true, kind: 'brand', editingId: null, name: '' })}
                  className="px-2.5 py-1 text-xs font-medium text-white bg-[#2563eb] rounded"
                >
                  + Add Brand
                </button>
              )}
            </div>
            <table className="w-full text-xs">
              <tbody className="divide-y divide-[#262d38]">
                {brands.map((b) => (
                  <tr key={b.brand_id}>
                    <td className="px-4 py-2.5 font-medium text-[#e6edf3]">{b.name}</td>
                    <td className="px-4 py-2.5 font-mono text-[#9aa5b4]">{b.product_count ?? 0} items</td>
                    <td className="px-4 py-2.5 font-mono text-[11px]">{b.active ? <span className="text-emerald-300">ACTIVE</span> : 'INACTIVE'}</td>
                    <td className="px-4 py-2.5 text-right space-x-1.5">
                      {canManageProducts && (
                        <>
                          <button
                            type="button"
                            onClick={() => setTbForm({ open: true, kind: 'brand', editingId: b.brand_id, name: b.name })}
                            className="px-2 py-1 bg-[#1b2029] border border-[#262d38] rounded"
                          >
                            Edit
                          </button>
                          <button
                            type="button"
                            onClick={async () => {
                              try {
                                await apiRequest(`/brands/${b.brand_id}/toggle-active`, { method: 'POST' });
                                notify('success', `${b.name} ${b.active ? 'deactivated' : 'activated'}.`);
                                await loadAll();
                              } catch (err) {
                                notify('error', err instanceof Error ? err.message : 'Status update failed');
                              }
                            }}
                            className="px-2 py-1 bg-[#1b2029] border border-[#262d38] rounded"
                          >
                            Toggle
                          </button>
                        </>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* TAB 5: WORKERS & CUTTERS */}
      {tab === 'workers' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative w-64">
                <Search className="w-3.5 h-3.5 text-[#6b7685] absolute left-3 top-2.5" />
                <input
                  value={workerQuery}
                  onChange={(e) => setWorkerQuery(e.target.value)}
                  placeholder="Search worker name or code..."
                  className={`${fieldCls} pl-8`}
                />
              </div>
              <select
                value={workerCatFilter}
                onChange={(e) => setWorkerCatFilter(e.target.value as typeof workerCatFilter)}
                className="h-9 px-3 bg-[#0e1116] border border-[#262d38] rounded text-xs text-[#e6edf3]"
              >
                <option value="ALL">All Categories</option>
                <option value="CUTTER">Cutter</option>
                <option value="PRINTING_WORKER">Printing Worker</option>
                <option value="STITCHER">Stitcher</option>
                <option value="PACKER">Packer</option>
              </select>
            </div>
            {canManageWorkers && (
              <button
                type="button"
                onClick={() =>
                  setWorkerModal({
                    open: true,
                    editingId: null,
                    code: suggestWorkerCode('STITCHER', workers.map((w) => w.code)),
                    name: '',
                    primary_category: 'STITCHER',
                    eligible_stages: ['STITCHING'],
                    phone: '',
                    preferred_payment_mode: '',
                    cutter_lot_range_start: '',
                    cutter_lot_range_end: '',
                  })
                }
                className="h-9 px-3.5 text-xs font-medium text-white bg-[#2563eb] hover:bg-[#1d4ed8] rounded flex items-center gap-1.5"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add Worker / Cutter</span>
              </button>
            )}
          </div>

          <div className="border border-[#262d38] rounded-md bg-[#151921] overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-[#12161d] text-[#9aa5b4] border-b border-[#262d38]">
                <tr>
                  <th className="text-left font-medium px-4 py-2.5">Code</th>
                  <th className="text-left font-medium px-4 py-2.5">Name</th>
                  <th className="text-left font-medium px-4 py-2.5">Primary Category</th>
                  <th className="text-left font-medium px-4 py-2.5">Eligible Stages</th>
                  <th className="text-left font-medium px-4 py-2.5">Cutter Lot Range</th>
                  <th className="text-left font-medium px-4 py-2.5">Status</th>
                  <th className="text-right font-medium px-4 py-2.5">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#262d38]">
                {filteredWorkers.map((w) => (
                  <tr key={w.worker_id} className="perf-row hover:bg-[#1b2029]/60">
                    <td className="px-4 py-3 font-mono text-[#93c5fd]">{w.code}</td>
                    <td className="px-4 py-3">
                      <div className="font-medium text-[#e6edf3]">{w.name}</div>
                      {w.phone && <div className="text-[11px] font-mono text-[#9aa5b4]">{w.phone}</div>}
                    </td>
                    <td className="px-4 py-3 text-[#c9d1d9]">
                      <div>{categoryLabel(w.primary_category)}</div>
                      {w.preferred_payment_mode && (
                        <div className="text-[10px] font-mono text-[#9aa5b4]">Pay: {w.preferred_payment_mode}</div>
                      )}
                    </td>
                    <td className="px-4 py-3 font-mono text-[11px] text-[#9aa5b4]">{w.eligible_stages.map(stageLabel).join(', ')}</td>
                    <td className="px-4 py-3 font-mono">
                      {w.primary_category === 'CUTTER' && w.cutter_lot_range_start !== null && w.cutter_lot_range_end !== null
                        ? `${w.cutter_lot_range_start} – ${w.cutter_lot_range_end}`
                        : '—'}
                    </td>
                    <td className="px-4 py-3 font-mono text-[11px]">
                      <span className={w.active ? 'text-emerald-300' : 'text-[#6b7685]'}>{w.active ? 'ACTIVE' : 'INACTIVE'}</span>
                    </td>
                    <td className="px-4 py-3 text-right whitespace-nowrap space-x-1.5">
                      {canManageWorkers && (
                        <>
                          <button
                            type="button"
                            onClick={() =>
                              setWorkerModal({
                                open: true,
                                editingId: w.worker_id,
                                code: w.code,
                                name: w.name,
                                primary_category: w.primary_category,
                                eligible_stages: w.eligible_stages,
                                phone: w.phone,
                                preferred_payment_mode: w.preferred_payment_mode ?? '',
                                cutter_lot_range_start: w.cutter_lot_range_start !== null ? String(w.cutter_lot_range_start) : '',
                                cutter_lot_range_end: w.cutter_lot_range_end !== null ? String(w.cutter_lot_range_end) : '',
                              })
                            }
                            className="px-2.5 py-1 bg-[#1b2029] border border-[#262d38] rounded"
                          >
                            Edit
                          </button>
                          <button
                            type="button"
                            onClick={async () => {
                              try {
                                await apiRequest(`/workers/${w.worker_id}/toggle-active`, { method: 'POST' });
                                notify('success', `${w.name} ${w.active ? 'deactivated' : 'activated'}.`);
                                await loadAll();
                              } catch (err) {
                                notify('error', err instanceof Error ? err.message : 'Status update failed');
                              }
                            }}
                            className="px-2.5 py-1 bg-[#1b2029] border border-[#262d38] rounded"
                          >
                            {w.active ? 'Deactivate' : 'Activate'}
                          </button>
                          <button
                            type="button"
                            onClick={async () => {
                              try {
                                await apiRequest(`/workers/${w.worker_id}`, { method: 'DELETE' });
                                notify('success', `Deleted worker ${w.name}`);
                                await loadAll();
                              } catch (err) {
                                notify('error', err instanceof Error ? err.message : 'Delete blocked');
                              }
                            }}
                            className="px-2.5 py-1 bg-[#1b2029] border border-[#262d38] rounded text-red-300"
                          >
                            Delete
                          </button>
                        </>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* TAB 6: RATE MATRIX */}
      {tab === 'rates' && (
        <div className="space-y-4">
          <p className="text-xs text-[#9aa5b4]">
            Forward-only Product Rate Matrix. Existing Lots preserve their frozen rate snapshot at creation time.
          </p>
          <div className="border border-[#262d38] rounded-md bg-[#151921] overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-[#12161d] text-[#9aa5b4] border-b border-[#262d38]">
                <tr>
                  <th className="text-left font-medium px-4 py-2.5">Product</th>
                  <th className="text-left font-medium px-4 py-2.5">Stage</th>
                  <th className="text-left font-medium px-4 py-2.5">Pricing Mode & Rule</th>
                  <th className="text-left font-medium px-4 py-2.5">Scope (Worker / Size)</th>
                  <th className="text-right font-medium px-4 py-2.5">Effective Rate</th>
                  <th className="text-right font-medium px-4 py-2.5">Alteration Rate</th>
                  <th className="text-right font-medium px-4 py-2.5">Ver</th>
                  <th className="text-right font-medium px-4 py-2.5">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#262d38]">
                {products.flatMap((p) =>
                  p.rates.map((r) => (
                    <tr key={r.rate_id} className="perf-row hover:bg-[#1b2029]/60">
                      <td className="px-4 py-2.5">
                        <span className="font-mono text-[#93c5fd]">{p.sku}</span> · {p.name}
                      </td>
                      <td className="px-4 py-2.5">{stageLabel(r.stage)}</td>
                      <td className="px-4 py-2.5">
                        <span className="px-1.5 py-0.5 rounded bg-[#0e1116] border border-[#262d38] font-mono text-[10px] text-[#93c5fd]">
                          {r.pricing_mode || 'FIXED_OVERRIDE'}
                        </span>
                        {r.explain && <div className="text-[10px] text-[#9aa5b4] mt-0.5">{r.explain}</div>}
                      </td>
                      <td className="px-4 py-2.5 text-[#9aa5b4]">
                        {[r.worker_name ? `Worker: ${r.worker_name}` : 'All Workers', r.size_code ? `Size: ${r.size_code}` : 'All Sizes'].join(' · ')}
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                        {formatRatePair(r.effective_rate ?? r.rate, r.effective_basis ?? r.rate_basis)}
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono tabular-nums text-[#9aa5b4]">
                        {r.alteration_rate > 0 ? formatCurrency(r.alteration_rate) : '—'}
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono text-[#6b7685]">v{r.version ?? 1}</td>
                      <td className="px-4 py-2.5 text-right">
                        {canManageProducts && !r.worker_id && !r.size_code && (
                          <button
                            type="button"
                            onClick={() =>
                              setQuickRateModal({
                                open: true,
                                product_id: p.product_id,
                                product_name: p.name,
                                stage: r.stage,
                                rate_basis: r.effective_basis ?? r.rate_basis,
                                rate: r.effective_rate ?? r.rate,
                                alteration_rate: r.alteration_rate,
                              })
                            }
                            className="px-2.5 py-1 bg-[#1b2029] border border-[#262d38] rounded"
                          >
                            Fixed Override
                          </button>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* TAB 7: REASONS & DEFECT PENALTY RULES */}
      {tab === 'reasons' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div className="border border-[#262d38] rounded-md bg-[#151921] overflow-hidden">
            <div className="px-4 py-3 border-b border-[#262d38] flex items-center justify-between">
              <div>
                <h2 className="text-sm font-medium text-[#e6edf3]">Reason Masters ({reasons.length})</h2>
                <p className="text-[11px] text-[#9aa5b4]">Alteration, Defect, Hold Release & Adjustment reasons.</p>
              </div>
              {canManageProducts && (
                <button
                  type="button"
                  onClick={() =>
                    setReasonForm({
                      open: true,
                      editingId: null,
                      reason_type: 'ALTERATION',
                      code: '',
                      name: '',
                      penalty_mode: 'NONE',
                      penalty_amount: 0,
                      default_penalty_rule_id: '',
                    })
                  }
                  className="px-2.5 py-1 text-xs font-medium text-white bg-[#2563eb] rounded"
                >
                  + Add Reason
                </button>
              )}
            </div>
            <table className="w-full text-xs">
              <tbody className="divide-y divide-[#262d38]">
                {reasons.map((r) => {
                  const linkedRule = r.default_penalty_rule_id ? penaltyRuleById.get(r.default_penalty_rule_id) : null;
                  return (
                  <tr key={r.reason_id} className="perf-row">
                    <td className="px-4 py-2.5 font-mono text-[#93c5fd]">{r.code}</td>
                    <td className="px-4 py-2.5">
                      <div className="text-[#e6edf3] font-medium">{r.name}</div>
                      <div className="text-[10px] font-mono text-[#9aa5b4]">
                        {r.reason_type} · Penalty: {r.penalty_mode} {r.penalty_amount > 0 ? formatCurrency(r.penalty_amount) : ''}
                        {linkedRule ? ` · Rule: ${linkedRule.defect_category}` : ''}
                      </div>
                    </td>
                    <td className="px-4 py-2.5 font-mono text-[11px]">
                      <span className={r.active ? 'text-emerald-300' : 'text-[#6b7685]'}>{r.active ? 'ACTIVE' : 'OFF'}</span>
                    </td>
                    <td className="px-4 py-2.5 text-right space-x-1">
                      {canManageProducts && (
                        <>
                          <button
                            type="button"
                            onClick={() =>
                              setReasonForm({
                                open: true,
                                editingId: r.reason_id,
                                reason_type: r.reason_type,
                                code: r.code,
                                name: r.name,
                                penalty_mode: r.penalty_mode,
                                penalty_amount: r.penalty_amount,
                                default_penalty_rule_id: r.default_penalty_rule_id ?? '',
                              })
                            }
                            className="px-2 py-1 bg-[#1b2029] border border-[#262d38] rounded"
                          >
                            Edit
                          </button>
                          <button
                            type="button"
                            onClick={async () => {
                              try {
                                await apiRequest(`/reasons/${r.reason_id}/toggle-active`, { method: 'POST' });
                                notify('success', `${r.name} ${r.active ? 'disabled' : 'enabled'}.`);
                                await loadAll();
                              } catch (err) {
                                notify('error', err instanceof Error ? err.message : 'Status update failed');
                              }
                            }}
                            className="px-2 py-1 bg-[#1b2029] border border-[#262d38] rounded"
                          >
                            Toggle
                          </button>
                        </>
                      )}
                    </td>
                  </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className="border border-[#262d38] rounded-md bg-[#151921] overflow-hidden">
            <div className="px-4 py-3 border-b border-[#262d38] flex items-center justify-between">
              <div>
                <h2 className="text-sm font-medium text-[#e6edf3]">Defect Penalty Rules ({penaltyRules.length})</h2>
                <p className="text-[11px] text-[#9aa5b4]">Used in Packing 3-Way Inspection when pieces are scrapped/defective.</p>
              </div>
              {canManageProducts && (
                <button
                  type="button"
                  onClick={() =>
                    setPenaltyForm({
                      open: true,
                      editingId: null,
                      product_id: '',
                      stage: 'PACKING',
                      defect_category: '',
                      penalty_basis: 'PER_PIECE',
                      penalty_amount: 0,
                    })
                  }
                  className="px-2.5 py-1 text-xs font-medium text-white bg-[#2563eb] rounded"
                >
                  + Add Rule
                </button>
              )}
            </div>
            <table className="w-full text-xs">
              <tbody className="divide-y divide-[#262d38]">
                {penaltyRules.map((pr) => (
                  <tr key={pr.penalty_rule_id}>
                    <td className="px-4 py-2.5">
                      <div className="font-medium text-[#e6edf3]">{pr.defect_category}</div>
                      <div className="text-[10px] font-mono text-[#9aa5b4]">
                        {pr.product_name || 'All Products'} · {pr.stage ? stageLabel(pr.stage) : 'All Stages'}
                      </div>
                    </td>
                    <td className="px-4 py-2.5 font-mono tabular-nums">
                      {formatCurrency(pr.penalty_amount)} ({pr.penalty_basis === 'FIXED' ? 'Fixed' : '/ pc'})
                    </td>
                    <td className="px-4 py-2.5 font-mono text-[11px]">
                      <span className={pr.active ? 'text-emerald-300' : 'text-[#6b7685]'}>{pr.active ? 'ACTIVE' : 'OFF'}</span>
                    </td>
                    <td className="px-4 py-2.5 text-right space-x-1">
                      {canManageProducts && (
                        <>
                          <button
                            type="button"
                            onClick={() =>
                              setPenaltyForm({
                                open: true,
                                editingId: pr.penalty_rule_id,
                                product_id: pr.product_id ?? '',
                                stage: pr.stage ?? '',
                                defect_category: pr.defect_category,
                                penalty_basis: pr.penalty_basis,
                                penalty_amount: pr.penalty_amount,
                              })
                            }
                            className="px-2 py-1 bg-[#1b2029] border border-[#262d38] rounded"
                          >
                            Edit
                          </button>
                          <button
                            type="button"
                            onClick={async () => {
                              try {
                                await apiRequest(`/defect-penalty-rules/${pr.penalty_rule_id}/toggle-active`, { method: 'POST' });
                                notify('success', `${pr.defect_category} ${pr.active ? 'disabled' : 'enabled'}.`);
                                await loadAll();
                              } catch (err) {
                                notify('error', err instanceof Error ? err.message : 'Status update failed');
                              }
                            }}
                            className="px-2 py-1 bg-[#1b2029] border border-[#262d38] rounded"
                          >
                            Toggle
                          </button>
                          <button
                            type="button"
                            onClick={async () => {
                              try {
                                await apiRequest(`/defect-penalty-rules/${pr.penalty_rule_id}`, { method: 'DELETE' });
                                notify('info', 'Defect penalty rule deleted.');
                                await loadAll();
                              } catch (err) {
                                notify('error', err instanceof Error ? err.message : 'Delete failed');
                              }
                            }}
                            className="px-2 py-1 bg-[#1b2029] border border-[#262d38] text-red-300 rounded"
                          >
                            Delete
                          </button>
                        </>
                      )}
                    </td>
                  </tr>
                ))}
                {penaltyRules.length === 0 && (
                  <tr>
                    <td colSpan={4} className="px-4 py-8 text-center text-[#9aa5b4]">
                      No defect penalty rules configured yet.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* 6-TAB PRODUCT CREATE / EDIT MODAL */}
      <Modal
        open={productModalOpen}
        onClose={() => setProductModalOpen(false)}
        title={prodForm.editingId ? `Edit Product — ${prodForm.name}` : 'New Product Master'}
        subtitle="Select a Product Group to autofill Size Group, Workflow, Hold Policy & Inherited Labour Rates — or apply +/– deltas & custom sizes."
        maxWidth="max-w-5xl"
      >
        <div className="space-y-4">
          {prodForm.editingId && prodForm.lotCount > 0 && (
            <div className="p-3 rounded border border-amber-500/30 bg-amber-500/10 text-xs text-amber-200 flex items-start gap-2.5">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <div>
                <strong>Snapshot Protection Active:</strong> {prodForm.lotCount} existing Lot(s) already reference this product. Changes apply forward-only; existing Lot rate snapshots and worker ledger entries remain permanently frozen.
              </div>
            </div>
          )}

          {prodForm.autofillBanner && (
            <div className="p-2.5 rounded border border-[#3b82f6]/40 bg-[#2563eb]/10 text-xs text-[#93c5fd] flex items-center justify-between gap-2">
              <span>{prodForm.autofillBanner}</span>
              <button
                type="button"
                onClick={() => setProdForm((p) => ({ ...p, autofillBanner: null }))}
                className="text-[11px] hover:underline"
              >
                Dismiss
              </button>
            </div>
          )}

          {/* 6 Product Modal Tabs */}
          <div className="flex flex-wrap gap-1 border-b border-[#262d38] pb-2 text-xs">
            {[
              ['basic', '1. Basic Info'],
              ['sizes', '2. Size Config'],
              ['workflow', '3. Stage Workflow'],
              ['rates', '4. Rate Matrix'],
              ['hold', '5. Alteration Hold'],
              ['summary', '6. Cost Summary'],
            ].map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setProductFormTab(id as ProductFormTab)}
                className={`px-3 py-1.5 rounded whitespace-nowrap ${
                  productFormTab === id ? 'bg-[#262d38] text-white font-medium' : 'text-[#9aa5b4] hover:text-[#e6edf3]'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {productFormTab === 'basic' && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className={labelCls}>Product Name *</label>
                <input
                  className={fieldCls}
                  value={prodForm.name}
                  onChange={(e) => setProdForm({ ...prodForm, name: e.target.value })}
                  placeholder="e.g. Kids Cotton Jogger"
                />
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="text-[11px] text-[#9aa5b4]">SKU *</label>
                    {!prodForm.editingId && prodForm.name.trim() && (
                      <button
                        type="button"
                        onClick={() => {
                          const nextSku = suggestSkuFromName(prodForm.name, products.map((p) => p.sku));
                          setProdForm((prev) => ({
                            ...prev,
                            sku: nextSku,
                            product_code: prev.product_code && prev.product_code !== prev.sku ? prev.product_code : nextSku,
                          }));
                        }}
                        className="text-[10px] font-mono text-[#93c5fd] hover:underline"
                      >
                        Suggest
                      </button>
                    )}
                  </div>
                  <input
                    className={`${fieldCls} font-mono`}
                    value={prodForm.sku}
                    onChange={(e) => setProdForm({ ...prodForm, sku: e.target.value.toUpperCase(), product_code: e.target.value.toUpperCase() })}
                    placeholder="KJ-102"
                  />
                </div>
                <div>
                  <label className={labelCls}>Product Code</label>
                  <input
                    className={`${fieldCls} font-mono`}
                    value={prodForm.product_code}
                    onChange={(e) => setProdForm({ ...prodForm, product_code: e.target.value.toUpperCase() })}
                    placeholder="KJ-102"
                  />
                </div>
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-[11px] text-[#9aa5b4]">Product Group (Autofills Defaults & Rates)</label>
                  {prodForm.editingId && prodForm.product_group_id && (
                    <button
                      type="button"
                      onClick={() => setProdForm((p) => applyGroupDefaultsToForm(p, p.product_group_id, true))}
                      className="text-[10px] text-[#93c5fd] hover:underline"
                    >
                      Reset to Group Defaults
                    </button>
                  )}
                </div>
                <HybridSelect
                  value={prodForm.product_group_id}
                  onChange={(val) => setProdForm((p) => applyGroupDefaultsToForm(p, val, false))}
                  recentKey="product_groups"
                  placeholder="Select Product Group..."
                  options={productGroups
                    .filter((g) => g.active === 1)
                    .map((g) => ({ value: g.product_group_id, label: g.name, code: g.code ?? undefined }))}
                  onCreateNew={() => setInlineModal('group')}
                  createLabel="+ Create Product Group"
                />
              </div>

              <div>
                <label className={labelCls}>Product Type</label>
                <HybridSelect
                  value={prodForm.product_type_id}
                  onChange={(val) => setProdForm({ ...prodForm, product_type_id: val })}
                  recentKey="product_types"
                  placeholder="Select Product Type..."
                  options={productTypes.filter((t) => t.active === 1).map((t) => ({ value: t.product_type_id, label: t.name }))}
                  onCreateNew={() => setInlineModal('type')}
                  createLabel="+ Create Product Type"
                />
              </div>

              <div>
                <label className={labelCls}>Brand</label>
                <HybridSelect
                  value={prodForm.brand_id}
                  onChange={(val) => setProdForm({ ...prodForm, brand_id: val })}
                  recentKey="brands"
                  placeholder="Select Brand..."
                  options={brands.filter((b) => b.active === 1).map((b) => ({ value: b.brand_id, label: b.name }))}
                  onCreateNew={() => setInlineModal('brand')}
                  createLabel="+ Create Brand"
                />
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className={labelCls}>Unit</label>
                  <select className={fieldCls} value={prodForm.unit} onChange={(e) => setProdForm({ ...prodForm, unit: e.target.value })}>
                    <option value="PCS">PCS</option>
                    <option value="SET">SET</option>
                    <option value="DZN">DZN</option>
                  </select>
                </div>
                <div>
                  <label className={labelCls}>Selling Price (₹)</label>
                  <CalcNumberInput
                    value={prodForm.selling_price}
                    onChange={(val) => setProdForm({ ...prodForm, selling_price: val })}
                    min={0}
                  />
                </div>
              </div>

              <div>
                <label className={labelCls}>Default Cutter (for autofill)</label>
                <HybridSelect
                  value={prodForm.default_cutter_id}
                  onChange={(val) => setProdForm({ ...prodForm, default_cutter_id: val })}
                  placeholder="Optional default cutter..."
                  options={workers
                    .filter((w) => w.active === 1 && w.primary_category === 'CUTTER')
                    .map((w) => ({
                      value: w.worker_id,
                      label: w.name,
                      code: w.code,
                      meta:
                        w.cutter_lot_range_start !== null && w.cutter_lot_range_end !== null
                          ? `Lot # ${w.cutter_lot_range_start}–${w.cutter_lot_range_end}`
                          : undefined,
                    }))}
                />
              </div>

              <div>
                <label className={labelCls}>Default Defect Penalty Rule</label>
                <select
                  className={fieldCls}
                  value={prodForm.default_defect_rule_id}
                  onChange={(e) => setProdForm({ ...prodForm, default_defect_rule_id: e.target.value })}
                >
                  <option value="">None (use reason rule)</option>
                  {penaltyRules
                    .filter((pr) => pr.active === 1)
                    .map((pr) => (
                      <option key={pr.penalty_rule_id} value={pr.penalty_rule_id}>
                        {pr.defect_category} — {formatCurrency(pr.penalty_amount)} ({pr.penalty_basis})
                      </option>
                    ))}
                </select>
              </div>

              <div className="sm:col-span-2">
                <label className={labelCls}>Notes</label>
                <input className={fieldCls} value={prodForm.notes} onChange={(e) => setProdForm({ ...prodForm, notes: e.target.value })} />
              </div>
            </div>
          )}

          {productFormTab === 'sizes' && (
            <div className="space-y-4">
              <div className="grid grid-cols-2 gap-3 text-xs">
                <button
                  type="button"
                  onClick={() => {
                    const sgId = prodForm.size_group_id || activeSizeGroups[0]?.size_group_id || '';
                    const sg = sizeGroups.find((g) => g.size_group_id === sgId);
                    setProdForm((p) => ({
                      ...p,
                      size_mode: 'SIZE_GROUP',
                      size_group_id: sgId,
                      sizes: sg ? sg.sizes.map((s) => s.name) : p.sizes,
                    }));
                  }}
                  className={`p-3 rounded border text-left ${
                    prodForm.size_mode === 'SIZE_GROUP'
                      ? 'bg-[#2563eb]/15 border-[#3b82f6] text-[#e6edf3]'
                      : 'bg-[#0e1116] border-[#262d38] text-[#9aa5b4]'
                  }`}
                >
                  <div className="font-medium">Use Standard Size Group</div>
                  <div className="text-[11px] opacity-80">Linked to an authoritative Size Group scale (e.g. 6 Piece, 3 Piece Suit, T-Shirt).</div>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const initialCustom = prodForm.custom_sizes.length > 0 ? prodForm.custom_sizes : prodForm.sizes;
                    setProdForm((p) => ({
                      ...p,
                      size_mode: 'CUSTOM',
                      custom_sizes: initialCustom,
                      sizes: initialCustom,
                    }));
                  }}
                  className={`p-3 rounded border text-left ${
                    prodForm.size_mode === 'CUSTOM'
                      ? 'bg-[#2563eb]/15 border-[#3b82f6] text-[#e6edf3]'
                      : 'bg-[#0e1116] border-[#262d38] text-[#9aa5b4]'
                  }`}
                >
                  <div className="font-medium">Custom Sizes for This Product</div>
                  <div className="text-[11px] opacity-80">Ordered per-product custom scale (e.g. 20x30, 22x32, 24x34) validated on Lots.</div>
                </button>
              </div>

              {prodForm.size_mode === 'SIZE_GROUP' ? (
                <>
                  <div>
                    <label className={labelCls}>Size Group *</label>
                    <HybridSelect
                      value={prodForm.size_group_id}
                      onChange={handleProductSizeGroupChange}
                      recentKey="size_groups"
                      clearable={false}
                      placeholder="Select Size Group (mandatory)..."
                      options={activeSizeGroups.map((g) => ({
                        value: g.size_group_id,
                        label: g.name,
                        meta: g.sizes.map((s) => s.name).join(', '),
                      }))}
                      onCreateNew={() => setInlineModal('size-group')}
                      createLabel="+ Create Size Group"
                    />
                  </div>

                  {prodForm.editingId && prodForm.originalSizeGroupId && prodForm.originalSizeGroupId !== prodForm.size_group_id && (
                    <div className="p-3 rounded border border-amber-500/30 bg-amber-500/10 text-xs text-amber-200">
                      Size Group changed. Size-specific rates outside the new Size Group will be automatically pruned on save.
                    </div>
                  )}

                  {selectedSizeGroup && (
                    <div className="p-4 bg-[#0e1116] border border-[#262d38] rounded space-y-2">
                      <div className="text-xs font-medium text-[#e6edf3]">
                        Enabled Sizes in "{selectedSizeGroup.name}" ({prodForm.sizes.length}/{selectedSizeGroup.sizes.length})
                      </div>
                      <div className="flex flex-wrap gap-2">
                        {selectedSizeGroup.sizes.map((sz) => {
                          const active = prodForm.sizes.includes(sz.name);
                          return (
                            <button
                              key={sz.size_id}
                              type="button"
                              onClick={() => toggleProductSize(sz.name)}
                              className={`px-3 py-1.5 rounded text-xs font-mono border flex items-center gap-1.5 ${
                                active
                                  ? 'bg-[#2563eb]/20 border-[#3b82f6] text-[#93c5fd]'
                                  : 'bg-[#151921] border-[#262d38] text-[#6b7685]'
                              }`}
                            >
                              {active && <Check className="w-3 h-3" />}
                              <span>{sz.name}</span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </>
              ) : (
                <div className="p-4 bg-[#0e1116] border border-[#262d38] rounded space-y-3">
                  <div className="flex items-end gap-2">
                    <div className="flex-1">
                      <label className={labelCls}>Add Ordered Custom Size (e.g. 20x30, 22x32, Free)</label>
                      <input
                        className={`${fieldCls} font-mono`}
                        value={prodForm.customSizeInput}
                        onChange={(e) => setProdForm((p) => ({ ...p, customSizeInput: e.target.value }))}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            addCustomSizeChip();
                          }
                        }}
                        placeholder="Type custom size and click Add..."
                      />
                    </div>
                    <button
                      type="button"
                      onClick={addCustomSizeChip}
                      className="h-9 px-3.5 text-xs font-medium text-white bg-[#2563eb] hover:bg-[#1d4ed8] rounded"
                    >
                      + Add Size
                    </button>
                  </div>

                  {prodForm.custom_sizes.length === 0 ? (
                    <div className="text-xs text-amber-300">No custom sizes added yet. Add at least 1 size.</div>
                  ) : (
                    <div className="flex flex-wrap gap-2">
                      {prodForm.custom_sizes.map((sz, idx) => (
                        <div
                          key={sz}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-[#151921] border border-[#262d38] rounded font-mono text-xs text-[#e6edf3]"
                        >
                          <button
                            type="button"
                            disabled={idx === 0}
                            onClick={() => moveCustomSize(idx, -1)}
                            className="text-[#9aa5b4] hover:text-white disabled:opacity-30"
                            title="Move Left"
                          >
                            <ArrowLeft className="w-3 h-3" />
                          </button>
                          <span className="px-1">{sz}</span>
                          <button
                            type="button"
                            disabled={idx === prodForm.custom_sizes.length - 1}
                            onClick={() => moveCustomSize(idx, 1)}
                            className="text-[#9aa5b4] hover:text-white disabled:opacity-30"
                            title="Move Right"
                          >
                            <ArrowRight className="w-3 h-3" />
                          </button>
                          <button
                            type="button"
                            onClick={() => removeCustomSize(sz)}
                            className="ml-1 text-red-300 hover:text-red-200"
                            title={`Remove ${sz}`}
                          >
                            <X className="w-3 h-3" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {productFormTab === 'workflow' && (
            <div className="space-y-4 text-xs">
              <label className="flex items-center gap-2.5 p-3 bg-[#0e1116] border border-[#262d38] rounded cursor-pointer">
                <input
                  type="checkbox"
                  checked={prodForm.workflow_inherited}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    const grpWf = selectedProductGroup?.default_workflow;
                    setProdForm((p) => {
                      const nextWf = checked && grpWf ? { ...grpWf, CUTTING: true, STITCHING: true, PACKING: true } : p.workflow;
                      return {
                        ...p,
                        workflow_inherited: checked,
                        workflow: nextWf,
                        printing_applicable: nextWf.PRINTING,
                      };
                    });
                  }}
                />
                <span className="text-[#e6edf3]">
                  Inherit stage workflow from Product Group{selectedProductGroup ? ` (${selectedProductGroup.name})` : ''}
                </span>
              </label>

              <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
                {(['CUTTING', 'PRINTING', 'STITCHING', 'PACKING'] as ProductionStage[]).map((st) => {
                  const locked = st !== 'PRINTING';
                  const enabled = prodForm.workflow[st];
                  return (
                    <div
                      key={st}
                      className={`p-3 rounded border space-y-2 ${
                        enabled ? 'bg-[#0e1116] border-[#262d38]' : 'bg-[#0e1116]/50 border-[#262d38] opacity-60'
                      }`}
                    >
                      <div className="flex items-center justify-between">
                        <span className="font-medium text-[#e6edf3]">{stageLabel(st)}</span>
                        {locked ? (
                          <span className="font-mono text-[10px] text-emerald-300">REQUIRED</span>
                        ) : (
                          <input
                            type="checkbox"
                            checked={enabled}
                            onChange={(e) => {
                              const nextVal = e.target.checked;
                              setProdForm((p) => ({
                                ...p,
                                workflow_inherited: false,
                                printing_applicable: nextVal,
                                workflow: { ...p.workflow, PRINTING: nextVal },
                              }));
                            }}
                            aria-label="Enable Printing Stage"
                          />
                        )}
                      </div>
                      <p className="text-[11px] text-[#9aa5b4]">
                        {locked
                          ? st === 'STITCHING'
                            ? 'Required (Alterations route via Stitching).'
                            : 'Mandatory stage in Lot pipeline.'
                          : enabled
                          ? 'Active — Lots execute Printing before Stitching.'
                          : 'Bypassed — Cutting flows directly to Stitching.'}
                      </p>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {productFormTab === 'rates' && (
            <div className="space-y-4">
              {labourSummary.missingStages.length > 0 && (
                <div className="p-3 rounded border border-amber-500/30 bg-amber-500/10 text-xs text-amber-200 flex items-center justify-between gap-2">
                  <span>
                    <strong>RATE NOT CONFIGURED:</strong> Missing active rates for{' '}
                    <span className="font-mono">{labourSummary.missingStages.map(stageLabel).join(', ')}</span>. Select a Product Group with rates, set a Fixed Override, or save as DRAFT.
                  </span>
                </div>
              )}

              <div className="space-y-2.5">
                {(['CUTTING', 'PRINTING', 'STITCHING', 'PACKING'] as ProductionStage[]).map((st) => {
                  const skipped = st === 'PRINTING' && !prodForm.workflow.PRINTING;
                  const sr = prodForm.stageRates[st];
                  const preview = resolveDraftStagePreview(st);
                  return (
                    <div
                      key={st}
                      className={`p-3 rounded border bg-[#0e1116] ${
                        skipped ? 'border-[#262d38] opacity-40' : preview.valid ? 'border-[#262d38]' : 'border-amber-500/40'
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 mb-2.5">
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-semibold text-[#e6edf3]">{stageLabel(st)}</span>
                          {skipped && <span className="font-mono text-[10px] text-[#9aa5b4]">(Bypassed in Workflow)</span>}
                          {!skipped && preview.groupBase && (
                            <span className="px-2 py-0.5 rounded bg-[#151921] border border-[#262d38] font-mono text-[10px] text-[#9aa5b4]">
                              Group Base: {formatRatePair(preview.groupBase.rate, preview.groupBase.basis)}
                            </span>
                          )}
                          {!skipped && !preview.groupBase && (
                            <span className="px-2 py-0.5 rounded bg-[#151921] border border-[#262d38] font-mono text-[10px] text-[#6b7685]">
                              No Group Base Rate
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-1 bg-[#151921] border border-[#262d38] rounded p-0.5 text-[11px]">
                          {(['INHERIT_GROUP', 'GROUP_DELTA', 'FIXED_OVERRIDE'] as RatePricingMode[]).map((mode) => (
                            <button
                              key={mode}
                              type="button"
                              disabled={skipped}
                              onClick={() =>
                                setProdForm((p) => ({
                                  ...p,
                                  stageRates: {
                                    ...p.stageRates,
                                    [st]: {
                                      ...sr,
                                      pricing_mode: mode,
                                      basis: preview.groupBase?.basis ?? sr.basis,
                                    },
                                  },
                                }))
                              }
                              className={`px-2.5 py-1 rounded ${
                                sr.pricing_mode === mode
                                  ? 'bg-[#2563eb] text-white font-medium'
                                  : 'text-[#9aa5b4] hover:text-[#e6edf3]'
                              }`}
                            >
                              {mode === 'INHERIT_GROUP' ? 'Inherit Group' : mode === 'GROUP_DELTA' ? 'Group + Delta' : 'Fixed Override'}
                            </button>
                          ))}
                        </div>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-4 gap-2.5 items-end text-xs">
                        {sr.pricing_mode === 'INHERIT_GROUP' && (
                          <div className="sm:col-span-2 p-2 bg-[#151921] border border-[#262d38] rounded">
                            <div className="text-[10px] text-[#9aa5b4]">Resolved Dynamically From Group</div>
                            <div className="font-mono text-emerald-300 text-xs mt-0.5">
                              {preview.valid ? formatRatePair(preview.rate, preview.basis) : 'Group rate missing'}
                            </div>
                          </div>
                        )}

                        {sr.pricing_mode === 'GROUP_DELTA' && (
                          <>
                            <div>
                              <label className={labelCls}>Delta (+/- ₹)</label>
                              <CalcNumberInput
                                disabled={skipped}
                                value={sr.delta_amount}
                                min={-99999}
                                onChange={(val) =>
                                  setProdForm((p) => ({
                                    ...p,
                                    stageRates: { ...p.stageRates, [st]: { ...sr, delta_amount: val } },
                                  }))
                                }
                              />
                            </div>
                            <div>
                              <label className={labelCls}>Delta Basis</label>
                              <select
                                disabled={skipped}
                                value={sr.delta_basis}
                                onChange={(e) =>
                                  setProdForm((p) => ({
                                    ...p,
                                    stageRates: { ...p.stageRates, [st]: { ...sr, delta_basis: e.target.value as RateBasis } },
                                  }))
                                }
                                className={fieldCls}
                              >
                                <option value="PER_DOZEN">Per Dozen</option>
                                <option value="PER_PIECE">Per Piece</option>
                              </select>
                            </div>
                          </>
                        )}

                        {sr.pricing_mode === 'FIXED_OVERRIDE' && (
                          <>
                            <div>
                              <label className={labelCls}>Basis</label>
                              <select
                                disabled={skipped}
                                value={sr.basis}
                                onChange={(e) =>
                                  setProdForm((p) => ({
                                    ...p,
                                    stageRates: { ...p.stageRates, [st]: { ...sr, basis: e.target.value as RateBasis } },
                                  }))
                                }
                                className={fieldCls}
                              >
                                <option value="PER_PIECE">Per Piece</option>
                                <option value="PER_DOZEN">Per Dozen</option>
                                <option value="PER_LOT">Per Lot</option>
                              </select>
                            </div>
                            <div>
                              <label className={labelCls}>Fixed Rate (₹)</label>
                              <CalcNumberInput
                                disabled={skipped}
                                value={sr.rate}
                                min={0}
                                onChange={(val) =>
                                  setProdForm((p) => ({
                                    ...p,
                                    stageRates: { ...p.stageRates, [st]: { ...sr, rate: val } },
                                  }))
                                }
                              />
                            </div>
                          </>
                        )}

                        {st === 'STITCHING' ? (
                          <div>
                            <label className={labelCls}>Alteration Rate (₹)</label>
                            <CalcNumberInput
                              value={sr.alteration_rate}
                              min={0}
                              onChange={(val) =>
                                setProdForm((p) => ({
                                  ...p,
                                  stageRates: { ...p.stageRates, [st]: { ...sr, alteration_rate: val } },
                                }))
                              }
                            />
                          </div>
                        ) : (
                          <div>
                            <label className={labelCls}>Rule / Reason Note</label>
                            <input
                              disabled={skipped}
                              className={fieldCls}
                              value={sr.override_reason}
                              onChange={(e) =>
                                setProdForm((p) => ({
                                  ...p,
                                  stageRates: { ...p.stageRates, [st]: { ...sr, override_reason: e.target.value } },
                                }))
                              }
                              placeholder={sr.pricing_mode === 'INHERIT_GROUP' ? 'Inherited default' : 'e.g. Heavy elastic extra'}
                            />
                          </div>
                        )}

                        <div className="p-2 bg-[#151921] border border-[#262d38] rounded">
                          <div className="text-[10px] text-[#9aa5b4]">Effective Rate</div>
                          <div className={`font-mono text-xs mt-0.5 ${preview.valid ? 'text-[#93c5fd]' : 'text-amber-300'}`}>
                            {skipped ? 'Skipped' : preview.valid ? formatRatePair(preview.rate, preview.basis) : 'Not configured'}
                          </div>
                        </div>
                      </div>

                      {!skipped && (
                        <div className="mt-2 text-[11px] font-mono text-[#9aa5b4]">
                          Provenance: <span className="text-[#c9d1d9]">{preview.explain}</span>
                          {st === 'STITCHING' && sr.pricing_mode !== 'INHERIT_GROUP' && (
                            <span className="ml-3">
                              Reason:{' '}
                              <input
                                className="ml-1 px-2 py-0.5 bg-[#151921] border border-[#262d38] rounded text-[#e6edf3] text-[11px]"
                                value={sr.override_reason}
                                onChange={(e) =>
                                  setProdForm((p) => ({
                                    ...p,
                                    stageRates: { ...p.stageRates, [st]: { ...sr, override_reason: e.target.value } },
                                  }))
                                }
                                placeholder="e.g. Extra pocket +₹12/doz"
                              />
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              {/* Optional size / worker specific overrides */}
              <div className="p-3 bg-[#0e1116] border border-[#262d38] rounded space-y-2.5">
                <div className="text-xs font-medium text-[#e6edf3]">Optional Size or Worker Rate Overrides</div>
                <div className="grid grid-cols-2 sm:grid-cols-6 gap-2 items-end">
                  <div>
                    <label className={labelCls}>Stage</label>
                    <select
                      className="w-full h-9 px-2 bg-[#151921] border border-[#262d38] rounded text-xs"
                      value={overrideDraft.stage}
                      onChange={(e) => setOverrideDraft({ ...overrideDraft, stage: e.target.value as ProductionStage })}
                    >
                      <option value="CUTTING">Cutting</option>
                      {prodForm.workflow.PRINTING && <option value="PRINTING">Printing</option>}
                      <option value="STITCHING">Stitching</option>
                      <option value="PACKING">Packing</option>
                    </select>
                  </div>
                  <div>
                    <label className={labelCls}>Size (optional)</label>
                    <select
                      className="w-full h-9 px-2 bg-[#151921] border border-[#262d38] rounded text-xs"
                      value={overrideDraft.size_code}
                      onChange={(e) => setOverrideDraft({ ...overrideDraft, size_code: e.target.value })}
                    >
                      <option value="">All Sizes</option>
                      {(prodForm.size_mode === 'CUSTOM' ? prodForm.custom_sizes : prodForm.sizes).map((s) => (
                        <option key={s} value={s}>
                          {s}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className={labelCls}>Worker (optional)</label>
                    <select
                      className="w-full h-9 px-2 bg-[#151921] border border-[#262d38] rounded text-xs"
                      value={overrideDraft.worker_id}
                      onChange={(e) => setOverrideDraft({ ...overrideDraft, worker_id: e.target.value })}
                    >
                      <option value="">All Workers</option>
                      {workers
                        .filter((w) => w.eligible_stages.includes(overrideDraft.stage))
                        .map((w) => (
                          <option key={w.worker_id} value={w.worker_id}>
                            {w.name}
                          </option>
                        ))}
                    </select>
                  </div>
                  <div>
                    <label className={labelCls}>Basis</label>
                    <select
                      className="w-full h-9 px-2 bg-[#151921] border border-[#262d38] rounded text-xs"
                      value={overrideDraft.rate_basis}
                      onChange={(e) => setOverrideDraft({ ...overrideDraft, rate_basis: e.target.value as RateBasis })}
                    >
                      <option value="PER_PIECE">Per Pc</option>
                      <option value="PER_DOZEN">Per Dz</option>
                      <option value="PER_LOT">Per Lot</option>
                    </select>
                  </div>
                  <div>
                    <label className={labelCls}>Rate (₹)</label>
                    <CalcNumberInput value={overrideDraft.rate} min={0} onChange={(v) => setOverrideDraft({ ...overrideDraft, rate: v })} />
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      if (!(overrideDraft.rate > 0) || (!overrideDraft.size_code && !overrideDraft.worker_id)) {
                        notify('error', 'Specify a Size or Worker and a rate > 0 for an override.');
                        return;
                      }
                      setProdForm((p) => ({
                        ...p,
                        overrides: [
                          ...p.overrides,
                          {
                            stage: overrideDraft.stage,
                            size_code: overrideDraft.size_code || null,
                            worker_id: overrideDraft.worker_id || null,
                            rate_basis: overrideDraft.rate_basis,
                            rate: overrideDraft.rate,
                            alteration_rate: overrideDraft.alteration_rate,
                          },
                        ],
                      }));
                      setOverrideDraft({ ...overrideDraft, rate: 0 });
                    }}
                    className="h-9 px-3 bg-[#1b2029] hover:bg-[#222834] border border-[#262d38] rounded text-xs"
                  >
                    + Add Override
                  </button>
                </div>
                {prodForm.overrides.length > 0 && (
                  <div className="divide-y divide-[#262d38] border border-[#262d38] rounded text-xs">
                    {prodForm.overrides.map((ov, i) => (
                      <div key={i} className="flex items-center justify-between px-3 py-2">
                        <span>
                          {stageLabel(ov.stage)} · {ov.size_code ? `Size ${ov.size_code}` : 'All Sizes'} ·{' '}
                          {ov.worker_id ? workers.find((w) => w.worker_id === ov.worker_id)?.name ?? ov.worker_id : 'All Workers'}
                        </span>
                        <div className="flex items-center gap-3">
                          <span className="font-mono">{formatRatePair(ov.rate, ov.rate_basis)}</span>
                          <button
                            type="button"
                            onClick={() => setProdForm((p) => ({ ...p, overrides: p.overrides.filter((_, idx) => idx !== i) }))}
                            className="text-red-300 hover:underline"
                          >
                            Remove
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {productFormTab === 'hold' && (
            <div className="space-y-4">
              <label className="flex items-start gap-3 p-4 bg-[#0e1116] border border-[#262d38] rounded cursor-pointer text-xs">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={prodForm.alteration_hold_enabled}
                  onChange={(e) => setProdForm({ ...prodForm, alteration_hold_enabled: e.target.checked })}
                />
                <div>
                  <div className="font-semibold text-[#e6edf3]">Enable Per-Piece / Alteration Hold for this Product</div>
                  <p className="mt-1 text-[#9aa5b4]">
                    When enabled, unresolved Packer piece balances and pending Alteration pieces hold linked Stitcher earnings based on Company Hold Policy.
                  </p>
                </div>
              </label>

              <div>
                <label className={labelCls}>Optional Alteration Hold Quantity Cap (pieces; leave blank for uncapped)</label>
                <input
                  type="number"
                  min={0}
                  className={`${fieldCls} max-w-xs font-mono tabular-nums`}
                  value={prodForm.alteration_hold_qty_cap}
                  onChange={(e) => setProdForm({ ...prodForm, alteration_hold_qty_cap: e.target.value })}
                  placeholder="Unlimited"
                />
              </div>
            </div>
          )}

          {productFormTab === 'summary' && (
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-xs">
              <div className="p-4 bg-[#0e1116] border border-[#262d38] rounded">
                <p className="text-[#9aa5b4]">Standard Labour Cost / Piece</p>
                <p className="mt-1 text-xl font-semibold font-mono tabular-nums text-[#93c5fd]">
                  {formatCurrency(labourSummary.perPiece)}
                </p>
              </div>
              <div className="p-4 bg-[#0e1116] border border-[#262d38] rounded">
                <p className="text-[#9aa5b4]">Standard Labour Cost / Dozen</p>
                <p className="mt-1 text-xl font-semibold font-mono tabular-nums text-emerald-300">
                  {formatCurrency(labourSummary.perDozen)}
                </p>
              </div>
              <div className="p-4 bg-[#0e1116] border border-[#262d38] rounded">
                <p className="text-[#9aa5b4]">Fixed Per-Lot Stage Components</p>
                <p className="mt-1 text-xl font-semibold font-mono tabular-nums text-[#e6edf3]">
                  {formatCurrency(labourSummary.perLotOnly)}
                </p>
              </div>
              <div className="md:col-span-3 p-4 bg-[#0e1116] border border-[#262d38] rounded space-y-1.5">
                <div className="font-medium text-[#e6edf3]">Configuration Readiness</div>
                <div className="text-[#9aa5b4]">
                  Size Mode:{' '}
                  <strong className="text-[#e6edf3]">
                    {prodForm.size_mode === 'CUSTOM' ? 'Custom Ordered Sizes' : selectedSizeGroup?.name ?? 'Not Selected'}
                  </strong>{' '}
                  ({(prodForm.size_mode === 'CUSTOM' ? prodForm.custom_sizes : prodForm.sizes).join(', ')})
                </div>
                <div className="text-[#9aa5b4]">
                  Workflow:{' '}
                  <strong className="text-[#e6edf3]">
                    {prodForm.workflow.PRINTING ? 'Cutting → Printing → Stitching → Packing' : 'Cutting → Stitching → Packing (No Printing)'}
                  </strong>
                </div>
                {labourSummary.missingStages.length > 0 ? (
                  <div className="text-amber-300 font-mono">
                    Missing base rates: {labourSummary.missingStages.map(stageLabel).join(', ')} (can save as DRAFT only)
                  </div>
                ) : (
                  <div className="text-emerald-300 font-medium">All required production stage rates configured. Ready to Activate.</div>
                )}
              </div>
            </div>
          )}

          {/* Footer actions */}
          <div className="pt-3 border-t border-[#262d38] flex flex-wrap items-center justify-between gap-3">
            <div className="text-[11px] font-mono text-[#9aa5b4]">
              Std Labour: {formatCurrency(labourSummary.perPiece)}/pc ({formatCurrency(labourSummary.perDozen)}/dz)
            </div>
            <div className="flex items-center gap-2">
              <button type="button" onClick={() => setProductModalOpen(false)} className="px-3.5 py-2 text-xs bg-[#1b2029] border border-[#262d38] rounded">
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void saveProduct('DRAFT')}
                className="px-3.5 py-2 text-xs bg-[#1b2029] hover:bg-[#222834] border border-[#262d38] text-[#e6edf3] rounded"
              >
                Save as Draft
              </button>
              <button
                type="button"
                onClick={() => void saveProduct('ACTIVE')}
                className="px-4 py-2 text-xs font-medium text-white bg-[#2563eb] hover:bg-[#1d4ed8] rounded"
              >
                Save & Activate Product
              </button>
            </div>
          </div>
        </div>
      </Modal>

      {/* 1-CLICK CLONE PRODUCT MODAL */}
      <Modal
        open={cloneModal.open}
        onClose={() => setCloneModal({ ...cloneModal, open: false })}
        title={`Clone Product — ${cloneModal.sourceProduct?.name ?? ''}`}
        subtitle="Creates a variant copying Product Group, Sizes, Workflow, Hold Policy & all Stage Rate rules. Opens directly in Rate Matrix after cloning."
        maxWidth="max-w-md"
      >
        <div className="space-y-3">
          <div>
            <label className={labelCls}>New Variant Name *</label>
            <input
              className={fieldCls}
              value={cloneModal.name}
              onChange={(e) => setCloneModal({ ...cloneModal, name: e.target.value })}
            />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className={labelCls}>New SKU *</label>
              <input
                className={`${fieldCls} font-mono`}
                value={cloneModal.sku}
                onChange={(e) => setCloneModal({ ...cloneModal, sku: e.target.value.toUpperCase(), product_code: e.target.value.toUpperCase() })}
              />
            </div>
            <div>
              <label className={labelCls}>Product Code *</label>
              <input
                className={`${fieldCls} font-mono`}
                value={cloneModal.product_code}
                onChange={(e) => setCloneModal({ ...cloneModal, product_code: e.target.value.toUpperCase() })}
              />
            </div>
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={() => setCloneModal({ ...cloneModal, open: false })}
              className="px-3.5 py-2 text-xs bg-[#1b2029] border border-[#262d38] rounded"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => void submitCloneProduct()}
              className="px-3.5 py-2 text-xs font-medium text-white bg-[#2563eb] rounded"
            >
              Clone & Edit Rates
            </button>
          </div>
        </div>
      </Modal>

      {/* INLINE + CREATE SUB-MODAL FOR PRODUCT FORM */}
      <Modal
        open={Boolean(inlineModal)}
        onClose={() => setInlineModal(null)}
        title={
          inlineModal === 'group'
            ? 'Quick Create Product Group'
            : inlineModal === 'type'
            ? 'Quick Create Product Type'
            : inlineModal === 'brand'
            ? 'Quick Create Brand'
            : 'Quick Create Size Group'
        }
        maxWidth="max-w-md"
      >
        <div className="space-y-3">
          {inlineModal === 'group' && (
            <>
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-[11px] text-[#9aa5b4]">Code</label>
                  {inlineGroup.name.trim() && (
                    <button
                      type="button"
                      onClick={() =>
                        setInlineGroup((prev) => ({
                          ...prev,
                          code: suggestGroupCode(prev.name, productGroups.map((g) => g.code ?? '')),
                        }))
                      }
                      className="text-[10px] font-mono text-[#93c5fd] hover:underline"
                    >
                      Suggest
                    </button>
                  )}
                </div>
                <input className={`${fieldCls} font-mono`} value={inlineGroup.code} onChange={(e) => setInlineGroup({ ...inlineGroup, code: e.target.value.toUpperCase() })} placeholder="PG-WINTER" />
              </div>
              <div>
                <label className={labelCls}>Group Name *</label>
                <input className={fieldCls} value={inlineGroup.name} onChange={(e) => setInlineGroup({ ...inlineGroup, name: e.target.value })} placeholder="Winter Wear" />
              </div>
              <div>
                <label className={labelCls}>Description</label>
                <input className={fieldCls} value={inlineGroup.description} onChange={(e) => setInlineGroup({ ...inlineGroup, description: e.target.value })} />
              </div>
            </>
          )}
          {(inlineModal === 'type' || inlineModal === 'brand') && (
            <div>
              <label className={labelCls}>{inlineModal === 'type' ? 'Product Type Name *' : 'Brand Name *'}</label>
              <input className={fieldCls} value={inlineName} onChange={(e) => setInlineName(e.target.value)} />
            </div>
          )}
          {inlineModal === 'size-group' && (
            <>
              <div>
                <label className={labelCls}>Size Group Name *</label>
                <input className={fieldCls} value={inlineSg.name} onChange={(e) => setInlineSg({ ...inlineSg, name: e.target.value })} placeholder="Alpha XS-XXL" />
              </div>
              <div>
                <label className={labelCls}>Ordered Sizes (comma-separated) *</label>
                <input className={`${fieldCls} font-mono`} value={inlineSg.sizesText} onChange={(e) => setInlineSg({ ...inlineSg, sizesText: e.target.value })} />
              </div>
            </>
          )}
          <div className="pt-2 flex justify-end gap-2">
            <button type="button" onClick={() => setInlineModal(null)} className="px-3.5 py-2 text-xs bg-[#1b2029] border border-[#262d38] rounded">
              Cancel
            </button>
            <button type="button" onClick={() => void submitInlineCreate()} className="px-3.5 py-2 text-xs font-medium text-white bg-[#2563eb] rounded">
              Create & Select
            </button>
          </div>
        </div>
      </Modal>

      {/* PRODUCT USAGE & RATE HISTORY MODAL */}
      <Modal
        open={Boolean(historyTarget)}
        onClose={() => setHistoryTarget(null)}
        title={`Usage & Rate Versions — ${historyTarget?.name ?? ''}`}
        subtitle={`Lots referencing this product: ${historyTarget?.lot_count ?? 0} · Ledger entries: ${historyTarget?.earning_count ?? 0}`}
        maxWidth="max-w-2xl"
      >
        {historyTarget && (
          <div className="space-y-4 text-xs">
            <div>
              <h3 className="font-medium text-[#e6edf3] mb-2">Active Rates</h3>
              <div className="border border-[#262d38] rounded overflow-hidden">
                <table className="w-full">
                  <tbody className="divide-y divide-[#262d38]">
                    {historyTarget.rates.map((r) => (
                      <tr key={r.rate_id}>
                        <td className="px-3 py-2">{stageLabel(r.stage)}</td>
                        <td className="px-3 py-2 font-mono text-[#9aa5b4]">{r.size_code || 'All Sizes'}</td>
                        <td className="px-3 py-2 font-mono text-[10px] text-[#93c5fd]">{r.pricing_mode || 'FIXED_OVERRIDE'}</td>
                        <td className="px-3 py-2 text-right font-mono">{formatRatePair(r.effective_rate ?? r.rate, r.effective_basis ?? r.rate_basis)}</td>
                        <td className="px-3 py-2 text-right font-mono text-[#6b7685]">v{r.version ?? 1}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
            <div>
              <h3 className="font-medium text-[#e6edf3] mb-2">Superseded / Historical Rate Versions</h3>
              {(historyTarget.rate_history ?? []).length === 0 ? (
                <p className="text-[#9aa5b4]">No superseded rate versions yet.</p>
              ) : (
                <div className="border border-[#262d38] rounded overflow-hidden">
                  <table className="w-full">
                    <tbody className="divide-y divide-[#262d38]">
                      {(historyTarget.rate_history ?? []).map((r) => (
                        <tr key={r.rate_id} className="text-[#9aa5b4]">
                          <td className="px-3 py-2">{stageLabel(r.stage)}</td>
                          <td className="px-3 py-2 font-mono">{r.size_code || 'All'}</td>
                          <td className="px-3 py-2 text-right font-mono">{formatCurrency(r.rate)}</td>
                          <td className="px-3 py-2 text-right font-mono">v{r.version ?? 1}</td>
                          <td className="px-3 py-2 text-right font-mono">{formatDate(r.updated_at)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        )}
      </Modal>

      {/* PRODUCT GROUP DEFAULTS & STAGE RATES MODAL */}
      <Modal
        open={pgForm.open}
        onClose={() => setPgForm({ ...pgForm, open: false })}
        title={pgForm.editingId ? `Product Group Defaults & Rates — ${pgForm.name}` : 'New Product Group'}
        subtitle="Configure default Size Group, Workflow, Alteration Hold, and 4-Stage Labour Rates inherited by products in this group."
        maxWidth="max-w-3xl"
      >
        <div className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="text-[11px] text-[#9aa5b4]">Code</label>
                {!pgForm.editingId && pgForm.name.trim() && (
                  <button
                    type="button"
                    onClick={() =>
                      setPgForm((prev) => ({
                        ...prev,
                        code: suggestGroupCode(prev.name, productGroups.map((g) => g.code ?? '')),
                      }))
                    }
                    className="text-[10px] font-mono text-[#93c5fd] hover:underline"
                  >
                    Suggest
                  </button>
                )}
              </div>
              <input className={`${fieldCls} font-mono`} value={pgForm.code} onChange={(e) => setPgForm({ ...pgForm, code: e.target.value.toUpperCase() })} placeholder="PG-KIDS" />
            </div>
            <div className="sm:col-span-2"><label className={labelCls}>Group Name *</label><input className={fieldCls} value={pgForm.name} onChange={(e) => setPgForm({ ...pgForm, name: e.target.value })} placeholder="Kids Wear / Kids Lower" /></div>
            <div className="sm:col-span-2"><label className={labelCls}>Description</label><input className={fieldCls} value={pgForm.description} onChange={(e) => setPgForm({ ...pgForm, description: e.target.value })} /></div>
            <div>
              <label className={labelCls}>Default Size Group</label>
              <select
                className={fieldCls}
                value={pgForm.default_size_group_id}
                onChange={(e) => setPgForm({ ...pgForm, default_size_group_id: e.target.value })}
              >
                <option value="">None</option>
                {activeSizeGroups.map((s) => (
                  <option key={s.size_group_id} value={s.size_group_id}>{s.name}</option>
                ))}
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 p-3 bg-[#0e1116] border border-[#262d38] rounded text-xs">
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={pgForm.default_workflow.PRINTING}
                onChange={(e) =>
                  setPgForm({
                    ...pgForm,
                    default_workflow: { ...pgForm.default_workflow, PRINTING: e.target.checked },
                  })
                }
              />
              <span>Include Printing Stage by Default</span>
            </label>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={pgForm.default_alteration_hold_enabled}
                onChange={(e) => setPgForm({ ...pgForm, default_alteration_hold_enabled: e.target.checked })}
              />
              <span>Alteration Hold Enabled by Default</span>
            </label>
            <div>
              <input
                type="number"
                min={0}
                className={`${fieldCls} font-mono`}
                value={pgForm.default_alteration_hold_qty_cap}
                onChange={(e) => setPgForm({ ...pgForm, default_alteration_hold_qty_cap: e.target.value })}
                placeholder="Default Hold Cap (blank = uncapped)"
              />
            </div>
          </div>

          <div className="border border-[#262d38] rounded overflow-hidden">
            <table className="w-full text-xs">
              <thead className="bg-[#12161d] text-[#9aa5b4] border-b border-[#262d38]">
                <tr>
                  <th className="text-left px-3 py-2 font-medium">Stage</th>
                  <th className="text-left px-3 py-2 font-medium">Rate Basis</th>
                  <th className="text-left px-3 py-2 font-medium">Default Rate (₹)</th>
                  <th className="text-left px-3 py-2 font-medium">Equivalent / Pc & Doz</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#262d38]">
                {(['CUTTING', 'PRINTING', 'STITCHING', 'PACKING'] as ProductionStage[]).map((st) => {
                  const row = pgForm.rates[st];
                  return (
                    <tr key={st}>
                      <td className="px-3 py-2 font-medium text-[#e6edf3]">{stageLabel(st)}</td>
                      <td className="px-3 py-2">
                        <select
                          value={row.rate_basis}
                          onChange={(e) =>
                            setPgForm((p) => ({
                              ...p,
                              rates: { ...p.rates, [st]: { ...row, rate_basis: e.target.value as RateBasis } },
                            }))
                          }
                          className="h-8 px-2 bg-[#0e1116] border border-[#262d38] rounded text-xs"
                        >
                          <option value="PER_DOZEN">Per Dozen</option>
                          <option value="PER_PIECE">Per Piece</option>
                          <option value="PER_LOT">Per Lot</option>
                        </select>
                      </td>
                      <td className="px-3 py-2 w-40">
                        <CalcNumberInput
                          value={row.rate}
                          min={0}
                          onChange={(val) =>
                            setPgForm((p) => ({
                              ...p,
                              rates: { ...p.rates, [st]: { ...row, rate: val } },
                            }))
                          }
                        />
                      </td>
                      <td className="px-3 py-2 font-mono text-[11px] text-[#93c5fd]">
                        {row.rate > 0 ? formatRatePair(row.rate, row.rate_basis) : <span className="text-[#6b7685]">Not set</span>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className="pt-2 flex justify-end gap-2">
            <button type="button" onClick={() => setPgForm({ ...pgForm, open: false })} className="px-3.5 py-2 text-xs bg-[#1b2029] border border-[#262d38] rounded">
              Cancel
            </button>
            <button
              type="button"
              onClick={() => void handleSaveProductGroupClick()}
              className="px-4 py-2 text-xs font-medium text-white bg-[#2563eb] hover:bg-[#1d4ed8] rounded"
            >
              {pgForm.editingId ? 'Review Impact & Save Group' : 'Save Product Group'}
            </button>
          </div>
        </div>
      </Modal>

      {/* BULK GROUP RATE IMPACT PREVIEW CONFIRMATION MODAL */}
      <Modal
        open={pgImpactModal.open}
        onClose={() => setPgImpactModal({ open: false, preview: null })}
        title={`Bulk Rate Impact Preview — ${pgImpactModal.preview?.group_name ?? ''}`}
        subtitle="Forward-only propagation check before saving new Product Group rates."
        maxWidth="max-w-2xl"
      >
        {pgImpactModal.preview && (
          <div className="space-y-4 text-xs">
            <div className="p-3 rounded border border-emerald-500/30 bg-emerald-500/10 text-emerald-200">
              <strong>Snapshot Safety Guarantee:</strong> {pgImpactModal.preview.existing_lots_affected} existing lot(s) will be modified. All active and closed Lots keep their frozen rate snapshots.
            </div>

            {pgImpactModal.preview.inherited_products.length > 0 && (
              <div>
                <div className="font-medium text-[#e6edf3] mb-1.5">
                  Inherited Products Updated ({pgImpactModal.preview.inherited_products.length})
                </div>
                <div className="border border-[#262d38] rounded divide-y divide-[#262d38]">
                  {pgImpactModal.preview.inherited_products.map((item, idx) => (
                    <div key={idx} className="px-3 py-2 flex items-center justify-between">
                      <span>
                        <span className="font-mono text-[#93c5fd]">{item.sku}</span> · {item.name} ({stageLabel(item.stage)})
                      </span>
                      <span className="font-mono">
                        {formatRatePair(item.before_rate, item.before_basis)} → <strong className="text-emerald-300">{formatRatePair(item.after_rate, item.after_basis)}</strong>
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {pgImpactModal.preview.delta_products.length > 0 && (
              <div>
                <div className="font-medium text-[#e6edf3] mb-1.5">
                  Group + Delta Products Preserving Delta ({pgImpactModal.preview.delta_products.length})
                </div>
                <div className="border border-[#262d38] rounded divide-y divide-[#262d38]">
                  {pgImpactModal.preview.delta_products.map((item, idx) => (
                    <div key={idx} className="px-3 py-2 flex items-center justify-between">
                      <span>
                        <span className="font-mono text-[#93c5fd]">{item.sku}</span> · {item.name} ({stageLabel(item.stage)} {item.delta_amount >= 0 ? '+' : ''}
                        {item.delta_amount})
                      </span>
                      <span className="font-mono">
                        {formatRatePair(item.before_rate, item.basis)} → <strong className="text-[#93c5fd]">{formatRatePair(item.after_rate, item.basis)}</strong>
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {pgImpactModal.preview.fixed_override_products.length > 0 && (
              <div>
                <div className="font-medium text-[#9aa5b4] mb-1.5">
                  Fixed Override Products Unchanged ({pgImpactModal.preview.fixed_override_products.length})
                </div>
                <div className="border border-[#262d38] rounded divide-y divide-[#262d38] text-[#9aa5b4]">
                  {pgImpactModal.preview.fixed_override_products.map((item, idx) => (
                    <div key={idx} className="px-3 py-2 flex items-center justify-between">
                      <span>
                        <span className="font-mono">{item.sku}</span> · {item.name} ({stageLabel(item.stage)})
                      </span>
                      <span className="font-mono">Stays {formatRatePair(item.fixed_rate, item.basis)}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setPgImpactModal({ open: false, preview: null })}
                className="px-3.5 py-2 text-xs bg-[#1b2029] border border-[#262d38] rounded"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void executeProductGroupSave()}
                className="px-4 py-2 text-xs font-medium text-white bg-[#2563eb] hover:bg-[#1d4ed8] rounded"
              >
                Confirm & Propagate to Future Lots
              </button>
            </div>
          </div>
        )}
      </Modal>

      {/* SIZE GROUP MODAL */}
      <Modal open={sgForm.open} onClose={() => setSgForm({ ...sgForm, open: false })} title={sgForm.editingId ? 'Edit Size Group' : 'New Size Group'} maxWidth="max-w-md">
        <div className="space-y-3">
          <div><label className={labelCls}>Name *</label><input className={fieldCls} value={sgForm.name} onChange={(e) => setSgForm({ ...sgForm, name: e.target.value })} /></div>
          <div><label className={labelCls}>Description</label><input className={fieldCls} value={sgForm.description} onChange={(e) => setSgForm({ ...sgForm, description: e.target.value })} /></div>
          <div><label className={labelCls}>Ordered Sizes (comma-separated) *</label><input className={`${fieldCls} font-mono`} value={sgForm.sizesText} onChange={(e) => setSgForm({ ...sgForm, sizesText: e.target.value })} placeholder="0, 14, 16, 18, 20" /></div>
          <div className="pt-2 flex justify-end gap-2">
            <button type="button" onClick={() => setSgForm({ ...sgForm, open: false })} className="px-3.5 py-2 text-xs bg-[#1b2029] border border-[#262d38] rounded">Cancel</button>
            <button
              type="button"
              onClick={async () => {
                try {
                  const sizes = sgForm.sizesText.split(',').map((s) => s.trim()).filter(Boolean);
                  if (sgForm.editingId) {
                    await apiRequest(`/size-groups/${sgForm.editingId}`, { method: 'PATCH', body: { ...sgForm, sizes } });
                  } else {
                    await apiRequest('/size-groups', { method: 'POST', body: { ...sgForm, sizes } });
                  }
                  setSgForm({ ...sgForm, open: false });
                  notify('success', 'Size Group saved.');
                  await loadAll();
                } catch (err) {
                  notify('error', err instanceof Error ? err.message : 'Save failed');
                }
              }}
              className="px-3.5 py-2 text-xs font-medium text-white bg-[#2563eb] rounded"
            >
              Save
            </button>
          </div>
        </div>
      </Modal>

      {/* TYPE / BRAND MODAL */}
      <Modal open={tbForm.open} onClose={() => setTbForm({ ...tbForm, open: false })} title={`${tbForm.editingId ? 'Edit' : 'New'} ${tbForm.kind === 'type' ? 'Product Type' : 'Brand'}`} maxWidth="max-w-sm">
        <div className="space-y-3">
          <div><label className={labelCls}>Name *</label><input className={fieldCls} value={tbForm.name} onChange={(e) => setTbForm({ ...tbForm, name: e.target.value })} /></div>
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setTbForm({ ...tbForm, open: false })} className="px-3.5 py-2 text-xs bg-[#1b2029] border border-[#262d38] rounded">Cancel</button>
            <button
              type="button"
              onClick={async () => {
                try {
                  const ep = tbForm.kind === 'type' ? '/product-types' : '/brands';
                  if (tbForm.editingId) {
                    await apiRequest(`${ep}/${tbForm.editingId}`, { method: 'PATCH', body: { name: tbForm.name } });
                  } else {
                    await apiRequest(ep, { method: 'POST', body: { name: tbForm.name } });
                  }
                  setTbForm({ ...tbForm, open: false });
                  notify('success', 'Saved.');
                  await loadAll();
                } catch (err) {
                  notify('error', err instanceof Error ? err.message : 'Save failed');
                }
              }}
              className="px-3.5 py-2 text-xs font-medium text-white bg-[#2563eb] rounded"
            >
              Save
            </button>
          </div>
        </div>
      </Modal>

      {/* WORKER / CUTTER MODAL */}
      <Modal open={workerModal.open} onClose={() => setWorkerModal({ ...workerModal, open: false })} title={workerModal.editingId ? 'Edit Worker / Cutter' : 'New Worker / Cutter'} maxWidth="max-w-md">
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="text-[11px] text-[#9aa5b4]">Code *</label>
                {!workerModal.editingId && (
                  <button
                    type="button"
                    onClick={() =>
                      setWorkerModal((prev) => ({
                        ...prev,
                        code: suggestWorkerCode(prev.primary_category, workers.map((w) => w.code)),
                      }))
                    }
                    className="text-[10px] font-mono text-[#93c5fd] hover:underline"
                  >
                    Suggest
                  </button>
                )}
              </div>
              <input className={`${fieldCls} font-mono`} value={workerModal.code} onChange={(e) => setWorkerModal({ ...workerModal, code: e.target.value.toUpperCase() })} placeholder="W-07" />
            </div>
            <div><label className={labelCls}>Full Name *</label><input className={fieldCls} value={workerModal.name} onChange={(e) => setWorkerModal({ ...workerModal, name: e.target.value })} /></div>
          </div>
          <div>
            <label className={labelCls}>Primary Category</label>
            <select
              className={fieldCls}
              value={workerModal.primary_category}
              onChange={(e) => {
                const cat = e.target.value as WorkerCategory;
                const stageMap: Record<WorkerCategory, ProductionStage> = {
                  CUTTER: 'CUTTING',
                  PRINTING_WORKER: 'PRINTING',
                  STITCHER: 'STITCHING',
                  PACKER: 'PACKING',
                };
                setWorkerModal((prev) => ({
                  ...prev,
                  primary_category: cat,
                  eligible_stages: [stageMap[cat]],
                  code:
                    !prev.editingId && (!prev.code.trim() || /^(CUT|PRT|ST|PK|W)-\d+$/i.test(prev.code.trim()))
                      ? suggestWorkerCode(cat, workers.map((w) => w.code))
                      : prev.code,
                }));
              }}
            >
              <option value="CUTTER">Cutter (Cutting + Cutter Lot Ranges)</option>
              <option value="PRINTING_WORKER">Printing Worker (Printing)</option>
              <option value="STITCHER">Stitcher (Stitching & Alteration)</option>
              <option value="PACKER">Packer (Packing & Piece Balance)</option>
            </select>
          </div>
          {workerModal.primary_category === 'CUTTER' && (
            <div className="grid grid-cols-2 gap-3 p-3 bg-[#0e1116] border border-[#262d38] rounded">
              <div>
                <label className={labelCls}>Lot Range Start #</label>
                <input
                  type="number"
                  min={1}
                  className={`${fieldCls} font-mono tabular-nums`}
                  value={workerModal.cutter_lot_range_start}
                  onChange={(e) => setWorkerModal({ ...workerModal, cutter_lot_range_start: e.target.value })}
                  placeholder="1"
                />
              </div>
              <div>
                <label className={labelCls}>Lot Range End #</label>
                <input
                  type="number"
                  min={1}
                  className={`${fieldCls} font-mono tabular-nums`}
                  value={workerModal.cutter_lot_range_end}
                  onChange={(e) => setWorkerModal({ ...workerModal, cutter_lot_range_end: e.target.value })}
                  placeholder="100"
                />
              </div>
            </div>
          )}
          <div className="grid grid-cols-2 gap-3">
            <div><label className={labelCls}>Phone</label><input className={fieldCls} value={workerModal.phone} onChange={(e) => setWorkerModal({ ...workerModal, phone: e.target.value })} /></div>
            <div>
              <label className={labelCls}>Preferred Pay Mode</label>
              <select
                className={fieldCls}
                value={workerModal.preferred_payment_mode}
                onChange={(e) => setWorkerModal({ ...workerModal, preferred_payment_mode: e.target.value })}
              >
                <option value="">Auto (last used)</option>
                <option value="Cash">Cash</option>
                <option value="Bank">Bank</option>
                <option value="UPI">UPI</option>
              </select>
            </div>
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setWorkerModal({ ...workerModal, open: false })} className="px-3.5 py-2 text-xs bg-[#1b2029] border border-[#262d38] rounded">Cancel</button>
            <button
              type="button"
              onClick={async () => {
                try {
                  const body = {
                    code: workerModal.code,
                    name: workerModal.name,
                    primary_category: workerModal.primary_category,
                    eligible_stages: workerModal.eligible_stages,
                    phone: workerModal.phone,
                    preferred_payment_mode: workerModal.preferred_payment_mode || null,
                    cutter_lot_range_start: workerModal.cutter_lot_range_start === '' ? null : Number(workerModal.cutter_lot_range_start),
                    cutter_lot_range_end: workerModal.cutter_lot_range_end === '' ? null : Number(workerModal.cutter_lot_range_end),
                  };
                  if (workerModal.editingId) {
                    await apiRequest(`/workers/${workerModal.editingId}`, { method: 'PATCH', body });
                  } else {
                    await apiRequest('/workers', { method: 'POST', body });
                  }
                  setWorkerModal({ ...workerModal, open: false });
                  notify('success', 'Worker saved.');
                  await loadAll();
                } catch (err) {
                  notify('error', err instanceof Error ? err.message : 'Save failed');
                }
              }}
              className="px-3.5 py-2 text-xs font-medium text-white bg-[#2563eb] rounded"
            >
              Save Worker
            </button>
          </div>
        </div>
      </Modal>

      {/* QUICK VERSIONED STAGE RATE MODAL */}
      <Modal
        open={quickRateModal.open}
        onClose={() => setQuickRateModal({ ...quickRateModal, open: false })}
        title={`New Rate Version — ${quickRateModal.product_name}`}
        subtitle={`Stage: ${stageLabel(quickRateModal.stage)} · Existing Lots stay frozen.`}
        maxWidth="max-w-sm"
      >
        <div className="space-y-3">
          <div>
            <label className={labelCls}>Rate Basis</label>
            <select
              className={fieldCls}
              value={quickRateModal.rate_basis}
              onChange={(e) => setQuickRateModal({ ...quickRateModal, rate_basis: e.target.value as RateBasis })}
            >
              <option value="PER_PIECE">Per Piece</option>
              <option value="PER_DOZEN">Per Dozen</option>
              <option value="PER_LOT">Per Lot</option>
            </select>
          </div>
          <div>
            <label className={labelCls}>New Rate (₹)</label>
            <CalcNumberInput value={quickRateModal.rate} min={0.01} onChange={(v) => setQuickRateModal({ ...quickRateModal, rate: v })} />
          </div>
          {quickRateModal.stage === 'STITCHING' && (
            <div>
              <label className={labelCls}>Alteration Rate (₹)</label>
              <CalcNumberInput value={quickRateModal.alteration_rate} min={0} onChange={(v) => setQuickRateModal({ ...quickRateModal, alteration_rate: v })} />
            </div>
          )}
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setQuickRateModal({ ...quickRateModal, open: false })} className="px-3.5 py-2 text-xs bg-[#1b2029] border border-[#262d38] rounded">Cancel</button>
            <button
              type="button"
              onClick={async () => {
                try {
                  await apiRequest(`/products/${quickRateModal.product_id}/rates`, {
                    method: 'POST',
                    body: {
                      stage: quickRateModal.stage,
                      worker_category: STAGE_TO_CATEGORY[quickRateModal.stage],
                      rate_basis: quickRateModal.rate_basis,
                      rate: quickRateModal.rate,
                      alteration_rate: quickRateModal.alteration_rate,
                    },
                  });
                  setQuickRateModal({ ...quickRateModal, open: false });
                  notify('success', 'New product rate version saved.');
                  await loadAll();
                } catch (err) {
                  notify('error', err instanceof Error ? err.message : 'Save failed');
                }
              }}
              className="px-3.5 py-2 text-xs font-medium text-white bg-[#2563eb] rounded"
            >
              Save Version
            </button>
          </div>
        </div>
      </Modal>

      {/* REASON MASTER MODAL */}
      <Modal open={reasonForm.open} onClose={() => setReasonForm({ ...reasonForm, open: false })} title={reasonForm.editingId ? 'Edit Reason Master' : 'New Reason Master'} maxWidth="max-w-md">
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className={labelCls}>Reason Type</label>
              <select
                disabled={Boolean(reasonForm.editingId)}
                className={fieldCls}
                value={reasonForm.reason_type}
                onChange={(e) => setReasonForm({ ...reasonForm, reason_type: e.target.value as typeof reasonForm.reason_type })}
              >
                <option value="ALTERATION">ALTERATION</option>
                <option value="DEFECT">DEFECT</option>
                <option value="HOLD_RELEASE">HOLD_RELEASE</option>
                <option value="ADJUSTMENT">ADJUSTMENT</option>
              </select>
            </div>
            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="text-[11px] text-[#9aa5b4]">Code *</label>
                {!reasonForm.editingId && (
                  <button
                    type="button"
                    onClick={() =>
                      setReasonForm((prev) => ({
                        ...prev,
                        code: suggestReasonCode(prev.reason_type, prev.name, reasons.map((r) => r.code)),
                      }))
                    }
                    className="text-[10px] font-mono text-[#93c5fd] hover:underline"
                  >
                    Suggest
                  </button>
                )}
              </div>
              <input
                disabled={Boolean(reasonForm.editingId)}
                className={`${fieldCls} font-mono`}
                value={reasonForm.code}
                onChange={(e) => setReasonForm({ ...reasonForm, code: e.target.value.toUpperCase() })}
                placeholder="ALT-SEAM"
              />
            </div>
          </div>
          <div><label className={labelCls}>Reason Name *</label><input className={fieldCls} value={reasonForm.name} onChange={(e) => setReasonForm({ ...reasonForm, name: e.target.value })} /></div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className={labelCls}>Penalty Mode</label>
              <select className={fieldCls} value={reasonForm.penalty_mode} onChange={(e) => setReasonForm({ ...reasonForm, penalty_mode: e.target.value as typeof reasonForm.penalty_mode })}>
                <option value="NONE">NONE</option>
                <option value="FIXED">FIXED</option>
                <option value="PER_PIECE">PER_PIECE</option>
              </select>
            </div>
            <div>
              <label className={labelCls}>Penalty Amount (₹)</label>
              <CalcNumberInput value={reasonForm.penalty_amount} min={0} onChange={(v) => setReasonForm({ ...reasonForm, penalty_amount: v })} />
            </div>
          </div>
          {reasonForm.reason_type === 'DEFECT' && (
            <div>
              <label className={labelCls}>Linked Default Penalty Rule (optional)</label>
              <select
                className={fieldCls}
                value={reasonForm.default_penalty_rule_id}
                onChange={(e) => setReasonForm({ ...reasonForm, default_penalty_rule_id: e.target.value })}
              >
                <option value="">None (use product default)</option>
                {penaltyRules
                  .filter((pr) => pr.active === 1)
                  .map((pr) => (
                    <option key={pr.penalty_rule_id} value={pr.penalty_rule_id}>
                      {pr.defect_category} — {formatCurrency(pr.penalty_amount)} ({pr.penalty_basis})
                    </option>
                  ))}
              </select>
            </div>
          )}
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setReasonForm({ ...reasonForm, open: false })} className="px-3.5 py-2 text-xs bg-[#1b2029] border border-[#262d38] rounded">Cancel</button>
            <button
              type="button"
              onClick={async () => {
                try {
                  const payload = {
                    ...reasonForm,
                    default_penalty_rule_id: reasonForm.default_penalty_rule_id || null,
                  };
                  if (reasonForm.editingId) {
                    await apiRequest(`/reasons/${reasonForm.editingId}`, { method: 'PATCH', body: payload });
                  } else {
                    await apiRequest('/reasons', { method: 'POST', body: payload });
                  }
                  setReasonForm({ ...reasonForm, open: false });
                  notify('success', 'Reason master saved.');
                  await loadAll();
                } catch (err) {
                  notify('error', err instanceof Error ? err.message : 'Save failed');
                }
              }}
              className="px-3.5 py-2 text-xs font-medium text-white bg-[#2563eb] rounded"
            >
              Save
            </button>
          </div>
        </div>
      </Modal>

      {/* DEFECT PENALTY RULE MODAL */}
      <Modal open={penaltyForm.open} onClose={() => setPenaltyForm({ ...penaltyForm, open: false })} title={penaltyForm.editingId ? 'Edit Defect Penalty Rule' : 'New Defect Penalty Rule'} maxWidth="max-w-md">
        <div className="space-y-3">
          <div>
            <label className={labelCls}>Defect Category *</label>
            <input className={fieldCls} value={penaltyForm.defect_category} onChange={(e) => setPenaltyForm({ ...penaltyForm, defect_category: e.target.value })} placeholder="e.g. Torn Fabric / Unrepairable" />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className={labelCls}>Product (optional)</label>
              <select className={fieldCls} value={penaltyForm.product_id} onChange={(e) => setPenaltyForm({ ...penaltyForm, product_id: e.target.value })}>
                <option value="">All Products</option>
                {products.map((p) => (
                  <option key={p.product_id} value={p.product_id}>{p.name}</option>
                ))}
              </select>
            </div>
            <div>
              <label className={labelCls}>Stage (optional)</label>
              <select className={fieldCls} value={penaltyForm.stage} onChange={(e) => setPenaltyForm({ ...penaltyForm, stage: e.target.value })}>
                <option value="">All Stages</option>
                <option value="CUTTING">Cutting</option>
                <option value="PRINTING">Printing</option>
                <option value="STITCHING">Stitching</option>
                <option value="PACKING">Packing</option>
              </select>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className={labelCls}>Basis</label>
              <select className={fieldCls} value={penaltyForm.penalty_basis} onChange={(e) => setPenaltyForm({ ...penaltyForm, penalty_basis: e.target.value as 'FIXED' | 'PER_PIECE' })}>
                <option value="PER_PIECE">Per Piece</option>
                <option value="FIXED">Fixed</option>
              </select>
            </div>
            <div>
              <label className={labelCls}>Penalty Amount (₹)</label>
              <CalcNumberInput value={penaltyForm.penalty_amount} min={0} onChange={(v) => setPenaltyForm({ ...penaltyForm, penalty_amount: v })} />
            </div>
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setPenaltyForm({ ...penaltyForm, open: false })} className="px-3.5 py-2 text-xs bg-[#1b2029] border border-[#262d38] rounded">Cancel</button>
            <button
              type="button"
              onClick={async () => {
                try {
                  const body = {
                    product_id: penaltyForm.product_id || null,
                    stage: penaltyForm.stage || null,
                    defect_category: penaltyForm.defect_category,
                    penalty_basis: penaltyForm.penalty_basis,
                    penalty_amount: penaltyForm.penalty_amount,
                  };
                  if (penaltyForm.editingId) {
                    await apiRequest(`/defect-penalty-rules/${penaltyForm.editingId}`, { method: 'PATCH', body });
                  } else {
                    await apiRequest('/defect-penalty-rules', { method: 'POST', body });
                  }
                  setPenaltyForm({ ...penaltyForm, open: false });
                  notify('success', 'Defect penalty rule saved.');
                  await loadAll();
                } catch (err) {
                  notify('error', err instanceof Error ? err.message : 'Save failed');
                }
              }}
              className="px-3.5 py-2 text-xs font-medium text-white bg-[#2563eb] rounded"
            >
              Save
            </button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
