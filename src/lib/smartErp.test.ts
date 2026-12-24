import assert from 'node:assert/strict';
import test from 'node:test';
import {
  alertSignature,
  buildDatePresetRange,
  buildExportFilename,
  buildWorkerSummaryText,
  companyScopedStorageKey,
  computeEvenSizeSplit,
  computeSteppedNumber,
  createIdempotencyKey,
  filterAndRankCommands,
  formatDozenHint,
  inferAlertTarget,
  normalizeAlertLevel,
  rankSmartAlerts,
  sanitizeCsvCell,
  suggestCompanyShortCode,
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
});
