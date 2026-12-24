import Decimal from 'decimal.js';
import type { LotSnapshotMeta, SnapshotRateItem } from '../../db/schema.ts';
import type { ProductionStage, ProductWorkflow, RateBasis, RatePricingMode, WorkerCategory } from '../../types.ts';

Decimal.set({ precision: 20, rounding: Decimal.ROUND_HALF_UP });

export function dec(v: string | number | Decimal | null | undefined): Decimal {
  if (v === null || v === undefined || v === '') return new Decimal(0);
  return new Decimal(v);
}

export function round2(v: Decimal.Value): number {
  return Number(new Decimal(v).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2));
}

export function round4(v: Decimal.Value): number {
  return Number(new Decimal(v).toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4));
}

export function str2(v: Decimal.Value): string {
  return new Decimal(v).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
}

export function str4(v: Decimal.Value): string {
  return new Decimal(v).toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);
}

export const STAGE_CATEGORY_MAP: Record<ProductionStage, WorkerCategory> = {
  CUTTING: 'CUTTER',
  PRINTING: 'PRINTING_WORKER',
  STITCHING: 'STITCHER',
  PACKING: 'PACKER',
};

export function convertRateBasis(amount: Decimal.Value, fromBasis: RateBasis, toBasis: RateBasis): Decimal {
  const val = new Decimal(amount || 0);
  if (fromBasis === toBasis) return val.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
  if (fromBasis === 'PER_LOT' || toBasis === 'PER_LOT') {
    throw new Error('INCOMPATIBLE_RATE_BASIS: PER_LOT cannot be converted with PER_PIECE or PER_DOZEN');
  }
  if (fromBasis === 'PER_DOZEN' && toBasis === 'PER_PIECE') {
    return val.div(12).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
  }
  if (fromBasis === 'PER_PIECE' && toBasis === 'PER_DOZEN') {
    return val.mul(12).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
  }
  return val.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
}

export function calculateStageWage(qty: number, rate: Decimal.Value, basis: RateBasis): number {
  const q = new Decimal(Math.max(0, qty));
  const r = new Decimal(rate || 0);
  if (r.lte(0)) return 0;
  if (q.lte(0) && basis !== 'PER_LOT') return 0;
  if (basis === 'PER_PIECE') return round2(q.mul(r));
  if (basis === 'PER_DOZEN') return round2(q.div(12).mul(r));
  return round2(r);
}

export function getProductOrderedSizes(product: {
  sizeMode?: string | null;
  size_mode?: string | null;
  customSizes?: string[] | null;
  custom_sizes?: string[] | null;
  sizes?: string[] | null;
}): string[] {
  const mode = product.sizeMode ?? product.size_mode;
  const custom = product.customSizes ?? product.custom_sizes;
  const base = product.sizes;
  const chosen = mode === 'CUSTOM' && Array.isArray(custom) && custom.length > 0 ? custom : Array.isArray(base) ? base : [];
  return Array.from(new Set(chosen.map((s) => String(s).trim()).filter(Boolean)));
}

export interface GroupRateLike {
  id: string;
  stage: ProductionStage;
  workerCategory: WorkerCategory;
  rateBasis: RateBasis;
  rate: string | number;
  alterationRate: string | number;
}

export interface ProductRateLike {
  id: string;
  stage: ProductionStage;
  workerCategory: WorkerCategory;
  workerId: string | null;
  sizeCode: string | null;
  pricingMode: RatePricingMode;
  rateBasis: RateBasis;
  rate: string | number;
  deltaAmount: string | number;
  deltaBasis: RateBasis | null;
  overrideReason: string;
  alterationRate: string | number;
}

export interface ResolvedStageRateResult {
  rate_id: string;
  rate: number;
  rate_basis: RateBasis;
  rate_per_dozen: number;
  rate_per_piece: number;
  alteration_rate: number;
  source: 'WORKER_SIZE' | 'WORKER' | 'SIZE' | 'PRODUCT' | 'GROUP_DEFAULT';
  source_label: 'Worker Override' | 'Fixed' | 'Group' | string;
  pricing_mode: RatePricingMode;
  delta_amount: number;
  override_reason: string;
  explain: string;
}

export function resolveEffectiveStageRate(params: {
  stage: ProductionStage;
  groupName?: string | null;
  groupRates: GroupRateLike[];
  productRates: ProductRateLike[];
  workerCategory?: WorkerCategory;
  workerId?: string | null;
  sizeCode?: string | null;
}): ResolvedStageRateResult {
  const size = params.sizeCode && params.sizeCode !== 'ALL' ? params.sizeCode : null;
  const groupLabel = params.groupName || 'Product Group';
  const groupRate = params.groupRates.find((r) => r.stage === params.stage);
  const candidates = params.productRates.filter((r) => r.stage === params.stage);

  const match =
    (params.workerId && size && candidates.find((c) => c.workerId === params.workerId && c.sizeCode === size)) ||
    (params.workerId && candidates.find((c) => c.workerId === params.workerId && !c.sizeCode)) ||
    (size &&
      candidates.find(
        (c) =>
          !c.workerId &&
          c.sizeCode === size &&
          (!params.workerCategory || c.workerCategory === params.workerCategory)
      )) ||
    (params.workerCategory &&
      candidates.find((c) => !c.workerId && c.workerCategory === params.workerCategory && !c.sizeCode)) ||
    candidates.find((c) => !c.workerId && !c.sizeCode);

  const computePair = (rateVal: Decimal, basis: RateBasis) => {
    if (basis === 'PER_LOT') return { perDoz: 0, perPc: 0 };
    const perDoz = basis === 'PER_DOZEN' ? round4(rateVal) : round4(rateVal.mul(12));
    const perPc = basis === 'PER_PIECE' ? round4(rateVal) : round4(rateVal.div(12));
    return { perDoz, perPc };
  };

  if (!match) {
    if (groupRate && dec(groupRate.rate).gt(0)) {
      const rateDec = dec(groupRate.rate);
      const { perDoz, perPc } = computePair(rateDec, groupRate.rateBasis);
      const rateNum = round4(rateDec);
      return {
        rate_id: groupRate.id,
        rate: rateNum,
        rate_basis: groupRate.rateBasis,
        rate_per_dozen: perDoz,
        rate_per_piece: perPc,
        alteration_rate: round4(groupRate.alterationRate),
        source: 'GROUP_DEFAULT',
        source_label: 'Group',
        pricing_mode: 'INHERIT_GROUP',
        delta_amount: 0,
        override_reason: '',
        explain: `${groupLabel} Base (₹${rateNum}/${groupRate.rateBasis === 'PER_DOZEN' ? 'doz' : groupRate.rateBasis === 'PER_PIECE' ? 'pc' : 'lot'})`,
      };
    }
    throw new Error(`RATE_NOT_CONFIGURED: No rate configured for stage ${params.stage}`);
  }

  const isWorkerOrSize = Boolean(match.workerId || match.sizeCode);
  const mode: RatePricingMode = isWorkerOrSize ? 'FIXED_OVERRIDE' : match.pricingMode || 'INHERIT_GROUP';

  if (mode === 'INHERIT_GROUP' && !isWorkerOrSize) {
    if (!groupRate || dec(groupRate.rate).lte(0)) {
      throw new Error(`GROUP_BASE_RATE_MISSING: Product inherits ${params.stage} from ${groupLabel}, but group base rate is not configured`);
    }
    const rateDec = dec(groupRate.rate);
    const { perDoz, perPc } = computePair(rateDec, groupRate.rateBasis);
    const rateNum = round4(rateDec);
    const altRate = dec(match.alterationRate).gt(0) ? round4(match.alterationRate) : round4(groupRate.alterationRate);
    return {
      rate_id: match.id,
      rate: rateNum,
      rate_basis: groupRate.rateBasis,
      rate_per_dozen: perDoz,
      rate_per_piece: perPc,
      alteration_rate: altRate,
      source: 'GROUP_DEFAULT',
      source_label: 'Group',
      pricing_mode: 'INHERIT_GROUP',
      delta_amount: 0,
      override_reason: match.overrideReason || '',
      explain: `${groupLabel} Base (₹${rateNum}/${groupRate.rateBasis === 'PER_DOZEN' ? 'doz' : 'pc'})`,
    };
  }

  if (mode === 'GROUP_DELTA' && !isWorkerOrSize) {
    if (!groupRate || dec(groupRate.rate).lte(0)) {
      throw new Error(`GROUP_BASE_RATE_MISSING: ${params.stage} uses Group Delta, but ${groupLabel} has no active base rate`);
    }
    const deltaBasis = match.deltaBasis || groupRate.rateBasis;
    const convDelta = convertRateBasis(match.deltaAmount, deltaBasis, groupRate.rateBasis);
    const effDec = dec(groupRate.rate).plus(convDelta);
    if (effDec.lte(0)) {
      throw new Error(`RATE_NOT_CONFIGURED: Group base + delta resolved to <= 0 for ${params.stage}`);
    }
    const { perDoz, perPc } = computePair(effDec, groupRate.rateBasis);
    const effNum = round4(effDec);
    const convDeltaNum = round2(convDelta);
    const sign = convDeltaNum >= 0 ? '+' : '';
    const unitTag = groupRate.rateBasis === 'PER_DOZEN' ? 'doz' : 'pc';
    const altRate = dec(match.alterationRate).gt(0) ? round4(match.alterationRate) : round4(groupRate.alterationRate);
    return {
      rate_id: match.id,
      rate: effNum,
      rate_basis: groupRate.rateBasis,
      rate_per_dozen: perDoz,
      rate_per_piece: perPc,
      alteration_rate: altRate,
      source: 'PRODUCT',
      source_label: `Group ${sign}₹${convDeltaNum}/${unitTag}`,
      pricing_mode: 'GROUP_DELTA',
      delta_amount: convDeltaNum,
      override_reason: match.overrideReason || '',
      explain: `${groupLabel} ₹${round2(groupRate.rate)}/${unitTag} ${sign}₹${convDeltaNum}/${unitTag} = ₹${effNum}/${unitTag}`,
    };
  }

  const fixedDec = dec(match.rate);
  if (fixedDec.lte(0)) {
    throw new Error(`RATE_NOT_CONFIGURED: Fixed rate for ${params.stage} must be > 0`);
  }
  const { perDoz, perPc } = computePair(fixedDec, match.rateBasis);
  const fixedNum = round4(fixedDec);
  const source: ResolvedStageRateResult['source'] =
    match.workerId && match.sizeCode ? 'WORKER_SIZE' : match.workerId ? 'WORKER' : match.sizeCode ? 'SIZE' : 'PRODUCT';

  return {
    rate_id: match.id,
    rate: fixedNum,
    rate_basis: match.rateBasis,
    rate_per_dozen: perDoz,
    rate_per_piece: perPc,
    alteration_rate: round4(match.alterationRate),
    source,
    source_label: match.workerId ? 'Worker Override' : 'Fixed',
    pricing_mode: 'FIXED_OVERRIDE',
    delta_amount: 0,
    override_reason: match.overrideReason || '',
    explain:
      source === 'WORKER_SIZE' || source === 'WORKER'
        ? `Worker Override (₹${fixedNum}/${match.rateBasis === 'PER_DOZEN' ? 'doz' : match.rateBasis === 'PER_PIECE' ? 'pc' : 'lot'})`
        : `Product Fixed Override (₹${fixedNum}/${match.rateBasis === 'PER_DOZEN' ? 'doz' : match.rateBasis === 'PER_PIECE' ? 'pc' : 'lot'})`,
  };
}

export function buildLotSnapshot(params: {
  product: {
    id: string;
    productGroupId: string | null;
    sizeMode: string;
    sizeGroupName: string;
    customSizes: string[];
    sizes: string[];
    workflow: ProductWorkflow;
    altHoldEnabled: boolean;
    altHoldQtyCap: number | null;
  };
  groupName: string | null;
  groupRates: GroupRateLike[];
  productRates: ProductRateLike[];
}): { snapshotRates: SnapshotRateItem[]; snapshotMeta: LotSnapshotMeta } {
  const orderedSizes = getProductOrderedSizes(params.product);
  const requiredStages: ProductionStage[] = params.product.workflow.PRINTING
    ? ['CUTTING', 'PRINTING', 'STITCHING', 'PACKING']
    : ['CUTTING', 'STITCHING', 'PACKING'];

  const snapshotRates: SnapshotRateItem[] = [];

  for (const st of requiredStages) {
    const baseResolved = resolveEffectiveStageRate({
      stage: st,
      groupName: params.groupName,
      groupRates: params.groupRates,
      productRates: params.productRates,
      workerCategory: STAGE_CATEGORY_MAP[st],
    });
    snapshotRates.push({
      rate_id: baseResolved.rate_id,
      stage: st,
      worker_category: STAGE_CATEGORY_MAP[st],
      worker_id: null,
      size_code: null,
      pricing_mode: baseResolved.pricing_mode,
      rate_basis: baseResolved.rate_basis,
      rate: baseResolved.rate,
      rate_per_dozen: baseResolved.rate_per_dozen,
      rate_per_piece: baseResolved.rate_per_piece,
      delta_amount: baseResolved.delta_amount,
      alteration_rate: baseResolved.alteration_rate,
      override_reason: baseResolved.override_reason,
      explain: baseResolved.explain,
    });

    // Also snapshot any worker/size overrides for this stage
    const specificOverrides = params.productRates.filter((r) => r.stage === st && (r.workerId || r.sizeCode));
    for (const ov of specificOverrides) {
      const ovResolved = resolveEffectiveStageRate({
        stage: st,
        groupName: params.groupName,
        groupRates: params.groupRates,
        productRates: params.productRates,
        workerCategory: ov.workerCategory,
        workerId: ov.workerId,
        sizeCode: ov.sizeCode,
      });
      snapshotRates.push({
        rate_id: ovResolved.rate_id,
        stage: st,
        worker_category: ov.workerCategory,
        worker_id: ov.workerId,
        size_code: ov.sizeCode,
        pricing_mode: ovResolved.pricing_mode,
        rate_basis: ovResolved.rate_basis,
        rate: ovResolved.rate,
        rate_per_dozen: ovResolved.rate_per_dozen,
        rate_per_piece: ovResolved.rate_per_piece,
        delta_amount: ovResolved.delta_amount,
        alteration_rate: ovResolved.alteration_rate,
        override_reason: ovResolved.override_reason,
        explain: ovResolved.explain,
      });
    }
  }

  return {
    snapshotRates,
    snapshotMeta: {
      product_group_id: params.product.productGroupId,
      product_group_name: params.groupName,
      size_mode: params.product.sizeMode === 'CUSTOM' ? 'CUSTOM' : 'SIZE_GROUP',
      size_group_name: params.product.sizeMode === 'CUSTOM' ? 'Custom Sizes' : params.product.sizeGroupName,
      ordered_sizes: orderedSizes,
      printing_applicable: Boolean(params.product.workflow.PRINTING),
      workflow: { ...params.product.workflow, CUTTING: true, STITCHING: true, PACKING: true },
      alteration_hold_enabled: params.product.altHoldEnabled,
      alteration_hold_qty_cap: params.product.altHoldQtyCap,
      captured_at: new Date().toISOString(),
    },
  };
}

export function resolveRateFromLotSnapshot(
  snapshotRates: SnapshotRateItem[],
  params: { stage: ProductionStage; workerId?: string | null; sizeCode?: string | null }
): SnapshotRateItem {
  const size = params.sizeCode && params.sizeCode !== 'ALL' ? params.sizeCode : null;
  const candidates = snapshotRates.filter((r) => r.stage === params.stage);
  const match =
    (params.workerId && size && candidates.find((c) => c.worker_id === params.workerId && c.size_code === size)) ||
    (params.workerId && candidates.find((c) => c.worker_id === params.workerId && !c.size_code)) ||
    (size && candidates.find((c) => !c.worker_id && c.size_code === size)) ||
    candidates.find((c) => !c.worker_id && !c.size_code);

  if (!match || match.rate <= 0) {
    throw new Error(
      `RATE_NOT_CONFIGURED: Frozen Lot snapshot has no base rate for ${params.stage}${size ? ` (size ${size})` : ''}. Configure a stage base rate before logging output.`
    );
  }
  return match;
}

/**
 * Returns strictly the stage-level base snapshot row (never a worker- or size-specific private override).
 * Used when snapshotting alteration rework rates so one worker's custom rate never leaks to another.
 */
export function resolveBaseStageRateFromSnapshot(
  snapshotRates: SnapshotRateItem[],
  stage: ProductionStage
): SnapshotRateItem | null {
  return snapshotRates.find((r) => r.stage === stage && !r.worker_id && !r.size_code) ?? null;
}

export interface StageFlowWarning {
  code: 'STAGE_ORDER_WARNING' | 'SIZE_QTY_EXCEEDED';
  message: string;
  upstream_stage?: ProductionStage;
  upstream_qty?: number;
  resulting_stage_qty?: number;
  size_code?: string;
  size_planned_qty?: number;
  resulting_size_qty?: number;
}

/**
 * Evaluates soft-guard production flow warnings (upstream stage order and per-size planned quantity caps).
 * Designed for "warn with supervisor override allowed" floor rules.
 */
export function evaluateStageFlowWarnings(params: {
  stage: ProductionStage;
  qty: number;
  sizeCode: string;
  workflow: Partial<ProductWorkflow> | null | undefined;
  lotSizes: Record<string, number> | null | undefined;
  existingStageTotals: Partial<Record<ProductionStage, number>>;
  existingSizeStageQty: number;
}): StageFlowWarning[] {
  const warnings: StageFlowWarning[] = [];
  const wf = params.workflow ?? { CUTTING: true, PRINTING: true, STITCHING: true, PACKING: true };
  const orderedStages: ProductionStage[] = (['CUTTING', 'PRINTING', 'STITCHING', 'PACKING'] as ProductionStage[]).filter(
    (s) => s !== 'PRINTING' || wf.PRINTING !== false
  );

  const currentIdx = orderedStages.indexOf(params.stage);
  const resultingStageQty = (params.existingStageTotals[params.stage] ?? 0) + params.qty;

  if (currentIdx > 0) {
    const upstreamStage = orderedStages[currentIdx - 1];
    const upstreamQty = params.existingStageTotals[upstreamStage] ?? 0;
    if (resultingStageQty > upstreamQty) {
      warnings.push({
        code: 'STAGE_ORDER_WARNING',
        message: `${params.stage} total (${resultingStageQty} pcs) exceeds ${upstreamStage} output (${upstreamQty} pcs). Supervisor override required to proceed.`,
        upstream_stage: upstreamStage,
        upstream_qty: upstreamQty,
        resulting_stage_qty: resultingStageQty,
      });
    }
  }

  const size = params.sizeCode && params.sizeCode !== 'ALL' ? params.sizeCode : null;
  if (size && params.lotSizes && Object.prototype.hasOwnProperty.call(params.lotSizes, size)) {
    const sizePlanned = Number(params.lotSizes[size] ?? 0);
    const resultingSizeQty = params.existingSizeStageQty + params.qty;
    if (sizePlanned >= 0 && resultingSizeQty > sizePlanned) {
      warnings.push({
        code: 'SIZE_QTY_EXCEEDED',
        message: `Size ${size} total at ${params.stage} (${resultingSizeQty} pcs) exceeds planned size quantity (${sizePlanned} pcs). Supervisor override required.`,
        size_code: size,
        size_planned_qty: sizePlanned,
        resulting_size_qty: resultingSizeQty,
      });
    }
  }

  return warnings;
}

export interface CappedPenaltyResult {
  requestedPenalty: number;
  actualDeducted: number;
  nextPenaltyTotal: number;
  nextNetAmount: number;
  attributionStatus: 'NO_PENALTY' | 'APPLIED' | 'CAPPED_AT_UNPAID' | 'UNATTRIBUTED';
}

/**
 * Computes a safe defect penalty deduction against a ledger row so Net Amount never drops below Paid Amount,
 * preserving the invariant: Net = Held + Payable + Paid.
 */
export function computeCappedPenaltyDeduction(params: {
  requestedPenalty: string | number | Decimal;
  hasTargetLedgerRow: boolean;
  grossAmount?: string | number | Decimal;
  currentPenalty?: string | number | Decimal;
  paidAmount?: string | number | Decimal;
}): CappedPenaltyResult {
  const reqDec = dec(params.requestedPenalty).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  if (reqDec.lte(0)) {
    return {
      requestedPenalty: 0,
      actualDeducted: 0,
      nextPenaltyTotal: round2(params.currentPenalty ?? 0),
      nextNetAmount: round2(Decimal.max(0, dec(params.grossAmount ?? 0).minus(dec(params.currentPenalty ?? 0)))),
      attributionStatus: 'NO_PENALTY',
    };
  }
  if (!params.hasTargetLedgerRow) {
    return {
      requestedPenalty: round2(reqDec),
      actualDeducted: 0,
      nextPenaltyTotal: 0,
      nextNetAmount: 0,
      attributionStatus: 'UNATTRIBUTED',
    };
  }

  const grossDec = dec(params.grossAmount ?? 0).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const curPenDec = dec(params.currentPenalty ?? 0).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const paidDec = dec(params.paidAmount ?? 0).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const currentNetDec = Decimal.max(0, grossDec.minus(curPenDec)).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const maxDeductible = Decimal.max(0, currentNetDec.minus(paidDec)).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const actualDed = Decimal.min(reqDec, maxDeductible).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const nextPen = curPenDec.plus(actualDed).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const nextNet = Decimal.max(paidDec, grossDec.minus(nextPen)).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

  return {
    requestedPenalty: round2(reqDec),
    actualDeducted: round2(actualDed),
    nextPenaltyTotal: round2(nextPen),
    nextNetAmount: round2(nextNet),
    attributionStatus: actualDed.lt(reqDec) ? 'CAPPED_AT_UNPAID' : 'APPLIED',
  };
}

