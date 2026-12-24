import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateStageEarnings,
  computeSizeQuantitiesSummary,
  computeStandardLabourCost,
  convertRateDisplay,
  distributeTotalAcrossSizes,
  evaluateCalcExpression,
  extractLotNumericPart,
  findMatchingCutter,
  formatRatePair,
  isValidEmail,
  isValidShortCode,
  normalizeShortCode,
  parseProductsCsv,
  validatePackingSplit,
} from './validation';

test('short code normalization and validation', () => {
  assert.equal(normalizeShortCode(' deva_01! '), 'DEVA_01');
  assert.equal(isValidShortCode('DEVA'), true);
  assert.equal(isValidShortCode('A'), false);
});

test('email validation allows blank optional email', () => {
  assert.equal(isValidEmail(''), true);
  assert.equal(isValidEmail('ops@devacollection.in'), true);
  assert.equal(isValidEmail('invalid-email'), false);
});

test('rate basis earnings calculation', () => {
  assert.equal(calculateStageEarnings(100, 12, 'PER_PIECE'), 1200);
  assert.equal(calculateStageEarnings(24, 180, 'PER_DOZEN'), 360);
  assert.equal(calculateStageEarnings(100, 500, 'PER_LOT'), 500);
  assert.equal(calculateStageEarnings(0, 12, 'PER_PIECE'), 0);
  assert.equal(calculateStageEarnings(10, 0, 'PER_PIECE'), 0);
});

test('rate display conversion & formatting pairs', () => {
  assert.equal(convertRateDisplay(144, 'PER_DOZEN', 'PER_PIECE'), 12);
  assert.equal(convertRateDisplay(13, 'PER_PIECE', 'PER_DOZEN'), 156);
  assert.equal(formatRatePair(156, 'PER_DOZEN'), '₹156/doz (₹13/pc)');
  assert.equal(formatRatePair(12, 'PER_PIECE'), '₹12/pc (₹144/doz)');
  assert.equal(formatRatePair(500, 'PER_LOT'), '₹500/lot');
});

test('safe arithmetic calculator expression evaluator handles math without eval', () => {
  assert.deepEqual(evaluateCalcExpression('=12*20'), { ok: true, value: 240 });
  assert.deepEqual(evaluateCalcExpression('(100+20)/12'), { ok: true, value: 10 });
  assert.deepEqual(evaluateCalcExpression('500 - 45*2'), { ok: true, value: 410 });
  assert.equal(evaluateCalcExpression('10/0').ok, false);
  assert.equal(evaluateCalcExpression('alert(1)').ok, false);
});

test('cutter lot range auto-match finds matching active cutter', () => {
  assert.equal(extractLotNumericPart('LOT-088'), 88);
  const cutters = [
    { worker_id: 'w1', name: 'Cutter One', primary_category: 'CUTTER', active: 1, cutter_lot_range_start: 1, cutter_lot_range_end: 50 },
    { worker_id: 'w2', name: 'Cutter Two', primary_category: 'CUTTER', active: 1, cutter_lot_range_start: 51, cutter_lot_range_end: 150 },
    { worker_id: 'w3', name: 'Inactive Cutter', primary_category: 'CUTTER', active: 0, cutter_lot_range_start: 1, cutter_lot_range_end: 200 },
  ];
  assert.equal(findMatchingCutter('LOT-067', cutters)?.worker_id, 'w2');
  assert.equal(findMatchingCutter('LOT-025', cutters)?.worker_id, 'w1');
  assert.equal(findMatchingCutter('LOT-999', cutters), null);
});

test('size distribution, dozens calculation, and packing 3-way split invariant', () => {
  const dist = distributeTotalAcrossSizes(['22/26', '28/32', '34/38'], 1000, 'EVEN');
  assert.equal(dist['22/26'] + dist['28/32'] + dist['34/38'], 1000);
  const summary = computeSizeQuantitiesSummary(dist);
  assert.equal(summary.totalPieces, 1000);
  assert.equal(summary.totalDozens, 83.33);

  assert.equal(validatePackingSplit(1000, 940, 50, 10).valid, true);
  assert.equal(validatePackingSplit(1000, 940, 50, 5).remaining, 5);
  assert.equal(validatePackingSplit(1000, 940, 50, 20).valid, false);
});

test('standard labour cost respects printing_applicable flag', () => {
  const costWithPrint = computeStandardLabourCost(
    [
      { stage: 'CUTTING', rate_basis: 'PER_PIECE', rate: 2 },
      { stage: 'STITCHING', rate_basis: 'PER_DOZEN', rate: 24 },
      { stage: 'PACKING', rate_basis: 'PER_PIECE', rate: 1.5 },
    ],
    true
  );
  assert.deepEqual(costWithPrint.missingStages, ['PRINTING']);
  assert.equal(costWithPrint.perPiece, 5.5);
  assert.equal(costWithPrint.perDozen, 66);

  const costNoPrint = computeStandardLabourCost(
    [
      { stage: 'CUTTING', rate_basis: 'PER_PIECE', rate: 2 },
      { stage: 'STITCHING', rate_basis: 'PER_DOZEN', rate: 24 },
      { stage: 'PACKING', rate_basis: 'PER_PIECE', rate: 1.5 },
    ],
    false
  );
  assert.deepEqual(costNoPrint.missingStages, []);
});

test('CSV master product parser handles header and pipe sizes', () => {
  const rows = parseProductsCsv(
    'SKU,Name,Category,Sizes,SellingPrice\nkl-1,Kids Lower,Finished Goods,22/26|28/32|34/38,280\npt-2,Polo Shirt,Apparel,S|M|L,420'
  );
  assert.equal(rows.length, 2);
  assert.equal(rows[0].sku, 'KL-1');
  assert.deepEqual(rows[0].sizes, ['22/26', '28/32', '34/38']);
  assert.equal(rows[1].selling_price, 420);
});
