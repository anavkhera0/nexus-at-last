import Decimal from 'decimal.js';
import { findMatchingCutter } from './validation';
import type { DefectPenaltyRule, ProductionStage, ReasonMaster } from '../types';

export interface AutofillCutterInput {
  worker_id: string;
  code: string;
  name: string;
  primary_category: string;
  cutter_lot_range_start: number | null;
  cutter_lot_range_end: number | null;
  active: number;
}

export interface CutterSuggestion<T extends AutofillCutterInput> {
  cutter: T | null;
  source: 'LOT_RANGE' | 'PRODUCT_DEFAULT' | 'RECENT' | 'FALLBACK' | 'NONE';
  hint: string;
}

export function resolveSuggestedCutter<T extends AutofillCutterInput>(params: {
  lotNumber: string;
  cutters: T[];
  productDefaultCutterId?: string | null;
  recentCutterIds?: string[];
}): CutterSuggestion<T> {
  const active = params.cutters.filter((c) => c.active === 1 && c.primary_category === 'CUTTER');
  if (active.length === 0) {
    return { cutter: null, source: 'NONE', hint: 'No active cutters configured' };
  }

  const rangeMatch = findMatchingCutter(params.lotNumber, active);
  if (rangeMatch) {
    return {
      cutter: rangeMatch,
      source: 'LOT_RANGE',
      hint: `From lot range ${rangeMatch.cutter_lot_range_start}–${rangeMatch.cutter_lot_range_end} · Editable`,
    };
  }

  if (params.productDefaultCutterId) {
    const def = active.find((c) => c.worker_id === params.productDefaultCutterId);
    if (def) {
      return {
        cutter: def,
        source: 'PRODUCT_DEFAULT',
        hint: 'From product default · Editable',
      };
    }
  }

  for (const rid of params.recentCutterIds ?? []) {
    const recent = active.find((c) => c.worker_id === rid);
    if (recent) {
      return {
        cutter: recent,
        source: 'RECENT',
        hint: 'Last used cutter · Editable',
      };
    }
  }

  return {
    cutter: active[0],
    source: 'FALLBACK',
    hint: 'First active cutter · Editable',
  };
}

export interface StageAssignmentLite {
  stage: string;
  size_code: string;
  assigned_qty: number;
  status: string;
}

export function computeRemainingStageQty(
  plannedQty: number,
  assignments: StageAssignmentLite[],
  stage: ProductionStage
): { loggedQty: number; remainingQty: number } {
  const logged = assignments
    .filter((a) => a.status !== 'REVERSED' && a.stage === stage)
    .reduce((sum, a) => sum + Math.max(0, Number(a.assigned_qty || 0)), 0);
  const remaining = Math.max(0, Math.floor(Number(plannedQty || 0)) - logged);
  return { loggedQty: logged, remainingQty: remaining };
}

export function suggestOpenSize(
  sizesQty: Record<string, number>,
  assignments: StageAssignmentLite[],
  stage: ProductionStage
): { sizeCode: string; hint: string; remainingBySize: Record<string, number> } {
  const entries = Object.entries(sizesQty || {}).filter(([, qty]) => Number(qty) > 0);
  if (entries.length === 0) {
    return { sizeCode: 'ALL', hint: 'Lot-wide entry', remainingBySize: {} };
  }

  const usedBySize: Record<string, number> = {};
  let hasLotWide = false;
  for (const a of assignments) {
    if (a.status === 'REVERSED' || a.stage !== stage) continue;
    if (!a.size_code || a.size_code === 'ALL') {
      hasLotWide = true;
    } else {
      usedBySize[a.size_code] = (usedBySize[a.size_code] || 0) + Number(a.assigned_qty || 0);
    }
  }

  const remainingBySize: Record<string, number> = {};
  const openSizes: string[] = [];
  for (const [sz, qty] of entries) {
    const rem = Math.max(0, Number(qty) - (usedBySize[sz] || 0));
    remainingBySize[sz] = rem;
    if (rem > 0) openSizes.push(sz);
  }

  if (!hasLotWide && openSizes.length === 1) {
    return {
      sizeCode: openSizes[0],
      hint: `Only open size (${remainingBySize[openSizes[0]]} pcs left) · Editable`,
      remainingBySize,
    };
  }

  return {
    sizeCode: 'ALL',
    hint: openSizes.length > 0 ? `${openSizes.length} sizes open` : 'All sizes logged',
    remainingBySize,
  };
}

export function computeProportionalStitcherSplits(
  stitchers: Array<{ worker_id: string; qty: number }>,
  alterationQty: number
): Record<string, number> {
  const target = Math.max(0, Math.floor(Number(alterationQty || 0)));
  const result: Record<string, number> = {};
  if (stitchers.length === 0) return result;
  for (const s of stitchers) result[s.worker_id] = 0;
  if (target === 0) return result;

  const totalWeight = stitchers.reduce((sum, s) => sum + Math.max(0, Number(s.qty || 0)), 0);
  const effectiveWeights = stitchers.map((s) => (totalWeight > 0 ? Math.max(0, Number(s.qty || 0)) : 1));
  const denom = effectiveWeights.reduce((a, b) => a + b, 0);

  const shares = stitchers.map((s, idx) => {
    const exact = (target * effectiveWeights[idx]) / denom;
    const floorVal = Math.floor(exact);
    return { id: s.worker_id, floorVal, rem: exact - floorVal };
  });

  let remainder = target - shares.reduce((sum, sh) => sum + sh.floorVal, 0);
  const order = [...shares].sort((a, b) => b.rem - a.rem || a.id.localeCompare(b.id));
  for (let i = 0; i < order.length && remainder > 0; i += 1) {
    order[i].floorVal += 1;
    remainder -= 1;
  }

  for (const sh of shares) {
    result[sh.id] = sh.floorVal;
  }
  return result;
}

export function resolveDefectPenaltyPreview(params: {
  defectiveQty: number;
  defectReasonName: string;
  selectedRuleId: string;
  productDefaultRuleId?: string | null;
  reasons: ReasonMaster[];
  penaltyRules: DefectPenaltyRule[];
}): {
  rule: DefectPenaltyRule | null;
  source: 'MANUAL' | 'REASON_DEFAULT' | 'PRODUCT_DEFAULT' | 'CATEGORY_MATCH' | 'NONE';
  hint: string;
  estimatedAmount: number;
} {
  const qty = Math.max(0, Math.floor(Number(params.defectiveQty || 0)));
  const activeRules = params.penaltyRules.filter((r) => r.active === 1);

  const calc = (rule: DefectPenaltyRule | null): number => {
    if (!rule || qty === 0) return 0;
    const amt = new Decimal(rule.penalty_amount || 0);
    if (rule.penalty_basis === 'FIXED') {
      return amt.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber();
    }
    return amt.mul(qty).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber();
  };

  if (params.selectedRuleId) {
    const manual = activeRules.find((r) => r.penalty_rule_id === params.selectedRuleId) ?? null;
    return {
      rule: manual,
      source: manual ? 'MANUAL' : 'NONE',
      hint: manual ? 'Selected penalty rule' : 'No active rule',
      estimatedAmount: calc(manual),
    };
  }

  if (params.defectReasonName) {
    const matchedReason = params.reasons.find(
      (r) => r.active === 1 && r.name.trim().toLowerCase() === params.defectReasonName.trim().toLowerCase()
    );
    if (matchedReason?.default_penalty_rule_id) {
      const rule = activeRules.find((r) => r.penalty_rule_id === matchedReason.default_penalty_rule_id);
      if (rule) {
        return {
          rule,
          source: 'REASON_DEFAULT',
          hint: `From reason "${matchedReason.name}" · Editable`,
          estimatedAmount: calc(rule),
        };
      }
    }
    const byCat = activeRules.find(
      (r) => r.defect_category.trim().toLowerCase() === params.defectReasonName.trim().toLowerCase()
    );
    if (byCat) {
      return {
        rule: byCat,
        source: 'CATEGORY_MATCH',
        hint: `Matched defect category · Editable`,
        estimatedAmount: calc(byCat),
      };
    }
  }

  if (params.productDefaultRuleId) {
    const prodRule = activeRules.find((r) => r.penalty_rule_id === params.productDefaultRuleId);
    if (prodRule) {
      return {
        rule: prodRule,
        source: 'PRODUCT_DEFAULT',
        hint: 'From product default · Editable',
        estimatedAmount: calc(prodRule),
      };
    }
  }

  return { rule: null, source: 'NONE', hint: 'No automatic penalty rule linked', estimatedAmount: 0 };
}

export function computePayrollSuggestions(params: {
  payableTotal: number;
  advanceBalance: number;
  maxRecoveryPct: number;
}): {
  fullCashOnly: { cash: number; recovery: number };
  fullWithMaxRecovery: { cash: number; recovery: number };
  maxAllowedRecovery: number;
} {
  const payable = Decimal.max(0, new Decimal(params.payableTotal || 0)).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const advance = Decimal.max(0, new Decimal(params.advanceBalance || 0)).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const pct = Decimal.min(100, Decimal.max(0, new Decimal(params.maxRecoveryPct ?? 50)));

  const capOnPayable = payable.mul(pct).div(100).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const maxRec = Decimal.min(advance, capOnPayable).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const netCash = Decimal.max(0, payable.minus(maxRec)).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

  return {
    fullCashOnly: { cash: payable.toNumber(), recovery: 0 },
    fullWithMaxRecovery: { cash: netCash.toNumber(), recovery: maxRec.toNumber() },
    maxAllowedRecovery: maxRec.toNumber(),
  };
}

export function resolvePreferredPaymentMode(params: {
  workerPreferredMode?: string | null;
  lastUsedMode?: string | null;
  availableModes: string[];
}): { mode: string; source: 'WORKER_DEFAULT' | 'LAST_USED' | 'COMPANY_DEFAULT' } {
  const modes = params.availableModes.length > 0 ? params.availableModes : ['Cash'];
  if (params.workerPreferredMode && modes.includes(params.workerPreferredMode)) {
    return { mode: params.workerPreferredMode, source: 'WORKER_DEFAULT' };
  }
  if (params.lastUsedMode && modes.includes(params.lastUsedMode)) {
    return { mode: params.lastUsedMode, source: 'LAST_USED' };
  }
  return { mode: modes[0], source: 'COMPANY_DEFAULT' };
}

function slugWords(raw: string): string[] {
  return raw
    .toUpperCase()
    .replace(/[^A-Z0-9\s]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

function ensureUniqueCode(base: string, existingCodes: string[]): string {
  const taken = new Set(existingCodes.map((c) => c.trim().toUpperCase()).filter(Boolean));
  const cleanBase = base.trim().toUpperCase();
  if (!taken.has(cleanBase)) return cleanBase;
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${cleanBase}-${String(i).padStart(2, '0')}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${cleanBase}-${Date.now().toString().slice(-4)}`;
}

export function suggestSkuFromName(name: string, existingSkus: string[] = []): string {
  const words = slugWords(name);
  if (words.length === 0) return '';
  const initials =
    words.length === 1
      ? words[0].slice(0, 4)
      : words
          .slice(0, 4)
          .map((w) => w[0])
          .join('');
  const taken = new Set(existingSkus.map((s) => s.trim().toUpperCase()).filter(Boolean));
  for (let i = 1; i < 1000; i += 1) {
    const candidate = `${initials}-${String(i).padStart(2, '0')}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${initials}-${Date.now().toString().slice(-3)}`;
}

export function suggestGroupCode(name: string, existingCodes: string[] = []): string {
  const words = slugWords(name);
  if (words.length === 0) return '';
  const token = words.length === 1 ? words[0].slice(0, 6) : words.map((w) => w.slice(0, 3)).join('').slice(0, 8);
  return ensureUniqueCode(`PG-${token}`, existingCodes);
}

export function suggestWorkerCode(
  category: 'CUTTER' | 'PRINTING_WORKER' | 'STITCHER' | 'PACKER' | string,
  existingCodes: string[] = []
): string {
  const prefixMap: Record<string, string> = {
    CUTTER: 'CUT',
    PRINTING_WORKER: 'PRT',
    STITCHER: 'ST',
    PACKER: 'PK',
  };
  const prefix = prefixMap[category] ?? 'W';
  let maxNum = 0;
  const rx = new RegExp(`^${prefix}-(\\d+)$`, 'i');
  for (const code of existingCodes) {
    const match = code.trim().match(rx);
    if (match) {
      maxNum = Math.max(maxNum, Number(match[1]));
    }
  }
  return ensureUniqueCode(`${prefix}-${String(maxNum + 1).padStart(2, '0')}`, existingCodes);
}

export function suggestReasonCode(
  reasonType: 'ALTERATION' | 'DEFECT' | 'HOLD_RELEASE' | 'ADJUSTMENT' | string,
  name: string,
  existingCodes: string[] = []
): string {
  const prefixMap: Record<string, string> = {
    ALTERATION: 'ALT',
    DEFECT: 'DEF',
    HOLD_RELEASE: 'HLD',
    ADJUSTMENT: 'ADJ',
  };
  const prefix = prefixMap[reasonType] ?? 'RSN';
  const words = slugWords(name);
  if (words.length === 0) return `${prefix}-`;
  const token = words.length === 1 ? words[0].slice(0, 6) : words.slice(0, 2).map((w) => w.slice(0, 3)).join('');
  return ensureUniqueCode(`${prefix}-${token}`, existingCodes);
}

