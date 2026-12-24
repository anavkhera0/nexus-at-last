export interface CacheEntry<T = unknown> {
  value: T;
  storedAt: number;
  freshUntil: number;
  staleUntil: number;
}

export interface ApiCacheOptions {
  freshMs?: number;
  staleMs?: number;
  maxEntries?: number;
  now?: () => number;
}

const DEFAULT_FRESH_MS = 20_000;
const DEFAULT_STALE_MS = 180_000;
const DEFAULT_MAX_ENTRIES = 120;

const NON_CACHEABLE_PREFIXES = [
  '/session',
  '/backup/',
  '/backups',
  '/audit',
  '/search',
  '/health',
];

export function isCacheableGetPath(path: string): boolean {
  const clean = path.trim();
  if (!clean.startsWith('/')) return false;
  return !NON_CACHEABLE_PREFIXES.some((prefix) => clean === prefix || clean.startsWith(prefix));
}

export function normalizeCacheKey(companyId: string, path: string): string {
  return `${companyId}::${path}`;
}

export function getInvalidationPrefixesForMutation(method: string, path: string): string[] {
  const upper = method.toUpperCase();
  if (upper === 'GET' || upper === 'HEAD' || upper === 'OPTIONS') return [];

  const p = path.split('?')[0];

  if (p.startsWith('/session')) {
    return ['*'];
  }

  if (p.startsWith('/backup') || p.startsWith('/backups') || p.startsWith('/companies')) {
    return ['*'];
  }

  if (
    p.startsWith('/products') ||
    p.startsWith('/product-groups') ||
    p.startsWith('/size-groups') ||
    p.startsWith('/product-types') ||
    p.startsWith('/brands') ||
    p.startsWith('/reasons') ||
    p.startsWith('/defect-penalty-rules')
  ) {
    return [
      '/products',
      '/product-groups',
      '/size-groups',
      '/product-types',
      '/brands',
      '/reasons',
      '/defect-penalty-rules',
      '/lots',
      '/dashboard',
      '/reports',
      '/settings/holds',
    ];
  }

  if (p.startsWith('/workers')) {
    return [
      '/workers',
      '/lots',
      '/alterations',
      '/packer-balances',
      '/earnings',
      '/holds',
      '/payments',
      '/advances',
      '/dashboard',
      '/reports',
    ];
  }

  if (
    p.startsWith('/lots') ||
    p.startsWith('/production-entries') ||
    p.startsWith('/alterations') ||
    p.startsWith('/defects') ||
    p.startsWith('/packer-balances') ||
    p.startsWith('/holds') ||
    p.startsWith('/payments') ||
    p.startsWith('/advances')
  ) {
    return [
      '/dashboard',
      '/lots',
      '/production-entries',
      '/alterations',
      '/defects',
      '/packer-balances',
      '/workers',
      '/earnings',
      '/holds',
      '/payments',
      '/advances',
      '/reports',
    ];
  }

  if (p.startsWith('/settings') || p.startsWith('/company/')) {
    return [
      '/settings/holds',
      '/company/members',
      '/company/profile',
      '/installation/users',
      '/dashboard',
      '/lots',
      '/workers',
      '/earnings',
      '/holds',
      '/reports',
    ];
  }

  return ['*'];
}

export class CompanyScopedApiCache {
  private readonly freshMs: number;
  private readonly staleMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, CacheEntry<unknown>>();
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private activeCompanyId: string | null = null;

  constructor(options: ApiCacheOptions = {}) {
    this.freshMs = options.freshMs ?? DEFAULT_FRESH_MS;
    this.staleMs = options.staleMs ?? DEFAULT_STALE_MS;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.now = options.now ?? (() => Date.now());
  }

  setActiveCompany(companyId: string | null): boolean {
    if (this.activeCompanyId === companyId) return false;
    this.activeCompanyId = companyId;
    this.clearAll();
    return true;
  }

  getActiveCompany(): string | null {
    return this.activeCompanyId;
  }

  get<T>(companyId: string | null, path: string): { value: T; isFresh: boolean } | null {
    if (!companyId || !isCacheableGetPath(path)) return null;
    const key = normalizeCacheKey(companyId, path);
    const entry = this.entries.get(key);
    if (!entry) return null;

    const ts = this.now();
    if (ts > entry.staleUntil) {
      this.entries.delete(key);
      return null;
    }

    // Refresh LRU order
    this.entries.delete(key);
    this.entries.set(key, entry);

    return {
      value: entry.value as T,
      isFresh: ts <= entry.freshUntil,
    };
  }

  set<T>(companyId: string | null, path: string, value: T, customFreshMs?: number): void {
    if (!companyId || !isCacheableGetPath(path)) return;
    const key = normalizeCacheKey(companyId, path);
    const ts = this.now();
    const freshWindow = customFreshMs ?? this.freshMs;
    const staleWindow = Math.max(this.staleMs, freshWindow);

    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }

    this.entries.set(key, {
      value,
      storedAt: ts,
      freshUntil: ts + freshWindow,
      staleUntil: ts + staleWindow,
    });
  }

  getInFlight<T>(companyId: string | null, path: string): Promise<T> | null {
    const scope = companyId ?? '__global__';
    const key = normalizeCacheKey(scope, path);
    return (this.inFlight.get(key) as Promise<T> | undefined) ?? null;
  }

  setInFlight<T>(companyId: string | null, path: string, promise: Promise<T>): Promise<T> {
    const scope = companyId ?? '__global__';
    const key = normalizeCacheKey(scope, path);
    this.inFlight.set(key, promise);
    const cleanup = () => {
      if (this.inFlight.get(key) === promise) {
        this.inFlight.delete(key);
      }
    };
    promise.then(cleanup, cleanup);
    return promise;
  }

  invalidatePrefixes(companyId: string | null, prefixes: string[]): number {
    if (prefixes.length === 0) return 0;
    if (prefixes.includes('*')) {
      const count = this.entries.size;
      if (companyId) {
        this.clearCompany(companyId);
      } else {
        this.clearAll();
      }
      return count;
    }

    let removed = 0;
    const targetPrefix = companyId ? `${companyId}::` : null;
    for (const key of Array.from(this.entries.keys())) {
      if (targetPrefix && !key.startsWith(targetPrefix)) continue;
      const sepIdx = key.indexOf('::');
      const path = sepIdx >= 0 ? key.slice(sepIdx + 2) : key;
      if (prefixes.some((p) => path === p || path.startsWith(`${p}/`) || path.startsWith(`${p}?`))) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  clearCompany(companyId: string): void {
    const prefix = `${companyId}::`;
    for (const key of Array.from(this.entries.keys())) {
      if (key.startsWith(prefix)) this.entries.delete(key);
    }
    for (const key of Array.from(this.inFlight.keys())) {
      if (key.startsWith(prefix)) this.inFlight.delete(key);
    }
  }

  clearAll(): void {
    this.entries.clear();
    this.inFlight.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}
