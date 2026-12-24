import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildLotSnapshot,
  calculateStageWage,
  computeCappedPenaltyDeduction,
  convertRateBasis,
  evaluateStageFlowWarnings,
  getProductOrderedSizes,
  resolveBaseStageRateFromSnapshot,
  resolveEffectiveStageRate,
  resolveRateFromLotSnapshot,
} from './rates.ts';
import Decimal from 'decimal.js';
import { computeHoldBreakdown, reconcileLotWorkerHoldEntries, resolveEffectiveHoldPolicy } from './holds.ts';
import { SettlementValidationError, planWorkerPaymentSettlement } from './settlement.ts';
import { toUtf8BomCsv } from './reports.ts';

describe('WLO Pure Rate & Snapshot Engine', () => {
  const groupRates = [
    { id: 'pgr_cut', stage: 'CUTTING' as const, workerCategory: 'CUTTER' as const, rateBasis: 'PER_DOZEN' as const, rate: '72.0000', alterationRate: '0.0000' },
    { id: 'pgr_prt', stage: 'PRINTING' as const, workerCategory: 'PRINTING_WORKER' as const, rateBasis: 'PER_DOZEN' as const, rate: '60.0000', alterationRate: '0.0000' },
    { id: 'pgr_stc', stage: 'STITCHING' as const, workerCategory: 'STITCHER' as const, rateBasis: 'PER_DOZEN' as const, rate: '144.0000', alterationRate: '36.0000' },
    { id: 'pgr_pck', stage: 'PACKING' as const, workerCategory: 'PACKER' as const, rateBasis: 'PER_DOZEN' as const, rate: '48.0000', alterationRate: '0.0000' },
  ];

  it('inherits group baseline and applies +₹12/doz and +₹1/pc deltas accurately', () => {
    const prodBStitch = resolveEffectiveStageRate({
      stage: 'STITCHING',
      groupName: 'Kids Lower',
      groupRates,
      productRates: [
        {
          id: 'pr_b_stc',
          stage: 'STITCHING',
          workerCategory: 'STITCHER',
          workerId: null,
          sizeCode: null,
          pricingMode: 'GROUP_DELTA',
          rateBasis: 'PER_DOZEN',
          rate: '156.0000',
          deltaAmount: '12.0000',
          deltaBasis: 'PER_DOZEN',
          overrideReason: 'Zip pocket stitch extra',
          alterationRate: '36.0000',
        },
      ],
    });
    assert.equal(prodBStitch.pricing_mode, 'GROUP_DELTA');
    assert.equal(prodBStitch.rate, 156);
    assert.equal(prodBStitch.rate_per_dozen, 156);
    assert.equal(prodBStitch.rate_per_piece, 13);

    // Delta entered in PER_PIECE (+₹1/pc) converts cleanly into group PER_DOZEN (+₹12/doz)
    const prodPieceDelta = resolveEffectiveStageRate({
      stage: 'STITCHING',
      groupName: 'Kids Lower',
      groupRates,
      productRates: [
        {
          id: 'pr_pc_delta',
          stage: 'STITCHING',
          workerCategory: 'STITCHER',
          workerId: null,
          sizeCode: null,
          pricingMode: 'GROUP_DELTA',
          rateBasis: 'PER_DOZEN',
          rate: '156.0000',
          deltaAmount: '1.0000',
          deltaBasis: 'PER_PIECE',
          overrideReason: '+₹1/pc',
          alterationRate: '0.0000',
        },
      ],
    });
    assert.equal(prodPieceDelta.rate, 156);
    assert.equal(prodPieceDelta.delta_amount, 12);
  });

  it('rejects incompatible PER_LOT conversion and computes exact PER_LOT / PER_DOZEN / PER_PIECE wages', () => {
    assert.throws(() => convertRateBasis(500, 'PER_LOT', 'PER_DOZEN'), /INCOMPATIBLE_RATE_BASIS/);
    assert.equal(calculateStageWage(120, 156, 'PER_DOZEN'), 1560);
    assert.equal(calculateStageWage(100, 13, 'PER_PIECE'), 1300);
    assert.equal(calculateStageWage(100, 850, 'PER_LOT'), 850);
  });

  it('preserves custom size order and prioritizes WORKER > SIZE > PRODUCT snapshot rate resolution', () => {
    const sizes = getProductOrderedSizes({ sizeMode: 'CUSTOM', customSizes: ['16', '18', '20', '18'], sizes: ['S', 'M'] });
    assert.deepEqual(sizes, ['16', '18', '20']);

    const snap = buildLotSnapshot({
      product: {
        id: 'prd_1',
        productGroupId: 'pg_1',
        sizeMode: 'CUSTOM',
        sizeGroupName: 'Custom Sizes',
        customSizes: ['16', '18', '20'],
        sizes: ['16', '18', '20'],
        workflow: { CUTTING: true, PRINTING: false, STITCHING: true, PACKING: true },
        altHoldEnabled: true,
        altHoldQtyCap: 15,
      },
      groupName: 'Kids Lower',
      groupRates,
      productRates: [
        {
          id: 'pr_w',
          stage: 'STITCHING',
          workerCategory: 'STITCHER',
          workerId: 'wrk_vip',
          sizeCode: null,
          pricingMode: 'FIXED_OVERRIDE',
          rateBasis: 'PER_DOZEN',
          rate: '180.0000',
          deltaAmount: '0',
          deltaBasis: null,
          overrideReason: 'Master stitcher rate',
          alterationRate: '40.0000',
        },
      ],
    });

    assert.equal(snap.snapshotMeta.printing_applicable, false);
    assert.equal(snap.snapshotRates.some((r) => r.stage === 'PRINTING'), false);
    const vipRate = resolveRateFromLotSnapshot(snap.snapshotRates, { stage: 'STITCHING', workerId: 'wrk_vip', sizeCode: '18' });
    assert.equal(vipRate.rate, 180);
    const stdRate = resolveRateFromLotSnapshot(snap.snapshotRates, { stage: 'STITCHING', workerId: 'wrk_std', sizeCode: '18' });
    assert.equal(stdRate.rate, 144);
  });
});

describe('WLO Independent Financial Hold Math & Policy Precedence', () => {
  it('enforces WORKER > PRODUCT > STAGE > CATEGORY > Company Default precedence', () => {
    const policy = resolveEffectiveHoldPolicy({
      companyDefaults: { perPieceHoldEnabled: false, perLotHoldEnabled: false },
      overrides: [
        { id: 'ov_cat', scopeType: 'CATEGORY', scopeId: 'STITCHER', scopeLabel: 'Stitchers', perPieceHoldEnabled: true, perLotHoldEnabled: false },
        { id: 'ov_prd', scopeType: 'PRODUCT', scopeId: 'prd_1', scopeLabel: 'KL-102', perPieceHoldEnabled: false, perLotHoldEnabled: true },
        { id: 'ov_wrk', scopeType: 'WORKER', scopeId: 'wrk_1', scopeLabel: 'Raju', perPieceHoldEnabled: true, perLotHoldEnabled: true },
      ],
      workerCategory: 'STITCHER',
      stage: 'STITCHING',
      productId: 'prd_1',
      workerId: 'wrk_1',
    });
    assert.equal(policy.per_piece_hold_enabled, true);
    assert.equal(policy.per_lot_hold_enabled, true);
    assert.equal(policy.matched_scope, 'WORKER: Raju');
  });

  it('never double-counts holds: MAX(perPiece=540, perLot=1800) = 1800, drops to 540 on lot complete', () => {
    const policy = resolveEffectiveHoldPolicy({
      companyDefaults: { perPieceHoldEnabled: true, perLotHoldEnabled: true },
      overrides: [],
    });

    const beforeComplete = computeHoldBreakdown({
      policy,
      netAmount: 1800,
      grossAmount: 1800,
      paidAmount: 0,
      qtyEligible: 150,
      qtyUnresolved: 45, // 45 * 144/12 = 540
      rateSnapshot: 144,
      rateBasis: 'PER_DOZEN',
      lotCompleted: false,
    });
    assert.equal(beforeComplete.per_piece_held_amount, 540);
    assert.equal(beforeComplete.per_lot_held_amount, 1800);
    assert.equal(beforeComplete.held_amount, 1800);
    assert.equal(beforeComplete.payable_amount, 0);

    const afterComplete = computeHoldBreakdown({
      policy,
      netAmount: 1800,
      grossAmount: 1800,
      paidAmount: 0,
      qtyEligible: 150,
      qtyUnresolved: 45,
      rateSnapshot: 144,
      rateBasis: 'PER_DOZEN',
      lotCompleted: true,
    });
    assert.equal(afterComplete.per_piece_held_amount, 540);
    assert.equal(afterComplete.per_lot_held_amount, 0);
    assert.equal(afterComplete.held_amount, 540);
    assert.equal(afterComplete.payable_amount, 1260);
  });

  it('reconciles multi-entry worker/lot holds to MIN(totalUnpaid, MAX(totalPerPiece, totalPerLot)) with 0.00 drift', () => {
    // Entry 1: net=1000, paid=0, perPiece=500, perLot=0, entryHeld=500
    // Entry 2: net=800, paid=0, perPiece=0, perLot=800, entryHeld=800
    // Naive sum = 1300; invariant MAX(500, 800) = 800 capped at totalUnpaid (1800)
    const entries = [
      {
        id: 'wel_1',
        netDec: new Decimal('1000.00'),
        paidDec: new Decimal('0.00'),
        unpaidDec: new Decimal('1000.00'),
        perPieceDec: new Decimal('500.00'),
        perLotDec: new Decimal('0.00'),
        heldDec: new Decimal('500.00'),
      },
      {
        id: 'wel_2',
        netDec: new Decimal('800.00'),
        paidDec: new Decimal('0.00'),
        unpaidDec: new Decimal('800.00'),
        perPieceDec: new Decimal('0.00'),
        perLotDec: new Decimal('800.00'),
        heldDec: new Decimal('800.00'),
      },
    ];
    const res = reconcileLotWorkerHoldEntries(entries);
    assert.equal(res.lotEffectiveHeld.toNumber(), 800);
    assert.equal(res.sumEntryHeld.toNumber(), 1300);
    assert.equal(res.adjustedEntries.length, 2);

    const sumNextHeld = res.adjustedEntries.reduce((acc, e) => acc.plus(e.nextHeld), new Decimal(0));
    assert.equal(sumNextHeld.toFixed(2), '800.00');
    for (const adj of res.adjustedEntries) {
      const src = entries.find((e) => e.id === adj.id)!;
      assert.equal(adj.nextHeld.plus(adj.nextPayable).plus(src.paidDec).toFixed(2), src.netDec.toFixed(2));
    }
  });
});

describe('WLO Payment Settlement & CSV Export', () => {
  it('enforces maxAdvanceRecoveryPct cap unless supervisor override is granted', () => {
    const earningRows = [{ id: 'wel_1', payableAmount: '1000.00', paidAmount: '0.00', heldAmount: '0.00' }];
    const openAdvanceRows = [{ id: 'adv_1', remainingAmount: '800.00', recoveredAmount: '0.00' }];

    assert.throws(
      () =>
        planWorkerPaymentSettlement({
          cashPaid: 400,
          advanceRecovered: 600, // 60% > 50% cap
          maxAdvanceRecoveryPct: 50,
          allowPartialPayments: true,
          allowRecoveryOverride: false,
          earningRows,
          openAdvanceRows,
        }),
      (err: unknown) => err instanceof SettlementValidationError && err.code === 'ADVANCE_RECOVERY_CAP_EXCEEDED'
    );

    const overridden = planWorkerPaymentSettlement({
      cashPaid: 400,
      advanceRecovered: 600,
      maxAdvanceRecoveryPct: 50,
      allowPartialPayments: true,
      allowRecoveryOverride: true,
      earningRows,
      openAdvanceRows,
    });
    assert.equal(overridden.grossSettled, 1000);
    assert.equal(overridden.nextWorkerAdvanceBalance, 200);
    assert.equal(overridden.earningAllocations[0].nextStatus, 'PAID');
  });

  it('produces UTF-8 BOM CSV and escapes commas, quotes, and newlines properly', () => {
    const csv = toUtf8BomCsv(['Worker', 'Notes'], [['Raju, Stitcher', 'Line "1"\nNote']]);
    assert.ok(csv.startsWith('\uFEFFWorker,Notes\r\n'));
    assert.ok(csv.includes('"Raju, Stitcher","Line ""1""\nNote"'));
  });
});

describe('WLO Workflow Guards, Snapshot Safety & Capped Penalty Math', () => {
  it('refuses to leak another worker override and resolveBaseStageRateFromSnapshot skips overrides', () => {
    const onlyVip = [
      {
        rate_id: 'r_vip',
        stage: 'STITCHING' as const,
        worker_category: 'STITCHER' as const,
        worker_id: 'wrk_vip',
        size_code: null,
        rate_basis: 'PER_DOZEN' as const,
        rate: 200,
        rate_per_dozen: 200,
        rate_per_piece: 16.6667,
        delta_amount: 0,
        alteration_rate: 50,
        pricing_mode: 'FIXED_OVERRIDE' as const,
        source: 'PRODUCT_WORKER',
        explain: 'VIP rate',
      },
    ];
    assert.throws(
      () => resolveRateFromLotSnapshot(onlyVip, { stage: 'STITCHING', workerId: 'wrk_other', sizeCode: 'M' }),
      /RATE_NOT_CONFIGURED/
    );
    assert.equal(resolveBaseStageRateFromSnapshot(onlyVip, 'STITCHING'), null);

    const mixed = [
      ...onlyVip,
      {
        rate_id: 'r_base',
        stage: 'STITCHING' as const,
        worker_category: 'STITCHER' as const,
        worker_id: null,
        size_code: null,
        rate_basis: 'PER_DOZEN' as const,
        rate: 144,
        rate_per_dozen: 144,
        rate_per_piece: 12,
        delta_amount: 0,
        alteration_rate: 36,
        pricing_mode: 'INHERIT_GROUP' as const,
        source: 'PRODUCT_BASE',
        explain: 'Base group rate',
      },
    ];
    assert.equal(resolveBaseStageRateFromSnapshot(mixed, 'STITCHING')?.rate, 144);
  });

  it('flags STAGE_ORDER_WARNING and SIZE_QTY_EXCEEDED and skips Printing when disabled', () => {
    const w1 = evaluateStageFlowWarnings({
      stage: 'STITCHING',
      qty: 60,
      sizeCode: 'M',
      workflow: { CUTTING: true, PRINTING: false, STITCHING: true, PACKING: true },
      lotSizes: { M: 50, L: 50 },
      existingStageTotals: { CUTTING: 40, PRINTING: 0, STITCHING: 0 },
      existingSizeStageQty: 0,
    });
    assert.ok(w1.some((w) => w.code === 'STAGE_ORDER_WARNING' && w.upstream_stage === 'CUTTING'));
    assert.ok(w1.some((w) => w.code === 'SIZE_QTY_EXCEEDED' && w.size_code === 'M'));

    const w2 = evaluateStageFlowWarnings({
      stage: 'STITCHING',
      qty: 40,
      sizeCode: 'M',
      workflow: { CUTTING: true, PRINTING: false, STITCHING: true, PACKING: true },
      lotSizes: { M: 50, L: 50 },
      existingStageTotals: { CUTTING: 40, PRINTING: 0, STITCHING: 0 },
      existingSizeStageQty: 0,
    });
    assert.equal(w2.length, 0);
  });

  it('caps penalty deductions at unpaid earnings and marks unattributed cleanly', () => {
    const applied = computeCappedPenaltyDeduction({
      requestedPenalty: 50,
      hasTargetLedgerRow: true,
      grossAmount: 500,
      currentPenalty: 0,
      paidAmount: 200,
    });
    assert.equal(applied.attributionStatus, 'APPLIED');
    assert.equal(applied.actualDeducted, 50);
    assert.equal(applied.nextNetAmount, 450);

    const capped = computeCappedPenaltyDeduction({
      requestedPenalty: 400,
      hasTargetLedgerRow: true,
      grossAmount: 500,
      currentPenalty: 0,
      paidAmount: 350,
    });
    assert.equal(capped.attributionStatus, 'CAPPED_AT_UNPAID');
    assert.equal(capped.actualDeducted, 150);
    assert.equal(capped.nextNetAmount, 350); // Never drops below paidAmount

    const unattr = computeCappedPenaltyDeduction({
      requestedPenalty: 100,
      hasTargetLedgerRow: false,
    });
    assert.equal(unattr.attributionStatus, 'UNATTRIBUTED');
    assert.equal(unattr.actualDeducted, 0);
  });
});

