import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CompanyScopedApiCache,
  getInvalidationPrefixesForMutation,
  isCacheableGetPath,
} from './apiCache';

test('isCacheableGetPath excludes auth/session, backup, audit, and live search routes', () => {
  assert.equal(isCacheableGetPath('/products'), true);
  assert.equal(isCacheableGetPath('/lots?status=IN_PROGRESS'), true);
  assert.equal(isCacheableGetPath('/dashboard'), true);
  assert.equal(isCacheableGetPath('/session'), false);
  assert.equal(isCacheableGetPath('/session/connect'), false);
  assert.equal(isCacheableGetPath('/backups'), false);
  assert.equal(isCacheableGetPath('/backup/export'), false);
  assert.equal(isCacheableGetPath('/audit'), false);
  assert.equal(isCacheableGetPath('/search?q=abc'), false);
});

test('CompanyScopedApiCache isolates data per company and clears on switch', () => {
  const cache = new CompanyScopedApiCache();
  cache.setActiveCompany('c1');
  cache.set('c1', '/products', { products: ['A'] });
  assert.deepEqual(cache.get('c1', '/products')?.value, { products: ['A'] });
  assert.equal(cache.get('c2', '/products'), null);

  // Switching active company wipes prior company cache to guarantee zero leakage
  assert.equal(cache.setActiveCompany('c2'), true);
  assert.equal(cache.get('c1', '/products'), null);
  assert.equal(cache.size, 0);
});

test('CompanyScopedApiCache tracks fresh vs stale and expires after staleMs', () => {
  let now = 1000;
  const cache = new CompanyScopedApiCache({ freshMs: 500, staleMs: 2000, now: () => now });
  cache.set('c1', '/dashboard', { total: 10 });

  now = 1400;
  assert.deepEqual(cache.get('c1', '/dashboard'), { value: { total: 10 }, isFresh: true });

  now = 1600;
  assert.deepEqual(cache.get('c1', '/dashboard'), { value: { total: 10 }, isFresh: false });

  now = 3100;
  assert.equal(cache.get('c1', '/dashboard'), null);
});

test('CompanyScopedApiCache evicts least recently used entries at maxEntries', () => {
  const cache = new CompanyScopedApiCache({ maxEntries: 2 });
  cache.set('c1', '/a', 1);
  cache.set('c1', '/b', 2);
  // Touch /a so /b becomes oldest
  cache.get('c1', '/a');
  cache.set('c1', '/c', 3);

  assert.equal(cache.get('c1', '/b'), null);
  assert.equal(cache.get('c1', '/a')?.value, 1);
  assert.equal(cache.get('c1', '/c')?.value, 3);
});

test('CompanyScopedApiCache invalidates matching mutation prefixes only', () => {
  const cache = new CompanyScopedApiCache();
  cache.set('c1', '/products', [1]);
  cache.set('c1', '/lots', [2]);
  cache.set('c1', '/company/profile', { name: 'Co' });
  cache.set('c1', '/workers/w1/ledger', { rows: [] });

  const lotMutationPrefixes = getInvalidationPrefixesForMutation('POST', '/lots');
  assert.ok(lotMutationPrefixes.includes('/lots'));
  assert.ok(lotMutationPrefixes.includes('/dashboard'));
  assert.ok(lotMutationPrefixes.includes('/workers'));
  cache.invalidatePrefixes('c1', lotMutationPrefixes);

  assert.equal(cache.get('c1', '/lots'), null);
  assert.equal(cache.get('c1', '/workers/w1/ledger'), null);
  // Unrelated master & profile remain warm
  assert.deepEqual(cache.get('c1', '/products')?.value, [1]);
  assert.deepEqual(cache.get('c1', '/company/profile')?.value, { name: 'Co' });
});

test('CompanyScopedApiCache deduplicates in-flight promises and cleans up after resolution', async () => {
  const cache = new CompanyScopedApiCache();
  let resolveFn: (v: string) => void = () => {};
  const pending = new Promise<string>((resolve) => {
    resolveFn = resolve;
  });

  cache.setInFlight('c1', '/dashboard', pending);
  assert.equal(cache.getInFlight('c1', '/dashboard'), pending);

  resolveFn('ok');
  const val = await pending;
  assert.equal(val, 'ok');
  // Microtask cleanup
  await Promise.resolve();
  assert.equal(cache.getInFlight('c1', '/dashboard'), null);
});
