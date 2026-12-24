import assert from 'node:assert/strict';
import test from 'node:test';
import {
  aggregateStitcherTotals,
  alertSignature,
  buildDatePresetRange,
  buildExportFilename,
  buildWorkerSummaryText,
  companyScopedStorageKey,
  computeEvenSizeSplit,
  computeLotAgeDays,
  computeMaxFlaggableAlteration,
  computeRemainingBySizeForStage,
  computeSteppedNumber,
  createIdempotencyKey,
  estimateLotLabourCost,
  filterAndRankCommands,
  formatDozenHint,
  getMissingBaseRateStages,
  inferAlertTarget,
  isLotLockedStatus,
  normalizeAlertLevel,
  rankSmartAlerts,
  resolveLotNextAction,
  sanitizeCsvCell,
  suggestCompanyShortCode,
  validateCustomStitcherAllocations,
  type CommandPaletteItem,
} from './smartErp';

test('companyScopedStorageKey isolates keys safely per company', () => {
  const a = companyScopedStorageKey('comp-alpha', 'recent_lot_cutters');
  const b = companyScopedStorageKey('comp-beta', 'recent_lot_cutters');
  assert.notEqual(a, b);
  assert.equal(a, 'nexus_c_comp-alpha_recent_lot_cutters');
  assert.equal(companyScopedStorageKey(null, 'recent'), 'nexus_c_global_recent');
});

test('rankSmartAlerts prioritizes critical > warn > info and count tie-break', () => {
  const ranked = rankSmartAlerts([
    { id: 'i1', title: 'Info', detail: '', level: 'info', count: 5 },
    { id: 'w1', title: 'Warn low', detail: '', level: 'warning', count: 1 },
    { id: 'c1', title: 'Crit', detail: '', level: 'critical', count: 2 },
    { id: 'w2', title: 'Warn high', detail: '', level: 'warn', count: 4 },
  ]);
  assert.deepEqual(
    ranked.map((r) => r.id),
    ['c1', 'w2', 'w1', 'i1']
  );
  assert.equal(normalizeAlertLevel('ERROR'), 'critical');
  assert.equal(alertSignature({ id: 'x', title: 'Hold', detail: '', count: 3 }), 'x|3|Hold');
});

test('inferAlertTarget maps operational alerts to deep links', () => {
  assert.equal(inferAlertTarget({ id: 'a', title: 'Pending alterations', detail: '', level: 'warn' }).view, 'alteration');
  assert.equal(inferAlertTarget({ id: 'b', title: 'Active wage holds', detail: '', level: 'critical' }).view, 'worker-pay');
  assert.equal(inferAlertTarget({ id: 'c', title: 'Packer FIFO variance', detail: '', level: 'warn' }).view, 'packer-balance');
  assert.equal(inferAlertTarget({ id: 'd', title: 'Missing product rates', detail: '', level: 'warn' }).view, 'masters');
  assert.equal(
    inferAlertTarget({ id: 'e', title: 'Custom', detail: '', level: 'info', target_view: 'lots', target_id: 'lot-9' }).lotId,
    'lot-9'
  );
});

test('filterAndRankCommands ranks exact code matches and actions first', () => {
  const items: CommandPaletteItem[] = [
    { id: 's1', group: 'Screens', title: 'Lots', view: 'lots' },
    { id: 'l1', group: 'Lots', title: 'LOT-042 Cotton Shirt', code: 'LOT-042', lotId: '42', view: 'lots' },
    { id: 'q1', group: 'Quick Actions', title: 'Create New Lot', actionId: 'new-lot' },
  ];
  const exact = filterAndRankCommands(items, 'LOT-042');
  assert.equal(exact[0]?.id, 'l1');

  const emptyQuery = filterAndRankCommands(items, '');
  assert.equal(emptyQuery[0]?.id, 'q1');
});

test('computeSteppedNumber and formatDozenHint handle dozen math cleanly', () => {
  assert.equal(computeSteppedNumber(10, 12, 0, 100, true), 22);
  assert.equal(computeSteppedNumber(5, -12, 0, 100, true), 0);
  assert.equal(computeSteppedNumber(95, 12, 0, 100, true), 100);
  assert.equal(formatDozenHint(11), null);
  assert.equal(formatDozenHint(24), '2 dz');
  assert.equal(formatDozenHint(30), '2 dz 6 pc');
});

test('sanitizeCsvCell prevents formula injection and quotes safely', () => {
  assert.equal(sanitizeCsvCell('=SUM(A1:A2)'), "'=SUM(A1:A2)");
  assert.equal(sanitizeCsvCell('+cmd|calc'), "'+cmd|calc");
  assert.equal(sanitizeCsvCell('@evil'), "'@evil");
  assert.equal(sanitizeCsvCell('Cotton, 40"'), '"Cotton, 40"""');
  assert.equal(sanitizeCsvCell('Safe text'), 'Safe text');
});

test('suggestCompanyShortCode, buildDatePresetRange, computeEvenSizeSplit, summary & idempotency', () => {
  assert.equal(suggestCompanyShortCode('Arya Garments'), 'ARYAGA');
  assert.equal(suggestCompanyShortCode('Royal Stitch Works'), 'RSW');
  assert.equal(suggestCompanyShortCode('Nexus'), 'NEXUS');

  const now = new Date(2026, 11, 24);
  assert.deepEqual(buildDatePresetRange('today', now), { from: '2026-12-24', to: '2026-12-24' });
  assert.deepEqual(buildDatePresetRange('7d', now), { from: '2026-12-18', to: '2026-12-24' });
  assert.deepEqual(buildDatePresetRange('month', now), { from: '2026-12-01', to: '2026-12-24' });
  assert.deepEqual(buildDatePresetRange('all', now), { from: '', to: '' });

  assert.deepEqual(computeEvenSizeSplit(10, 3), [4, 3, 3]);
  assert.equal(buildExportFilename('ARYA', 'worker-pay', '2026-12-01', '2026-12-24'), 'arya-worker-pay-2026-12-01_to_2026-12-24.csv');

  const summary = buildWorkerSummaryText({
    companyName: 'Arya Garments',
    workerName: 'Ramesh',
    workerCode: 'W-01',
    gross: 1800,
    held: 200,
    advances: 300,
    paid: 500,
    netPayable: 800,
  });
  assert.match(summary, /Ramesh \(W-01\)/);
  assert.match(summary, /Net Payable: ₹800/);

  const k1 = createIdempotencyKey('pay');
  const k2 = createIdempotencyKey('pay');
  assert.ok(k1.startsWith('pay_'));
  assert.notEqual(k1, k2);

  const est = estimateLotLabourCost(
    120,
    { CUTTING: true, PRINTING: false, STITCHING: true, PACKING: true },
    0,
    [
      { stage: 'CUTTING', rate_basis: 'PER_DOZEN', rate: 12 },
      { stage: 'STITCHING', rate_basis: 'PER_PIECE', rate: 5 },
      { stage: 'PACKING', rate_basis: 'PER_LOT', rate: 100 },
    ]
  );
  assert.equal(est.total, 820);
  assert.equal(est.perDozen, 82);
  assert.deepEqual(est.missingStages, []);

  const estMissing = estimateLotLabourCost(60, undefined, 1, [
    { stage: 'CUTTING', rate_basis: 'PER_DOZEN', rate: 10 },
  ]);
  assert.deepEqual(estMissing.missingStages, ['PRINTING', 'STITCHING', 'PACKING']);

  assert.equal(computeLotAgeDays('2026-12-20T00:00:00.000Z', new Date('2026-12-24T12:00:00.000Z')), 4);
  assert.equal(computeLotAgeDays(null), 0);
});

test('lot operations helpers aggregate stitchers, sizes, flags, allocations, and next action', () => {
  assert.equal(isLotLockedStatus('COMPLETED'), true);
  assert.equal(isLotLockedStatus('CLOSED'), true);
  assert.equal(isLotLockedStatus('IN_PROGRESS'), false);

  const agg = aggregateStitcherTotals([
    { worker_id: 'w1', worker_name: 'Ali', worker_code: 'ST-01', qty: 40 },
    { worker_id: 'w2', worker_name: 'Bala', worker_code: 'ST-02', qty: 30 },
    { worker_id: 'w1', worker_name: 'Ali', worker_code: 'ST-01', qty: 20 },
  ]);
  assert.deepEqual(
    agg.map((a) => [a.worker_id, a.qty]),
    [
      ['w1', 60],
      ['w2', 30],
    ]
  );

  const sizeProg = computeRemainingBySizeForStage(
    { S: 20, M: 30, L: 50 },
    [
      { stage: 'CUTTING', size_code: 'S', assigned_qty: 20, status: 'COMPLETED' },
      { stage: 'CUTTING', size_code: 'M', assigned_qty: 10, status: 'COMPLETED' },
      { stage: 'CUTTING', size_code: 'M', assigned_qty: 15, status: 'REVERSED' },
      { stage: 'CUTTING', size_code: 'ALL', assigned_qty: 5, status: 'COMPLETED' },
    ],
    'CUTTING'
  );
  assert.equal(sizeProg.lotWideLogged, 5);
  assert.deepEqual(
    sizeProg.rows.map((r) => [r.size, r.logged, r.remaining]),
    [
      ['S', 20, 0],
      ['M', 10, 20],
      ['L', 0, 50],
    ]
  );

  assert.deepEqual(
    computeMaxFlaggableAlteration(10, [
      { qty: 4, returned_qty: 1, status: 'PARTIALLY_RETURNED' },
      { qty: 5, returned_qty: 5, status: 'CORRECTED_RETURNED' },
    ]),
    { alreadyFlagged: 3, maxAllowable: 7 }
  );

  assert.equal(validateCustomStitcherAllocations([{ stitcher_id: 'w1', qty: 3 }, { stitcher_id: 'w2', qty: 2 }], 5).valid, true);
  assert.equal(validateCustomStitcherAllocations([{ stitcher_id: 'w1', qty: 3 }], 5).valid, false);
  assert.equal(validateCustomStitcherAllocations([{ stitcher_id: 'w1', qty: -1 }], 0).valid, false);

  assert.equal(
    resolveLotNextAction({
      lot_id: 'l1',
      lot_number: 'LOT-001',
      status: 'IN_PROGRESS',
      printing_applicable: 0,
      stage_progress: { CUTTING: 60, STITCHING: 0, PACKING: 0 },
    }).stage,
    'STITCHING'
  );
  assert.equal(
    resolveLotNextAction({
      lot_id: 'l1',
      lot_number: 'LOT-001',
      status: 'IN_PROGRESS',
      printing_applicable: 0,
      stage_progress: { CUTTING: 60, STITCHING: 60, PACKING: 60 },
      packer_outstanding: 4,
    }).view,
    'packer-balance'
  );
  assert.equal(
    resolveLotNextAction({
      lot_id: 'l1',
      lot_number: 'LOT-001',
      status: 'IN_PROGRESS',
      printing_applicable: 0,
      stage_progress: { CUTTING: 60, STITCHING: 60, PACKING: 60 },
      packer_outstanding: 0,
      pending_alteration: 0,
      completion_gate: { eligible: true, blockers: [] },
    }).kind,
    'complete'
  );
  assert.deepEqual(
    getMissingBaseRateStages({
      printing_applicable: 0,
      rates: [{ stage: 'CUTTING', rate_basis: 'PER_DOZEN', rate: 10 }],
    }),
    ['STITCHING', 'PACKING']
  );
});

