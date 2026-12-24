import crypto from 'node:crypto';
import Decimal from 'decimal.js';
import { and, eq, ne } from 'drizzle-orm';
import { db } from '../../db/index.ts';
import {
  companies,
  holdRuleOverrides,
  lots,
  packerPieceBalances,
  products,
  workerEarningsLedger,
  workerLotHolds,
  workers,
} from '../../db/schema.ts';
import type { ProductionStage, RateBasis, WorkerCategory } from '../../types.ts';
import { dec, round2, str2 } from './rates.ts';

export type DbTx = Parameters<Parameters<typeof db.transaction>[0]>[0] | typeof db;

export function genId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
}

export interface HoldOverrideLike {
  id: string;
  scopeType: string;
  scopeId: string;
  scopeLabel: string;
  perPieceHoldEnabled: boolean | null;
  perLotHoldEnabled: boolean | null;
  perPieceRate?: string | number | null;
  perLotHoldPct?: string | number | null;
  active?: boolean;
}

export interface EffectiveHoldPolicy {
  per_piece_hold_enabled: boolean;
  per_lot_hold_enabled: boolean;
  per_piece_rate: number | null;
  per_lot_hold_pct: number;
  matched_scope: string;
  sources: {
    company_default: { per_piece: boolean; per_lot: boolean };
    overrides_applied: Array<{
      override_id: string;
      scope_type: string;
      scope_label: string;
      per_piece: number | null;
      per_lot: number | null;
    }>;
  };
}

export function resolveEffectiveHoldPolicy(params: {
  companyDefaults: {
    perPieceHoldEnabled: boolean;
    perLotHoldEnabled: boolean;
    defaultPerPieceHold?: string | number | null;
    defaultPerLotHoldPct?: string | number | null;
  };
  overrides: HoldOverrideLike[];
  productGroupId?: string | null;
  workerCategory?: WorkerCategory | string | null;
  stage?: ProductionStage | string | null;
  productId?: string | null;
  workerId?: string | null;
}): EffectiveHoldPolicy {
  let perPiece = Boolean(params.companyDefaults.perPieceHoldEnabled);
  let perLot = Boolean(params.companyDefaults.perLotHoldEnabled);
  let perPieceRate: number | null =
    params.companyDefaults.defaultPerPieceHold && Number(params.companyDefaults.defaultPerPieceHold) > 0
      ? Number(params.companyDefaults.defaultPerPieceHold)
      : null;
  let perLotHoldPct =
    params.companyDefaults.defaultPerLotHoldPct !== undefined && params.companyDefaults.defaultPerLotHoldPct !== null
      ? Number(params.companyDefaults.defaultPerLotHoldPct)
      : 100;

  let matchedScope = 'Company Default';
  const applied: EffectiveHoldPolicy['sources']['overrides_applied'] = [];
  const activeOverrides = params.overrides.filter((o) => o.active !== false);

  // Precedence: Company Default -> CATEGORY (Product Group, then Worker Category) -> STAGE -> PRODUCT -> WORKER
  const scopeOrder: Array<{ type: string; id: string | null | undefined }> = [
    { type: 'CATEGORY', id: params.productGroupId },
    { type: 'CATEGORY', id: params.workerCategory },
    { type: 'STAGE', id: params.stage },
    { type: 'PRODUCT', id: params.productId },
    { type: 'WORKER', id: params.workerId },
  ];

  for (const s of scopeOrder) {
    if (!s.id) continue;
    const row = activeOverrides.find((o) => o.scopeType === s.type && o.scopeId === s.id);
    if (row) {
      if (row.perPieceHoldEnabled !== null && row.perPieceHoldEnabled !== undefined) {
        perPiece = Boolean(row.perPieceHoldEnabled);
      }
      if (row.perLotHoldEnabled !== null && row.perLotHoldEnabled !== undefined) {
        perLot = Boolean(row.perLotHoldEnabled);
      }
      if (row.perPieceRate !== null && row.perPieceRate !== undefined && Number(row.perPieceRate) > 0) {
        perPieceRate = Number(row.perPieceRate);
      }
      if (row.perLotHoldPct !== null && row.perLotHoldPct !== undefined && Number(row.perLotHoldPct) > 0) {
        perLotHoldPct = Number(row.perLotHoldPct);
      }
      matchedScope = `${row.scopeType}: ${row.scopeLabel}`;
      applied.push({
        override_id: row.id,
        scope_type: row.scopeType,
        scope_label: row.scopeLabel,
        per_piece:
          row.perPieceHoldEnabled === null || row.perPieceHoldEnabled === undefined
            ? null
            : row.perPieceHoldEnabled
              ? 1
              : 0,
        per_lot:
          row.perLotHoldEnabled === null || row.perLotHoldEnabled === undefined
            ? null
            : row.perLotHoldEnabled
              ? 1
              : 0,
      });
    }
  }

  return {
    per_piece_hold_enabled: perPiece,
    per_lot_hold_enabled: perLot,
    per_piece_rate: perPieceRate,
    per_lot_hold_pct: perLotHoldPct,
    matched_scope: matchedScope,
    sources: {
      company_default: {
        per_piece: Boolean(params.companyDefaults.perPieceHoldEnabled),
        per_lot: Boolean(params.companyDefaults.perLotHoldEnabled),
      },
      overrides_applied: applied,
    },
  };
}

export interface HoldBreakdownResult {
  gross_amount: number;
  net_amount: number;
  qty_eligible: number;
  qty_unresolved: number;
  per_piece_held_amount: number;
  per_lot_held_amount: number;
  held_amount: number;
  payable_amount: number;
  per_piece_reason: string;
  per_lot_reason: string;
  release_condition: string;
  status: 'ON_HOLD' | 'PAYABLE';
}

export function computeHoldBreakdown(params: {
  policy: EffectiveHoldPolicy;
  netAmount: string | number;
  grossAmount: string | number;
  paidAmount: string | number;
  qtyEligible: number;
  qtyUnresolved: number;
  rateSnapshot: string | number;
  rateBasis: RateBasis;
  lotCompleted: boolean;
}): HoldBreakdownResult {
  const netDec = dec(params.netAmount);
  const paidDec = dec(params.paidAmount);
  const unpaidEligible = Decimal.max(0, netDec.minus(paidDec)).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const unresolvedQty = Math.min(Math.max(0, params.qtyUnresolved), Math.max(0, params.qtyEligible));

  let perPieceHeldDec = new Decimal(0);
  let perPieceReason = '';
  if (params.policy.per_piece_hold_enabled && unresolvedQty > 0 && unpaidEligible.gt(0)) {
    if (params.policy.per_piece_rate !== null && params.policy.per_piece_rate > 0) {
      perPieceHeldDec = new Decimal(unresolvedQty).mul(params.policy.per_piece_rate);
    } else if (params.rateBasis === 'PER_LOT') {
      const denom = Math.max(1, params.qtyEligible);
      perPieceHeldDec = new Decimal(unresolvedQty).div(denom).mul(netDec);
    } else if (params.rateBasis === 'PER_DOZEN') {
      perPieceHeldDec = new Decimal(unresolvedQty).div(12).mul(dec(params.rateSnapshot));
    } else {
      perPieceHeldDec = new Decimal(unresolvedQty).mul(dec(params.rateSnapshot));
    }
    perPieceHeldDec = Decimal.min(unpaidEligible, perPieceHeldDec.toDecimalPlaces(2, Decimal.ROUND_HALF_UP));
    perPieceReason = `${unresolvedQty} unresolved piece(s) linked to packing reconciliation`;
  }

  let perLotHeldDec = new Decimal(0);
  let perLotReason = '';
  if (params.policy.per_lot_hold_enabled && !params.lotCompleted && unpaidEligible.gt(0)) {
    const pct = Math.min(100, Math.max(0, params.policy.per_lot_hold_pct ?? 100));
    perLotHeldDec = Decimal.min(
      unpaidEligible,
      unpaidEligible.mul(pct).div(100).toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
    );
    perLotReason =
      pct < 100
        ? `Lot not COMPLETED (${pct}% per-lot hold)`
        : 'Lot has not reached COMPLETED status';
  }

  // NON-OVERLAPPING HOLD INVARIANT: MAX(perPieceHeld, perLotHeld) capped at unpaidEligible
  const heldDec = Decimal.min(unpaidEligible, Decimal.max(perPieceHeldDec, perLotHeldDec)).toDecimalPlaces(
    2,
    Decimal.ROUND_HALF_UP
  );
  const payableDec = Decimal.max(0, unpaidEligible.minus(heldDec)).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

  const conditions: string[] = [];
  if (perPieceHeldDec.gt(0)) conditions.push('Packer reconciles linked unresolved pieces');
  if (perLotHeldDec.gt(0)) conditions.push('Lot reaches COMPLETED status');

  return {
    gross_amount: round2(params.grossAmount),
    net_amount: round2(netDec),
    qty_eligible: params.qtyEligible,
    qty_unresolved: unresolvedQty,
    per_piece_held_amount: round2(perPieceHeldDec),
    per_lot_held_amount: round2(perLotHeldDec),
    held_amount: round2(heldDec),
    payable_amount: round2(payableDec),
    per_piece_reason: perPieceReason,
    per_lot_reason: perLotReason,
    release_condition: conditions.join(' AND ') || 'No active hold — ready for payment',
    status: heldDec.gt(0) ? 'ON_HOLD' : 'PAYABLE',
  };
}

export interface LotWorkerHoldEntryInput {
  id: string;
  netDec: Decimal;
  paidDec: Decimal;
  unpaidDec: Decimal;
  perPieceDec: Decimal;
  perLotDec: Decimal;
  heldDec: Decimal;
}

export interface ReconciledLotHoldResult {
  totalUnpaid: Decimal;
  totalPerPiece: Decimal;
  totalPerLot: Decimal;
  sumEntryHeld: Decimal;
  lotEffectiveHeld: Decimal;
  adjustedEntries: Array<{
    id: string;
    nextHeld: Decimal;
    nextPayable: Decimal;
    nextStatus: 'ON_HOLD' | 'PAYABLE' | 'PARTIALLY_PAID' | 'PAID';
  }>;
}

/**
 * Enforces the non-double-counting hold invariant at the (lot, worker) aggregate level:
 *   lotEffectiveHeld = MIN(totalUnpaid, MAX(totalPerPiece, totalPerLot))
 * When the sum of per-entry holds exceeds lotEffectiveHeld (e.g., one entry holds per-piece
 * and another holds per-lot), caps worker_lot_holds.heldAmount and reconciles per-entry
 * heldAmount/payableAmount proportionally with last-entry remainder so drift is exactly 0.00.
 */
export function reconcileLotWorkerHoldEntries(entries: LotWorkerHoldEntryInput[]): ReconciledLotHoldResult {
  const totalUnpaid = entries
    .reduce((acc, e) => acc.plus(e.unpaidDec), new Decimal(0))
    .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const totalPerPiece = entries
    .reduce((acc, e) => acc.plus(e.perPieceDec), new Decimal(0))
    .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const totalPerLot = entries
    .reduce((acc, e) => acc.plus(e.perLotDec), new Decimal(0))
    .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const sumEntryHeld = entries
    .reduce((acc, e) => acc.plus(e.heldDec), new Decimal(0))
    .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

  const lotEffectiveHeld = Decimal.min(totalUnpaid, Decimal.max(totalPerPiece, totalPerLot)).toDecimalPlaces(
    2,
    Decimal.ROUND_HALF_UP
  );

  const adjustedEntries: ReconciledLotHoldResult['adjustedEntries'] = [];
  if (sumEntryHeld.gt(lotEffectiveHeld) && sumEntryHeld.gt(0)) {
    const positiveEntries = entries.filter((e) => e.heldDec.gt(0));
    let remainingHeld = lotEffectiveHeld;

    for (let i = 0; i < positiveEntries.length; i++) {
      const e = positiveEntries[i];
      const isLast = i === positiveEntries.length - 1;
      let nextHeld = isLast
        ? Decimal.max(0, remainingHeld)
        : lotEffectiveHeld.mul(e.heldDec).div(sumEntryHeld).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

      // Never hold more than this entry's own unpaid eligible amount
      nextHeld = Decimal.min(e.unpaidDec, Decimal.max(0, nextHeld)).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
      remainingHeld = remainingHeld.minus(nextHeld).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

      const nextPayable = Decimal.max(0, e.unpaidDec.minus(nextHeld)).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
      const nextStatus: 'ON_HOLD' | 'PAYABLE' | 'PARTIALLY_PAID' | 'PAID' =
        e.paidDec.gt(0) && nextPayable.lte(0) && nextHeld.lte(0)
          ? 'PAID'
          : e.paidDec.gt(0)
            ? 'PARTIALLY_PAID'
            : nextHeld.gt(0) && nextPayable.lte(0)
              ? 'ON_HOLD'
              : 'PAYABLE';

      adjustedEntries.push({ id: e.id, nextHeld, nextPayable, nextStatus });
    }

    // If per-entry unpaid caps left any residual remainingHeld > 0, distribute to other entries with spare unpaid capacity
    if (remainingHeld.gt(0)) {
      for (const adj of adjustedEntries) {
        if (remainingHeld.lte(0)) break;
        const src = positiveEntries.find((e) => e.id === adj.id)!;
        const room = Decimal.max(0, src.unpaidDec.minus(adj.nextHeld));
        if (room.lte(0)) continue;
        const add = Decimal.min(room, remainingHeld).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
        adj.nextHeld = adj.nextHeld.plus(add).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
        adj.nextPayable = Decimal.max(0, src.unpaidDec.minus(adj.nextHeld)).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
        adj.nextStatus =
          src.paidDec.gt(0) && adj.nextPayable.lte(0) && adj.nextHeld.lte(0)
            ? 'PAID'
            : src.paidDec.gt(0)
              ? 'PARTIALLY_PAID'
              : adj.nextHeld.gt(0) && adj.nextPayable.lte(0)
                ? 'ON_HOLD'
                : 'PAYABLE';
        remainingHeld = remainingHeld.minus(add).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
      }
    }
  }

  return {
    totalUnpaid,
    totalPerPiece,
    totalPerLot,
    sumEntryHeld,
    lotEffectiveHeld,
    adjustedEntries,
  };
}

export async function recalculateWorkerHolds(
  tx: DbTx,
  companyId: string,
  lotId?: string,
  releaseRef?: string
): Promise<number> {
  const [company] = await tx.select().from(companies).where(eq(companies.id, companyId));
  if (!company) return 0;

  const overrides = await tx
    .select()
    .from(holdRuleOverrides)
    .where(and(eq(holdRuleOverrides.companyId, companyId), eq(holdRuleOverrides.active, true)));

  const lotRows = lotId
    ? await tx.select().from(lots).where(and(eq(lots.companyId, companyId), eq(lots.id, lotId)))
    : await tx.select().from(lots).where(eq(lots.companyId, companyId));

  let updatedCount = 0;

  for (const lot of lotRows) {
    const [product] = await tx.select().from(products).where(eq(products.id, lot.productId));
    const altHoldEnabled =
      typeof lot.snapshotMeta?.alteration_hold_enabled === 'boolean'
        ? lot.snapshotMeta.alteration_hold_enabled
        : product?.altHoldEnabled !== false;
    const altHoldCap =
      lot.snapshotMeta?.alteration_hold_qty_cap !== undefined
        ? lot.snapshotMeta.alteration_hold_qty_cap
        : (product?.altHoldQtyCap ?? null);

    const lotCompleted = lot.status === 'COMPLETED' || lot.status === 'CLOSED';

    const ledgerRows = await tx
      .select({
        entry: workerEarningsLedger,
        worker: workers,
      })
      .from(workerEarningsLedger)
      .innerJoin(workers, eq(workerEarningsLedger.workerId, workers.id))
      .where(
        and(
          eq(workerEarningsLedger.companyId, companyId),
          eq(workerEarningsLedger.lotId, lot.id),
          ne(workerEarningsLedger.status, 'REVERSED'),
          ne(workerEarningsLedger.status, 'PAID')
        )
      );

    const openBalances = await tx
      .select()
      .from(packerPieceBalances)
      .where(
        and(
          eq(packerPieceBalances.companyId, companyId),
          eq(packerPieceBalances.lotId, lot.id),
          ne(packerPieceBalances.status, 'RECONCILED')
        )
      );

    // Track remaining unresolved qty per stitcher so multiple ledger rows for the same stitcher on a lot don't double-count unresolved qty
    const remainingUnresolvedByWorker = new Map<string, number>();
    for (const b of openBalances) {
      if (b.originalStitcherId && b.outstandingQty > 0) {
        remainingUnresolvedByWorker.set(
          b.originalStitcherId,
          (remainingUnresolvedByWorker.get(b.originalStitcherId) ?? 0) + b.outstandingQty
        );
      }
    }
    if (altHoldCap !== null && altHoldCap >= 0) {
      for (const [wId, qty] of remainingUnresolvedByWorker.entries()) {
        remainingUnresolvedByWorker.set(wId, Math.min(qty, altHoldCap));
      }
    }

    const existingHolds = await tx
      .select()
      .from(workerLotHolds)
      .where(and(eq(workerLotHolds.companyId, companyId), eq(workerLotHolds.lotId, lot.id)));
    const existingHoldByWorker = new Map(existingHolds.map((h) => [h.workerId, h]));

    // Group hold summary per (lotId, workerId)
    const workerHoldAgg = new Map<
      string,
      {
        workerId: string;
        productId: string;
        stage: string;
        originalQty: number;
        unresolvedQty: number;
        grossDec: Decimal;
        unpaidEligibleDec: Decimal;
        perPieceHeldDec: Decimal;
        perLotHeldDec: Decimal;
        heldDec: Decimal;
        entries: LotWorkerHoldEntryInput[];
        perPieceReasons: Set<string>;
        perLotReasons: Set<string>;
        scopes: Set<string>;
        releaseConditions: Set<string>;
      }
    >();

    for (const { entry, worker } of ledgerRows) {
      const existingHold = existingHoldByWorker.get(entry.workerId);
      const isManuallyReleased =
        existingHold?.manualOverride === true ||
        (entry.holdPolicySnapshot as Record<string, unknown>)?.manual_override === true;

      if (isManuallyReleased) {
        const unpaid = Decimal.max(0, dec(entry.netAmount).minus(dec(entry.paidAmount)));
        const nextStatus = dec(entry.paidAmount).gt(0)
          ? unpaid.lte(0)
            ? 'PAID'
            : 'PARTIALLY_PAID'
          : 'PAYABLE';
        await tx
          .update(workerEarningsLedger)
          .set({
            heldAmount: '0.00',
            perPieceHeldAmount: '0.00',
            perLotHeldAmount: '0.00',
            payableAmount: str2(unpaid),
            status: nextStatus,
            updatedAt: new Date(),
          })
          .where(eq(workerEarningsLedger.id, entry.id));
        updatedCount++;
        continue;
      }

      let unresolvedQty = 0;
      if (entry.sourceType === 'STAGE_OUTPUT' && entry.stage === 'STITCHING') {
        const avail = remainingUnresolvedByWorker.get(entry.workerId) ?? 0;
        unresolvedQty = Math.min(avail, entry.qty);
        remainingUnresolvedByWorker.set(entry.workerId, Math.max(0, avail - unresolvedQty));
      }

      const policy = resolveEffectiveHoldPolicy({
        companyDefaults: {
          perPieceHoldEnabled: company.perPieceHoldEnabled,
          perLotHoldEnabled: company.perLotHoldEnabled,
          defaultPerPieceHold: company.defaultPerPieceHold,
          defaultPerLotHoldPct: company.defaultPerLotHoldPct,
        },
        overrides,
        productGroupId: product?.productGroupId ?? lot.snapshotMeta?.product_group_id ?? null,
        workerCategory: worker.primaryCategory,
        stage: entry.stage,
        productId: entry.productId,
        workerId: entry.workerId,
      });

      const hasWorkerPerPieceOverride = policy.sources.overrides_applied.some(
        (o) => o.scope_type === 'WORKER' && o.per_piece !== null
      );
      if (!altHoldEnabled && !hasWorkerPerPieceOverride) {
        policy.per_piece_hold_enabled = false;
      }

      const breakdown = computeHoldBreakdown({
        policy,
        netAmount: entry.netAmount,
        grossAmount: entry.grossAmount,
        paidAmount: entry.paidAmount,
        qtyEligible: entry.qty,
        qtyUnresolved: unresolvedQty,
        rateSnapshot: entry.rateSnapshot,
        rateBasis: entry.rateBasis as RateBasis,
        lotCompleted,
      });

      const paidDec = dec(entry.paidAmount);
      const netDec = dec(entry.netAmount);
      const unpaidDec = Decimal.max(0, netDec.minus(paidDec)).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
      const nextStatus =
        paidDec.gt(0) && breakdown.payable_amount === 0 && breakdown.held_amount === 0
          ? 'PAID'
          : paidDec.gt(0)
            ? 'PARTIALLY_PAID'
            : breakdown.held_amount > 0 && breakdown.payable_amount === 0
              ? 'ON_HOLD'
              : 'PAYABLE';

      await tx
        .update(workerEarningsLedger)
        .set({
          heldAmount: str2(breakdown.held_amount),
          perPieceHeldAmount: str2(breakdown.per_piece_held_amount),
          perLotHeldAmount: str2(breakdown.per_lot_held_amount),
          payableAmount: str2(breakdown.payable_amount),
          holdPolicySnapshot: policy as unknown as Record<string, unknown>,
          status: nextStatus,
          updatedAt: new Date(),
        })
        .where(eq(workerEarningsLedger.id, entry.id));

      const agg = workerHoldAgg.get(entry.workerId) ?? {
        workerId: entry.workerId,
        productId: entry.productId,
        stage: entry.stage,
        originalQty: 0,
        unresolvedQty: 0,
        grossDec: new Decimal(0),
        unpaidEligibleDec: new Decimal(0),
        perPieceHeldDec: new Decimal(0),
        perLotHeldDec: new Decimal(0),
        heldDec: new Decimal(0),
        entries: [],
        perPieceReasons: new Set<string>(),
        perLotReasons: new Set<string>(),
        scopes: new Set<string>(),
        releaseConditions: new Set<string>(),
      };

      agg.originalQty += entry.qty;
      agg.unresolvedQty += unresolvedQty;
      agg.grossDec = agg.grossDec.plus(dec(entry.grossAmount));
      agg.unpaidEligibleDec = agg.unpaidEligibleDec.plus(unpaidDec);
      agg.perPieceHeldDec = agg.perPieceHeldDec.plus(breakdown.per_piece_held_amount);
      agg.perLotHeldDec = agg.perLotHeldDec.plus(breakdown.per_lot_held_amount);
      agg.heldDec = agg.heldDec.plus(breakdown.held_amount);
      agg.entries.push({
        id: entry.id,
        netDec,
        paidDec,
        unpaidDec,
        perPieceDec: dec(breakdown.per_piece_held_amount),
        perLotDec: dec(breakdown.per_lot_held_amount),
        heldDec: dec(breakdown.held_amount),
      });
      if (breakdown.per_piece_reason) agg.perPieceReasons.add(breakdown.per_piece_reason);
      if (breakdown.per_lot_reason) agg.perLotReasons.add(breakdown.per_lot_reason);
      agg.scopes.add(policy.matched_scope);
      if (breakdown.held_amount > 0) agg.releaseConditions.add(breakdown.release_condition);

      workerHoldAgg.set(entry.workerId, agg);
      updatedCount++;
    }

    // Sync worker_lot_holds table for each worker in this lot using aggregate MAX invariant
    for (const [workerId, agg] of workerHoldAgg.entries()) {
      const existing = existingHoldByWorker.get(workerId);
      if (existing?.manualOverride) continue;

      const reconciled = reconcileLotWorkerHoldEntries(agg.entries);
      const lotEffectiveHeld = reconciled.lotEffectiveHeld;

      // Proportionally reconcile per-entry heldAmount & payableAmount if sum of per-entry holds exceeds lotEffectiveHeld
      for (const adj of reconciled.adjustedEntries) {
        await tx
          .update(workerEarningsLedger)
          .set({
            heldAmount: str2(adj.nextHeld),
            payableAmount: str2(adj.nextPayable),
            status: adj.nextStatus,
            updatedAt: new Date(),
          })
          .where(eq(workerEarningsLedger.id, adj.id));
      }

      if (lotEffectiveHeld.gt(0)) {
        const values = {
          companyId,
          lotId: lot.id,
          workerId,
          productId: agg.productId,
          stage: agg.stage,
          originalQty: agg.originalQty,
          unresolvedQty: agg.unresolvedQty,
          grossAmount: str2(agg.grossDec),
          perPieceHoldAmount: str2(reconciled.totalPerPiece),
          perLotHoldAmount: str2(reconciled.totalPerLot),
          heldAmount: str2(lotEffectiveHeld),
          perPieceReason: Array.from(agg.perPieceReasons).join('; '),
          perLotReason: Array.from(agg.perLotReasons).join('; '),
          appliedScope: Array.from(agg.scopes)[0] || 'Company Default',
          releaseCondition: Array.from(agg.releaseConditions).join(' | ') || 'Lot Completed & Pieces Reconciled',
          manualOverride: false,
          status: 'ACTIVE',
          updatedAt: new Date(),
        };

        if (existing) {
          await tx.update(workerLotHolds).set(values).where(eq(workerLotHolds.id, existing.id));
        } else {
          await tx.insert(workerLotHolds).values({
            id: genId('hld'),
            ...values,
          });
        }
      } else if (existing && existing.status !== 'RELEASED') {
        await tx
          .update(workerLotHolds)
          .set({
            unresolvedQty: 0,
            perPieceHoldAmount: '0.00',
            perLotHoldAmount: '0.00',
            heldAmount: '0.00',
            otherReason: releaseRef ? `Released: ${releaseRef}` : existing.otherReason,
            releaseCondition: 'Released automatically',
            status: 'RELEASED',
            updatedAt: new Date(),
          })
          .where(eq(workerLotHolds.id, existing.id));
      }
    }
  }

  return updatedCount;
}
