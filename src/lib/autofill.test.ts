import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computePayrollSuggestions,
  computeProportionalStitcherSplits,
  computeRemainingStageQty,
  resolveDefectPenaltyPreview,
  resolvePreferredPaymentMode,
  resolveSuggestedCutter,
  suggestGroupCode,
  suggestOpenSize,
  suggestReasonCode,
  suggestSkuFromName,
  suggestWorkerCode,
} from './autofill';

const cutters = [
  { worker_id: 'c1', code: 'CT-1', name: 'Ramesh', primary_category: 'CUTTER', cutter_lot_range_start: 1, cutter_lot_range_end: 50, active: 1 },
  { worker_id: 'c2', code: 'CT-2', name: 'Suresh', primary_category: 'CUTTER', cutter_lot_range_start: 51, cutter_lot_range_end: 100, active: 1 },
];

test('resolveSuggestedCutter prioritizes lot range > product default > recent > fallback', () => {
  assert.equal(
    resolveSuggestedCutter({ lotNumber: 'LOT-075', cutters, productDefaultCutterId: 'c1', recentCutterIds: ['c1'] }).cutter?.worker_id,
    'c2'
  );
  assert.equal(
    resolveSuggestedCutter({ lotNumber: 'LOT-250', cutters, productDefaultCutterId: 'c2', recentCutterIds: ['c1'] }).source,
    'PRODUCT_DEFAULT'
  );
  assert.equal(
    resolveSuggestedCutter({ lotNumber: 'LOT-250', cutters, productDefaultCutterId: null, recentCutterIds: ['c2'] }).source,
    'RECENT'
  );
  assert.equal(
    resolveSuggestedCutter({ lotNumber: 'LOT-250', cutters, productDefaultCutterId: null, recentCutterIds: [] }).source,
    'FALLBACK'
  );
});

test('computeRemainingStageQty ignores reversed entries', () => {
  const res = computeRemainingStageQty(
    120,
    [
      { stage: 'STITCHING', size_code: 'M', assigned_qty: 40, status: 'COMPLETED' },
      { stage: 'STITCHING', size_code: 'L', assigned_qty: 30, status: 'REVERSED' },
      { stage: 'CUTTING', size_code: 'ALL', assigned_qty: 120, status: 'COMPLETED' },
    ],
    'STITCHING'
  );
  assert.deepEqual(res, { loggedQty: 40, remainingQty: 80 });
});

test('suggestOpenSize picks single remaining open size automatically', () => {
  const res = suggestOpenSize(
    { S: 20, M: 30 },
    [{ stage: 'STITCHING', size_code: 'S', assigned_qty: 20, status: 'COMPLETED' }],
    'STITCHING'
  );
  assert.equal(res.sizeCode, 'M');
  assert.equal(res.remainingBySize.S, 0);
  assert.equal(res.remainingBySize.M, 30);
});

test('computeProportionalStitcherSplits preserves exact integer sum', () => {
  const split = computeProportionalStitcherSplits(
    [
      { worker_id: 's1', qty: 70 },
      { worker_id: 's2', qty: 30 },
      { worker_id: 's3', qty: 10 },
    ],
    11
  );
  const total = Object.values(split).reduce((a, b) => a + b, 0);
  assert.equal(total, 11);
  assert.ok(split.s1 > split.s2 && split.s2 > split.s3);
});

test('resolveDefectPenaltyPreview links reason default rule and calculates exact rupee amount', () => {
  const preview = resolveDefectPenaltyPreview({
    defectiveQty: 4,
    defectReasonName: 'Torn Fabric',
    selectedRuleId: '',
    reasons: [
      {
        reason_id: 'r1',
        reason_type: 'DEFECT',
        code: 'DF-1',
        name: 'Torn Fabric',
        penalty_mode: 'PER_PIECE',
        penalty_amount: 15,
        default_penalty_rule_id: 'pr1',
        active: 1,
      },
    ],
    penaltyRules: [
      {
        penalty_rule_id: 'pr1',
        product_id: null,
        stage: 'PACKING',
        defect_category: 'Fabric Tear',
        penalty_basis: 'PER_PIECE',
        penalty_amount: 12.5,
        active: 1,
      },
    ],
  });
  assert.equal(preview.source, 'REASON_DEFAULT');
  assert.equal(preview.rule?.penalty_rule_id, 'pr1');
  assert.equal(preview.estimatedAmount, 50);
});

test('computePayrollSuggestions respects recovery cap and decimal precision', () => {
  const res = computePayrollSuggestions({
    payableTotal: 1000.5,
    advanceBalance: 800,
    maxRecoveryPct: 50,
  });
  assert.equal(res.maxAllowedRecovery, 500.25);
  assert.deepEqual(res.fullWithMaxRecovery, { cash: 500.25, recovery: 500.25 });
  assert.deepEqual(res.fullCashOnly, { cash: 1000.5, recovery: 0 });
});

test('resolvePreferredPaymentMode prioritizes worker default over last used and company default', () => {
  assert.deepEqual(
    resolvePreferredPaymentMode({ workerPreferredMode: 'UPI', lastUsedMode: 'Bank', availableModes: ['Cash', 'Bank', 'UPI'] }),
    { mode: 'UPI', source: 'WORKER_DEFAULT' }
  );
  assert.deepEqual(
    resolvePreferredPaymentMode({ workerPreferredMode: 'Cheque', lastUsedMode: 'Bank', availableModes: ['Cash', 'Bank', 'UPI'] }),
    { mode: 'Bank', source: 'LAST_USED' }
  );
  assert.deepEqual(
    resolvePreferredPaymentMode({ workerPreferredMode: null, lastUsedMode: null, availableModes: ['Cash', 'Bank'] }),
    { mode: 'Cash', source: 'COMPANY_DEFAULT' }
  );
});

test('code suggestion helpers generate clean unique sequential codes', () => {
  assert.equal(suggestSkuFromName('Kids Cotton Jogger', ['KCJ-01']), 'KCJ-02');
  assert.equal(suggestSkuFromName('Hoodie', []), 'HOOD-01');
  assert.equal(suggestGroupCode('Kids Wear', ['PG-KIDWEA']), 'PG-KIDWEA-02');
  assert.equal(suggestGroupCode('Winter', []), 'PG-WINTER');
  assert.equal(suggestWorkerCode('CUTTER', ['CUT-01', 'CUT-04', 'ST-09']), 'CUT-05');
  assert.equal(suggestWorkerCode('PACKER', []), 'PK-01');
  assert.equal(suggestReasonCode('ALTERATION', 'Loose Seam', ['ALT-LOOSEA']), 'ALT-LOOSEA-02');
  assert.equal(suggestReasonCode('DEFECT', 'Torn', []), 'DEF-TORN');
});

