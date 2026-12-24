import { DatabaseSync } from 'node:sqlite';
import { generateId, roundMoney } from '../security';
import {
  EffectiveHoldPolicy,
  ProductionStage,
  ProductWorkflow,
  RateBasis,
  RatePricingMode,
  WorkerCategory,
} from '../types';

export interface ResolvedRate {
  rate_id: string;
  rate: number;
  rate_basis: RateBasis;
  alteration_rate: number;
  source: 'LOT_SNAPSHOT' | 'WORKER_SIZE' | 'WORKER' | 'SIZE' | 'CATEGORY' | 'PRODUCT' | 'GROUP_DEFAULT';
  pricing_mode: RatePricingMode;
  delta_amount: number;
  override_reason?: string;
  explain: string;
}

export function basisShort(basis: RateBasis): string {
  if (basis === 'PER_DOZEN') return 'doz';
  if (basis === 'PER_PIECE') return 'pc';
  return 'lot';
}

export function convertRate(amount: number, fromBasis: RateBasis, toBasis: RateBasis): number {
  const val = Number(amount || 0);
  if (fromBasis === toBasis) return roundMoney(val);
  if (fromBasis === 'PER_LOT' || toBasis === 'PER_LOT') {
    throw new Error('INCOMPATIBLE_RATE_BASIS: PER_LOT cannot be combined or converted with PER_PIECE or PER_DOZEN');
  }
  if (fromBasis === 'PER_DOZEN' && toBasis === 'PER_PIECE') {
    return roundMoney(val / 12);
  }
  if (fromBasis === 'PER_PIECE' && toBasis === 'PER_DOZEN') {
    return roundMoney(val * 12);
  }
  return roundMoney(val);
}

export interface HoldResolution {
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
  policy: EffectiveHoldPolicy;
  status: 'ON_HOLD' | 'PAYABLE';
}

export function calculateEarnings(qty: number, rate: number, basis: RateBasis): number {
  if (qty <= 0 && basis !== 'PER_LOT') return 0;
  if (basis === 'PER_PIECE') return roundMoney(qty * rate);
  if (basis === 'PER_DOZEN') return roundMoney((qty / 12) * rate);
  return roundMoney(rate); // PER_LOT — never multiplied by pieces!
}

export function getProductOrderedSizes(product: {
  size_mode?: string | null;
  custom_sizes?: string[] | null;
  custom_sizes_json?: string | null;
  sizes?: string[] | null;
  sizes_json?: string | null;
}): string[] {
  const parseList = (arr?: string[] | null, rawJson?: string | null): string[] => {
    if (Array.isArray(arr) && arr.length > 0) return arr.map((s) => String(s).trim()).filter(Boolean);
    if (rawJson) {
      try {
        const parsed = JSON.parse(rawJson);
        if (Array.isArray(parsed)) return parsed.map((s) => String(s).trim()).filter(Boolean);
      } catch {
        // ignore invalid json
      }
    }
    return [];
  };
  const raw =
    product.size_mode === 'CUSTOM'
      ? parseList(product.custom_sizes, product.custom_sizes_json)
      : parseList(product.sizes, product.sizes_json);
  const fallback = raw.length > 0 ? raw : parseList(product.sizes, product.sizes_json);
  return Array.from(new Set(fallback));
}

export class WorkerPayEngine {
  /**
   * Resolves effective hold policy using deterministic hierarchy:
   * Company Default -> CATEGORY -> STAGE -> PRODUCT -> WORKER
   */
  public getEffectiveHoldPolicy(
    db: DatabaseSync,
    context: {
      productGroupId?: string;
      workerCategory?: WorkerCategory;
      stage?: ProductionStage;
      productId?: string;
      workerId?: string;
    }
  ): EffectiveHoldPolicy {
    const settings = db
      .prepare('SELECT per_piece_hold_enabled, per_lot_hold_enabled FROM company_settings WHERE id = 1')
      .get() as { per_piece_hold_enabled: number; per_lot_hold_enabled: number };

    let perPiece = Boolean(settings.per_piece_hold_enabled);
    let perLot = Boolean(settings.per_lot_hold_enabled);
    const applied: EffectiveHoldPolicy['sources']['overrides_applied'] = [];

    let resolvedProductGroupId = context.productGroupId;
    if (!resolvedProductGroupId && context.productId) {
      const pRow = db
        .prepare('SELECT product_group_id FROM products WHERE product_id = ?')
        .get(context.productId) as { product_group_id: string | null } | undefined;
      if (pRow?.product_group_id) resolvedProductGroupId = pRow.product_group_id;
    }

    const scopeOrder: Array<{ type: string; id: string | undefined }> = [
      { type: 'CATEGORY', id: resolvedProductGroupId },
      { type: 'CATEGORY', id: context.workerCategory },
      { type: 'STAGE', id: context.stage },
      { type: 'PRODUCT', id: context.productId },
      { type: 'WORKER', id: context.workerId },
    ];

    for (const s of scopeOrder) {
      if (!s.id) continue;
      const row = db
        .prepare(
          'SELECT scope_type, scope_label, per_piece_hold_enabled, per_lot_hold_enabled FROM hold_rule_overrides WHERE scope_type = ? AND scope_id = ?'
        )
        .get(s.type, s.id) as
        | { scope_type: string; scope_label: string; per_piece_hold_enabled: number | null; per_lot_hold_enabled: number | null }
        | undefined;
      if (row) {
        if (row.per_piece_hold_enabled !== null) perPiece = Boolean(row.per_piece_hold_enabled);
        if (row.per_lot_hold_enabled !== null) perLot = Boolean(row.per_lot_hold_enabled);
        applied.push({
          scope_type: row.scope_type,
          scope_label: row.scope_label,
          per_piece: row.per_piece_hold_enabled,
          per_lot: row.per_lot_hold_enabled,
        });
      }
    }

    return {
      per_piece_hold_enabled: perPiece,
      per_lot_hold_enabled: perLot,
      sources: {
        company_default: {
          per_piece: Boolean(settings.per_piece_hold_enabled),
          per_lot: Boolean(settings.per_lot_hold_enabled),
        },
        overrides_applied: applied,
      },
    };
  }

  /**
   * Canonical Product Stage Rate Resolver supporting:
   * - INHERIT_GROUP (live link to product_group_rates)
   * - GROUP_DELTA (live group rate + converted delta amount, e.g. +₹12/doz)
   * - FIXED_OVERRIDE (explicit product/worker/size override)
   * Specificity: Worker+Size > Worker > Category+Size > Category > Product base > Group default
   * NEVER silently returns 0 — throws RATE_NOT_CONFIGURED or GROUP_BASE_RATE_MISSING.
   */
  public resolveEffectiveProductStageRate(
    db: DatabaseSync,
    params: {
      productId: string;
      stage: ProductionStage;
      workerCategory?: WorkerCategory;
      workerId?: string;
      sizeCode?: string;
    }
  ): ResolvedRate {
    const size = params.sizeCode && params.sizeCode !== 'ALL' ? params.sizeCode : null;

    const productRow = db
      .prepare(
        `SELECT p.product_id, p.product_group_id, pg.name AS product_group_name
         FROM products p
         LEFT JOIN product_groups pg ON pg.product_group_id = p.product_group_id
         WHERE p.product_id = ?`
      )
      .get(params.productId) as { product_id: string; product_group_id: string | null; product_group_name: string | null } | undefined;

    const groupRate = productRow?.product_group_id
      ? (db
          .prepare(
            `SELECT group_rate_id, rate_basis, rate, alteration_rate
             FROM product_group_rates
             WHERE product_group_id = ? AND stage = ? AND active = 1
             ORDER BY version DESC LIMIT 1`
          )
          .get(productRow.product_group_id, params.stage) as
          | { group_rate_id: string; rate_basis: RateBasis; rate: number; alteration_rate: number | null }
          | undefined)
      : undefined;

    const candidates = db
      .prepare(
        `SELECT * FROM product_worker_rates
         WHERE product_id = ? AND stage = ? AND active = 1`
      )
      .all(params.productId, params.stage) as Array<{
      rate_id: string;
      worker_category: WorkerCategory;
      worker_id: string | null;
      size_code: string | null;
      rate_basis: RateBasis;
      rate: number;
      pricing_mode: RatePricingMode | null;
      delta_amount: number | null;
      delta_basis: RateBasis | null;
      override_reason: string | null;
      alteration_rate: number | null;
    }>;

    const match =
      (params.workerId && size && candidates.find((c) => c.worker_id === params.workerId && c.size_code === size)) ||
      (params.workerId && candidates.find((c) => c.worker_id === params.workerId && !c.size_code)) ||
      (size &&
        candidates.find(
          (c) =>
            !c.worker_id &&
            c.size_code === size &&
            (!params.workerCategory || c.worker_category === params.workerCategory)
        )) ||
      (params.workerCategory &&
        candidates.find((c) => !c.worker_id && c.worker_category === params.workerCategory && !c.size_code)) ||
      candidates.find((c) => !c.worker_id && !c.size_code);

    const groupLabel = productRow?.product_group_name || 'Product Group';

    if (!match) {
      if (groupRate && groupRate.rate > 0) {
        const effRate = roundMoney(Number(groupRate.rate));
        return {
          rate_id: groupRate.group_rate_id,
          rate: effRate,
          rate_basis: groupRate.rate_basis,
          alteration_rate: roundMoney(Number(groupRate.alteration_rate ?? 0)),
          source: 'GROUP_DEFAULT',
          pricing_mode: 'INHERIT_GROUP',
          delta_amount: 0,
          explain: `Inherited from Group (${groupLabel}): ₹${effRate}/${basisShort(groupRate.rate_basis)}`,
        };
      }
      throw new Error(`RATE_NOT_CONFIGURED: No active ${params.stage} rate configured for this product`);
    }

    let source: ResolvedRate['source'] = 'PRODUCT';
    if (match.worker_id && match.size_code) source = 'WORKER_SIZE';
    else if (match.worker_id) source = 'WORKER';
    else if (match.size_code) source = 'SIZE';
    else if (params.workerCategory && match.worker_category === params.workerCategory) source = 'CATEGORY';

    const mode: RatePricingMode = match.pricing_mode ?? 'FIXED_OVERRIDE';
    const baseAltRate = Number(match.alteration_rate ?? groupRate?.alteration_rate ?? 0);

    if (mode === 'INHERIT_GROUP') {
      if (!groupRate || !(Number(groupRate.rate) > 0)) {
        throw new Error(`GROUP_BASE_RATE_MISSING: No active ${params.stage} group rate configured on ${groupLabel}`);
      }
      const effRate = roundMoney(Number(groupRate.rate));
      return {
        rate_id: match.rate_id,
        rate: effRate,
        rate_basis: groupRate.rate_basis,
        alteration_rate: roundMoney(baseAltRate),
        source,
        pricing_mode: 'INHERIT_GROUP',
        delta_amount: 0,
        explain: `Inherited from Group (${groupLabel}): ₹${effRate}/${basisShort(groupRate.rate_basis)}`,
      };
    }

    if (mode === 'GROUP_DELTA') {
      if (!groupRate || !(Number(groupRate.rate) > 0)) {
        throw new Error(`GROUP_BASE_RATE_MISSING: Delta pricing on ${params.stage} requires an active base rate on ${groupLabel}`);
      }
      const deltaAmt = Number(match.delta_amount ?? 0);
      const deltaBasis: RateBasis = match.delta_basis ?? groupRate.rate_basis;
      const convertedDelta = convertRate(deltaAmt, deltaBasis, groupRate.rate_basis);
      const effRate = roundMoney(Number(groupRate.rate) + convertedDelta);
      if (!(effRate > 0)) {
        throw new Error(`INVALID_EFFECTIVE_RATE: Group rate + delta must exceed zero on ${params.stage}`);
      }
      const sign = deltaAmt >= 0 ? '+' : '-';
      const absDelta = Math.abs(roundMoney(deltaAmt));
      const reasonSuffix = match.override_reason ? ` (${match.override_reason})` : '';
      return {
        rate_id: match.rate_id,
        rate: effRate,
        rate_basis: groupRate.rate_basis,
        alteration_rate: roundMoney(baseAltRate),
        source,
        pricing_mode: 'GROUP_DELTA',
        delta_amount: roundMoney(convertedDelta),
        override_reason: match.override_reason || undefined,
        explain: `Group (${groupLabel}) ₹${roundMoney(Number(groupRate.rate))}/${basisShort(groupRate.rate_basis)} ${sign} ₹${absDelta}/${basisShort(deltaBasis)} = ₹${effRate}/${basisShort(groupRate.rate_basis)}${reasonSuffix}`,
      };
    }

    const fixedRate = roundMoney(Number(match.rate));
    if (!(fixedRate > 0)) {
      throw new Error(`RATE_NOT_CONFIGURED: Fixed override rate for ${params.stage} must be greater than zero`);
    }
    const reasonSuffix = match.override_reason ? ` — ${match.override_reason}` : '';
    return {
      rate_id: match.rate_id,
      rate: fixedRate,
      rate_basis: match.rate_basis,
      alteration_rate: roundMoney(baseAltRate),
      source,
      pricing_mode: 'FIXED_OVERRIDE',
      delta_amount: 0,
      override_reason: match.override_reason || undefined,
      explain: `Product Override: ₹${fixedRate}/${basisShort(match.rate_basis)}${reasonSuffix}`,
    };
  }

  /**
   * Single canonical Worker Rate Resolver.
   * Priority:
   * 1. Lot creation snapshot lock (if lotId is provided)
   * 2. Active product/group effective resolution (Worker+Size > Worker > Size > Category > Product > Group)
   */
  public resolveRate(
    db: DatabaseSync,
    params: {
      productId: string;
      lotId?: string;
      stage: ProductionStage;
      workerCategory: WorkerCategory;
      workerId?: string;
      sizeCode?: string;
    }
  ): ResolvedRate {
    const size = params.sizeCode && params.sizeCode !== 'ALL' ? params.sizeCode : null;

    // 1. Historical lock: resolve from lots.rate_snapshot_json first if lotId is provided
    if (params.lotId) {
      const lot = db.prepare('SELECT rate_snapshot_json FROM lots WHERE lot_id = ?').get(params.lotId) as
        | { rate_snapshot_json: string }
        | undefined;
      if (lot) {
        type SnapshotRate = {
          rate_id: string;
          stage: ProductionStage;
          worker_category: WorkerCategory;
          worker_id: string | null;
          size_code: string | null;
          rate_basis: RateBasis;
          rate: number;
          alteration_rate: number | null;
          pricing_mode?: RatePricingMode;
          delta_amount?: number;
          override_reason?: string;
          explain?: string;
        };
        const parsed = JSON.parse(lot.rate_snapshot_json || '[]') as
          | SnapshotRate[]
          | { rates?: SnapshotRate[] };
        const snapshot = Array.isArray(parsed) ? parsed : (parsed.rates ?? []);
        const match =
          snapshot.find(
            (r) => r.stage === params.stage && r.worker_id === params.workerId && size && r.size_code === size
          ) ||
          snapshot.find((r) => r.stage === params.stage && r.worker_id === params.workerId && !r.size_code) ||
          snapshot.find(
            (r) => r.stage === params.stage && !r.worker_id && r.worker_category === params.workerCategory && size && r.size_code === size
          ) ||
          snapshot.find(
            (r) => r.stage === params.stage && !r.worker_id && r.worker_category === params.workerCategory && !r.size_code
          ) ||
          snapshot.find((r) => r.stage === params.stage && !r.worker_id && !r.size_code);
        if (match) {
          const val = roundMoney(Number(match.rate));
          return {
            rate_id: match.rate_id,
            rate: val,
            rate_basis: match.rate_basis,
            alteration_rate: roundMoney(Number(match.alteration_rate ?? 0)),
            source: 'LOT_SNAPSHOT',
            pricing_mode: match.pricing_mode ?? 'FIXED_OVERRIDE',
            delta_amount: Number(match.delta_amount ?? 0),
            override_reason: match.override_reason,
            explain: match.explain || `Lot Snapshot: ₹${val}/${basisShort(match.rate_basis)}`,
          };
        }
        throw new Error(`RATE_NOT_CONFIGURED: No snapshotted ${params.stage} rate found on lot ${params.lotId}`);
      }
    }

    return this.resolveEffectiveProductStageRate(db, {
      productId: params.productId,
      stage: params.stage,
      workerCategory: params.workerCategory,
      workerId: params.workerId,
      sizeCode: size ?? undefined,
    });
  }

  /**
   * Canonical Hold Engine — never double-counts overlapping Per-Piece & Per-Lot holds!
   * Total held = MAX(per_piece_held_amount, per_lot_held_amount), capped at unpaid net earnings.
   */
  public resolveWorkerHold(params: {
    policy: EffectiveHoldPolicy;
    netAmount: number;
    grossAmount: number;
    paidAmount: number;
    qtyEligible: number;
    qtyUnresolved: number;
    rateSnapshot: number;
    rateBasis: RateBasis;
    lotCompleted: boolean;
    stage: ProductionStage;
  }): HoldResolution {
    const unpaidEligible = Math.max(0, roundMoney(params.netAmount - params.paidAmount));
    const unresolvedQty = Math.min(Math.max(0, params.qtyUnresolved), Math.max(0, params.qtyEligible));

    let perPieceHeld = 0;
    let perPieceReason = '';
    if (params.policy.per_piece_hold_enabled && unresolvedQty > 0) {
      perPieceHeld =
        params.rateBasis === 'PER_LOT'
          ? roundMoney((unresolvedQty / Math.max(1, params.qtyEligible)) * params.netAmount)
          : Math.min(unpaidEligible, calculateEarnings(unresolvedQty, params.rateSnapshot, params.rateBasis));
      perPieceReason = `${unresolvedQty} unresolved piece(s) linked to packing reconciliation`;
    }

    let perLotHeld = 0;
    let perLotReason = '';
    if (params.policy.per_lot_hold_enabled && !params.lotCompleted && unpaidEligible > 0) {
      perLotHeld = unpaidEligible;
      perLotReason = 'Lot has not satisfied mandatory completion conditions';
    }

    // CRITICAL INVARIANT: Overlapping reasons NEVER double-count held rupees!
    const totalHeld = Math.min(unpaidEligible, roundMoney(Math.max(perPieceHeld, perLotHeld)));
    const payable = Math.max(0, roundMoney(unpaidEligible - totalHeld));

    const conditions: string[] = [];
    if (perPieceHeld > 0) conditions.push('Packer reconciles linked unresolved pieces');
    if (perLotHeld > 0) conditions.push('Lot reaches COMPLETED status');

    return {
      gross_amount: roundMoney(params.grossAmount),
      net_amount: roundMoney(params.netAmount),
      qty_eligible: params.qtyEligible,
      qty_unresolved: unresolvedQty,
      per_piece_held_amount: perPieceHeld,
      per_lot_held_amount: perLotHeld,
      held_amount: totalHeld,
      payable_amount: payable,
      per_piece_reason: perPieceReason,
      per_lot_reason: perLotReason,
      release_condition: conditions.join(' AND ') || 'No active hold — ready for payment',
      policy: params.policy,
      status: totalHeld > 0 ? 'ON_HOLD' : 'PAYABLE',
    };
  }

  /**
   * Re-evaluates all unpaid earnings for a lot (or specific earning ID) idempotently.
   * Links unresolved Packer Piece Balances strictly to their original_earning_id / original_stitcher_id.
   */
  public reevaluateLotHolds(db: DatabaseSync, lotId: string, releaseRef?: string): number {
    const lot = db
      .prepare('SELECT lot_id, product_id, status, rate_snapshot_json FROM lots WHERE lot_id = ?')
      .get(lotId) as
      | { lot_id: string; product_id: string; status: string; rate_snapshot_json: string }
      | undefined;
    if (!lot) return 0;

    const snapshotParsed = JSON.parse(lot.rate_snapshot_json || '[]') as
      | Array<unknown>
      | { alteration_hold_enabled?: number; alteration_hold_qty_cap?: number | null };
    const productRow = db
      .prepare('SELECT alteration_hold_enabled, alteration_hold_qty_cap FROM products WHERE product_id = ?')
      .get(lot.product_id) as { alteration_hold_enabled?: number; alteration_hold_qty_cap?: number | null } | undefined;

    const productAltHoldEnabled =
      !Array.isArray(snapshotParsed) && typeof snapshotParsed.alteration_hold_enabled === 'number'
        ? snapshotParsed.alteration_hold_enabled === 1
        : productRow?.alteration_hold_enabled !== 0;
    const productAltHoldCap =
      !Array.isArray(snapshotParsed) && snapshotParsed.alteration_hold_qty_cap !== undefined
        ? snapshotParsed.alteration_hold_qty_cap
        : (productRow?.alteration_hold_qty_cap ?? null);

    const lotCompleted = lot.status === 'COMPLETED' || lot.status === 'CLOSED';
    const earnings = db
      .prepare(
        `SELECT e.*, w.primary_category
         FROM worker_earnings_ledger e
         JOIN workers w ON w.worker_id = e.worker_id
         WHERE e.lot_id = ? AND e.status != 'REVERSED' AND e.status != 'PAID'`
      )
      .all(lotId) as Array<{
      earning_id: string;
      worker_id: string;
      product_id: string;
      lot_id: string;
      stage: ProductionStage;
      primary_category: WorkerCategory;
      source_type: string;
      qty: number;
      rate_basis: RateBasis;
      rate_snapshot: number;
      gross_amount: number;
      net_amount: number;
      paid_amount: number;
    }>;

    const now = new Date().toISOString();
    let updatedCount = 0;

    for (const e of earnings) {
      // Find unresolved physical pieces belonging strictly to this original earning (or original stitcher on this lot)
      const unresolvedRow = db
        .prepare(
          `SELECT COALESCE(SUM(outstanding_qty), 0) AS qty
           FROM packer_piece_balance
           WHERE lot_id = ?
             AND (original_earning_id = ? OR (original_earning_id IS NULL AND original_stitcher_id = ?))
             AND status != 'RECONCILED'`
        )
        .get(lotId, e.earning_id, e.worker_id) as { qty: number };

      let unresolvedQty = e.source_type === 'PRODUCTION' && e.stage === 'STITCHING' ? Number(unresolvedRow.qty) : 0;
      if (productAltHoldCap !== null && productAltHoldCap >= 0) {
        unresolvedQty = Math.min(unresolvedQty, productAltHoldCap);
      }

      const policy = this.getEffectiveHoldPolicy(db, {
        workerCategory: e.primary_category,
        stage: e.stage,
        productId: e.product_id,
        workerId: e.worker_id,
      });

      const hasWorkerPerPieceOverride = policy.sources.overrides_applied.some(
        (o) => o.scope_type === 'WORKER' && o.per_piece !== null
      );
      if (!productAltHoldEnabled && !hasWorkerPerPieceOverride) {
        policy.per_piece_hold_enabled = false;
      }

      const resolved = this.resolveWorkerHold({
        policy,
        netAmount: e.net_amount,
        grossAmount: e.gross_amount,
        paidAmount: e.paid_amount,
        qtyEligible: e.qty,
        qtyUnresolved: unresolvedQty,
        rateSnapshot: e.rate_snapshot,
        rateBasis: e.rate_basis,
        lotCompleted,
        stage: e.stage,
      });

      const nextStatus =
        e.paid_amount > 0 && resolved.payable_amount === 0 && resolved.held_amount === 0
          ? 'PAID'
          : e.paid_amount > 0
          ? 'PARTIALLY_PAID'
          : resolved.held_amount > 0 && resolved.payable_amount === 0
          ? 'ON_HOLD'
          : 'PAYABLE';

      db.prepare(
        `UPDATE worker_earnings_ledger
         SET held_amount = ?, per_piece_held_amount = ?, per_lot_held_amount = ?,
             payable_amount = ?, status = ?, updated_at = ?
         WHERE earning_id = ?`
      ).run(
        resolved.held_amount,
        resolved.per_piece_held_amount,
        resolved.per_lot_held_amount,
        resolved.payable_amount,
        nextStatus,
        now,
        e.earning_id
      );

      const existingHold = db
        .prepare('SELECT hold_id, status FROM worker_hold_ledger WHERE earning_id = ?')
        .get(e.earning_id) as { hold_id: string; status: string } | undefined;

      if (resolved.held_amount > 0) {
        const holdStatus =
          existingHold && unresolvedQty < e.qty && resolved.per_piece_held_amount > 0 && resolved.per_lot_held_amount === 0
            ? 'PARTIALLY_RELEASED'
            : 'ACTIVE';
        if (existingHold) {
          db.prepare(
            `UPDATE worker_hold_ledger
             SET unresolved_qty = ?, held_amount = ?, per_piece_hold_amount = ?, per_lot_hold_amount = ?,
                 per_piece_reason = ?, per_lot_reason = ?, release_condition = ?, status = ?
             WHERE hold_id = ?`
          ).run(
            unresolvedQty,
            resolved.held_amount,
            resolved.per_piece_held_amount,
            resolved.per_lot_held_amount,
            resolved.per_piece_reason,
            resolved.per_lot_reason,
            resolved.release_condition,
            holdStatus,
            existingHold.hold_id
          );
        } else {
          db.prepare(
            `INSERT INTO worker_hold_ledger (
               hold_id, earning_id, worker_id, product_id, lot_id, stage,
               original_qty, unresolved_qty, gross_amount, held_amount,
               per_piece_hold_amount, per_lot_hold_amount, per_piece_reason, per_lot_reason,
               other_reason, release_condition, status, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, 'ACTIVE', ?)`
          ).run(
            generateId('hld'),
            e.earning_id,
            e.worker_id,
            e.product_id,
            e.lot_id,
            e.stage,
            e.qty,
            unresolvedQty,
            e.gross_amount,
            resolved.held_amount,
            resolved.per_piece_held_amount,
            resolved.per_lot_held_amount,
            resolved.per_piece_reason,
            resolved.per_lot_reason,
            resolved.release_condition,
            now
          );
        }
      } else if (existingHold && existingHold.status !== 'RELEASED') {
        db.prepare(
          `UPDATE worker_hold_ledger
           SET unresolved_qty = 0, held_amount = 0, per_piece_hold_amount = 0, per_lot_hold_amount = 0,
               status = 'RELEASED', release_ref = ?, released_at = ?
           WHERE hold_id = ?`
        ).run(releaseRef ?? `auto_release_${lotId}`, now, existingHold.hold_id);
      }
      updatedCount++;
    }

    return updatedCount;
  }

  /**
   * Checks whether a Lot satisfies every mandatory completion gate:
   * - Required stages recorded (CUTTING, PRINTING if applicable, STITCHING, PACKING)
   * - Zero open packer_piece_balance
   * - Zero unresolved alterations
   */
  public checkLotCompletionGates(db: DatabaseSync, lotId: string): {
    eligible: boolean;
    blockers: string[];
  } {
    const lot = db.prepare('SELECT lot_id, product_id, rate_snapshot_json FROM lots WHERE lot_id = ?').get(lotId) as
      | { lot_id: string; product_id: string; rate_snapshot_json: string }
      | undefined;
    if (!lot) return { eligible: false, blockers: ['Lot not found'] };

    const blockers: string[] = [];

    const snapshotParsed = JSON.parse(lot.rate_snapshot_json || '[]') as
      | Array<unknown>
      | { printing_applicable?: number; workflow_json?: Partial<ProductWorkflow> };
    const productRow = db
      .prepare('SELECT printing_applicable, workflow_json FROM products WHERE product_id = ?')
      .get(lot.product_id) as { printing_applicable?: number; workflow_json?: string } | undefined;

    let wf: ProductWorkflow = { CUTTING: true, PRINTING: true, STITCHING: true, PACKING: true };
    if (!Array.isArray(snapshotParsed) && snapshotParsed.workflow_json) {
      wf = {
        CUTTING: snapshotParsed.workflow_json.CUTTING !== false,
        PRINTING: snapshotParsed.workflow_json.PRINTING !== false,
        STITCHING: snapshotParsed.workflow_json.STITCHING !== false,
        PACKING: snapshotParsed.workflow_json.PACKING !== false,
      };
    } else if (productRow?.workflow_json) {
      try {
        const pw = JSON.parse(productRow.workflow_json) as Partial<ProductWorkflow>;
        wf = {
          CUTTING: pw.CUTTING !== false,
          PRINTING: pw.PRINTING !== false,
          STITCHING: pw.STITCHING !== false,
          PACKING: pw.PACKING !== false,
        };
      } catch {
        // default fallback
      }
    } else {
      const printingApplicable =
        !Array.isArray(snapshotParsed) && typeof snapshotParsed.printing_applicable === 'number'
          ? snapshotParsed.printing_applicable === 1
          : productRow?.printing_applicable !== 0;
      wf.PRINTING = printingApplicable;
    }

    const requiredStages = (['CUTTING', 'PRINTING', 'STITCHING', 'PACKING'] as ProductionStage[]).filter((s) => wf[s] !== false);

    const recordedStages = new Set(
      (
        db.prepare('SELECT DISTINCT stage FROM lot_stage_assignments WHERE lot_id = ?').all(lotId) as Array<{
          stage: ProductionStage;
        }>
      ).map((r) => r.stage)
    );
    const missingStages = requiredStages.filter((s) => !recordedStages.has(s));
    if (missingStages.length > 0) {
      blockers.push(`Missing stage output: ${missingStages.join(', ')}`);
    }

    const openPackerRow = db
      .prepare("SELECT COALESCE(SUM(outstanding_qty), 0) AS qty FROM packer_piece_balance WHERE lot_id = ? AND status != 'RECONCILED'")
      .get(lotId) as { qty: number };
    if (Number(openPackerRow.qty) > 0) {
      blockers.push(`${openPackerRow.qty} physical piece(s) still outstanding with Packer`);
    }

    const openAltRow = db
      .prepare(
        `SELECT COALESCE(SUM(MAX(0, qty - COALESCE(returned_qty, 0))), 0) AS qty
         FROM alterations
         WHERE lot_id = ? AND status IN ('PENDING', 'IN_STITCHING', 'PARTIALLY_RETURNED')`
      )
      .get(lotId) as { qty: number };
    if (Number(openAltRow.qty) > 0) {
      blockers.push(`${openAltRow.qty} piece(s) pending alteration through Stitching`);
    }

    return { eligible: blockers.length === 0, blockers };
  }

  /**
   * Computes full authoritative reconciliation across Worker Earnings Ledger,
   * Hold Register, Packer Piece Balances, Advances, and Hard Operational Invariants.
   */
  public getReconciliationSummary(db: DatabaseSync): Record<string, unknown> {
    const earnings = db
      .prepare(
        `SELECT
           COALESCE(SUM(gross_amount), 0) AS total_gross,
           COALESCE(SUM(penalty_amount), 0) AS total_penalties,
           COALESCE(SUM(net_amount), 0) AS total_net,
           COALESCE(SUM(held_amount), 0) AS total_held,
           COALESCE(SUM(payable_amount), 0) AS total_payable,
           COALESCE(SUM(paid_amount), 0) AS total_paid
         FROM worker_earnings_ledger
         WHERE status != 'REVERSED'`
      )
      .get() as {
      total_gross: number;
      total_penalties: number;
      total_net: number;
      total_held: number;
      total_payable: number;
      total_paid: number;
    };

    const ledgerLiability = roundMoney(earnings.total_held + earnings.total_payable);
    const ledgerCheckDiff = roundMoney(earnings.total_net - (earnings.total_held + earnings.total_payable + earnings.total_paid));

    const advRow = db
      .prepare("SELECT COALESCE(SUM(remaining_amount), 0) AS remaining FROM worker_advances WHERE status != 'RECOVERED'")
      .get() as { remaining: number };

    const packerRow = db
      .prepare(
        `SELECT COALESCE(SUM(outstanding_qty), 0) AS outstanding_pieces,
                COUNT(DISTINCT packer_id) AS packers_with_balance
         FROM packer_piece_balance WHERE status != 'RECONCILED'`
      )
      .get() as { outstanding_pieces: number; packers_with_balance: number };

    const holdLots = db
      .prepare("SELECT COUNT(DISTINCT lot_id) AS lots_with_holds, COUNT(DISTINCT worker_id) AS workers_with_holds FROM worker_hold_ledger WHERE status != 'RELEASED'")
      .get() as { lots_with_holds: number; workers_with_holds: number };

    const nonPackerBalances = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM packer_piece_balance b
         JOIN workers w ON w.worker_id = b.packer_id
         WHERE w.primary_category != 'PACKER'`
      )
      .get() as { cnt: number };

    const nonStitcherAlt = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM alterations a
         JOIN workers w ON w.worker_id = a.alteration_worker_id
         WHERE a.alteration_worker_id IS NOT NULL AND w.eligible_stages_json NOT LIKE '%"STITCHING"%'`
      )
      .get() as { cnt: number };

    return {
      total_gross_earnings: roundMoney(earnings.total_gross),
      total_penalties: roundMoney(earnings.total_penalties),
      total_net_earnings: roundMoney(earnings.total_net),
      total_held: roundMoney(earnings.total_held),
      total_payable: roundMoney(earnings.total_payable),
      total_paid: roundMoney(earnings.total_paid),
      outstanding_worker_liability: ledgerLiability,
      ledger_equation_balanced: Math.abs(ledgerCheckDiff) < 0.01,
      ledger_diff: ledgerCheckDiff,
      total_advances_outstanding: roundMoney(Number(advRow.remaining)),
      packer_outstanding_pieces: Number(packerRow.outstanding_pieces),
      packers_with_balance: Number(packerRow.packers_with_balance),
      lots_with_holds: Number(holdLots.lots_with_holds),
      workers_with_holds: Number(holdLots.workers_with_holds),
      invariants: {
        non_packer_piece_balances: Number(nonPackerBalances.cnt),
        non_stitcher_alterations: Number(nonStitcherAlt.cnt),
      },
    };
  }
}
