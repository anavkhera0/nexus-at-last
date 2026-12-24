import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  NAV_GROUPS,
  findNavGroupByView,
  getNextGroupView,
  getNextSubTabView,
  resolveGroupView,
  shouldIgnoreGlobalArrowNav,
} from './navigation.ts';

describe('5-Section Sidebar Navigation & Arrow-Key Logic', () => {
  it('maps all 10 views cleanly across exactly 5 sidebar sections', () => {
    assert.equal(NAV_GROUPS.length, 5);
    assert.deepEqual(
      NAV_GROUPS.map((g) => g.label),
      ['Dashboard', 'Operations', 'Quality & Balance', 'Pay', 'Admin']
    );

    const allIds = NAV_GROUPS.flatMap((g) => g.tabs.map((t) => t.id));
    assert.equal(allIds.length, 10);
    assert.equal(new Set(allIds).size, 10);

    assert.equal(findNavGroupByView('production').group.id, 'operations');
    assert.equal(findNavGroupByView('packer-balance').group.id, 'quality');
    assert.equal(findNavGroupByView('payroll').group.id, 'pay');
    assert.equal(findNavGroupByView('reports').group.id, 'admin');
    assert.equal(findNavGroupByView('settings').group.id, 'admin');
  });

  it('cycles sidebar sections with wrapping and restores remembered sub-tabs', () => {
    const remembered = { operations: 'production' as const, admin: 'settings' as const };
    assert.equal(resolveGroupView('operations', remembered), 'production');
    assert.equal(resolveGroupView('pay', remembered), 'worker-pay');

    // Wrap up from Dashboard -> Admin (remembered Settings)
    assert.equal(getNextGroupView('dashboard', remembered, -1), 'settings');
    // Move down from Dashboard -> Operations (remembered Production)
    assert.equal(getNextGroupView('dashboard', remembered, 1), 'production');
    // Wrap down from Admin -> Dashboard
    assert.equal(getNextGroupView('reports', remembered, 1), 'dashboard');
  });

  it('cycles sub-tabs left/right inside grouped sections and no-ops on Dashboard', () => {
    assert.equal(getNextSubTabView('dashboard', 1), null);
    assert.equal(getNextSubTabView('dashboard', -1), null);

    assert.equal(getNextSubTabView('lots', 1), 'production');
    assert.equal(getNextSubTabView('lots', -1), 'production');
    assert.equal(getNextSubTabView('production', 1), 'lots');

    assert.equal(getNextSubTabView('masters', 1), 'reports');
    assert.equal(getNextSubTabView('reports', 1), 'settings');
    assert.equal(getNextSubTabView('settings', 1), 'masters');
    assert.equal(getNextSubTabView('masters', -1), 'settings');
  });

  it('suppresses arrow-key navigation in inputs, selects, modals, modifiers, and open overlays', () => {
    assert.equal(shouldIgnoreGlobalArrowNav({ key: 'ArrowDown', target: { tagName: 'DIV' } }, false), false);
    assert.equal(shouldIgnoreGlobalArrowNav({ key: 'ArrowRight', target: { tagName: 'BUTTON' } }, false), false);

    assert.equal(shouldIgnoreGlobalArrowNav({ key: 'ArrowDown', target: { tagName: 'INPUT' } }, false), true);
    assert.equal(shouldIgnoreGlobalArrowNav({ key: 'ArrowLeft', target: { tagName: 'TEXTAREA' } }, false), true);
    assert.equal(shouldIgnoreGlobalArrowNav({ key: 'ArrowUp', target: { tagName: 'SELECT' } }, false), true);
    assert.equal(shouldIgnoreGlobalArrowNav({ key: 'ArrowRight', target: { tagName: 'DIV', isContentEditable: true } }, false), true);
    assert.equal(shouldIgnoreGlobalArrowNav({ key: 'ArrowDown', ctrlKey: true, target: { tagName: 'DIV' } }, false), true);
    assert.equal(shouldIgnoreGlobalArrowNav({ key: 'ArrowDown', altKey: true, target: { tagName: 'DIV' } }, false), true);
    assert.equal(shouldIgnoreGlobalArrowNav({ key: 'ArrowDown', target: { tagName: 'DIV' } }, true), true);
    assert.equal(shouldIgnoreGlobalArrowNav({ key: 'ArrowDown', defaultPrevented: true, target: { tagName: 'DIV' } }, false), true);
    assert.equal(shouldIgnoreGlobalArrowNav({ key: 'Enter', target: { tagName: 'DIV' } }, false), true);
  });
});
