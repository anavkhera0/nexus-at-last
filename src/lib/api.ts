import { auth } from './firebase';
import {
  CompanyScopedApiCache,
  getInvalidationPrefixesForMutation,
  isCacheableGetPath,
} from './apiCache';

export const OFFLINE_LOCAL_TOKEN = 'offline-local-token';
let inMemorySessionToken: string | null = null;
const apiCache = new CompanyScopedApiCache({ freshMs: 20_000, staleMs: 180_000, maxEntries: 140 });

export function setSessionToken(token: string | null): void {
  inMemorySessionToken = token;
}

export function getSessionToken(): string | null {
  return inMemorySessionToken;
}

export function createIdempotencyKey(prefix = 'idp'): string {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function setActiveCacheCompany(companyId: string | null): void {
  apiCache.setActiveCompany(companyId);
}

export function getCachedApi<T>(path: string): T | null {
  return apiCache.get<T>(apiCache.getActiveCompany(), path)?.value ?? null;
}

export function invalidateApiCache(prefixes: string[] = ['*']): void {
  apiCache.invalidatePrefixes(apiCache.getActiveCompany(), prefixes);
}

const PREFETCH_PATHS = [
  '/dashboard',
  '/products',
  '/workers',
  '/lots',
  '/reasons',
  '/defect-penalty-rules',
  '/settings/holds',
];

export function prefetchWorkspaceData(): void {
  const companyId = apiCache.getActiveCompany();
  if (!companyId) return;
  for (const path of PREFETCH_PATHS) {
    const hit = apiCache.get(companyId, path);
    if (hit?.isFresh) continue;
    if (apiCache.getInFlight(companyId, path)) continue;
    void apiRequest(path).catch(() => {
      // Best-effort warmup; active views handle errors directly.
    });
  }
}

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: string,
    public readonly details?: unknown
  ) {
    super(message);
  }
}

async function resolveBearerToken(forceRefresh = false): Promise<string | null> {
  if (inMemorySessionToken === OFFLINE_LOCAL_TOKEN) {
    return OFFLINE_LOCAL_TOKEN;
  }
  await auth.authStateReady();
  const user = auth.currentUser;
  if (user) {
    const fresh = await user.getIdToken(forceRefresh);
    inMemorySessionToken = fresh;
    return fresh;
  }
  return inMemorySessionToken;
}

export interface ApiRequestOptions {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  skipCache?: boolean;
  fresh?: boolean;
}

export async function apiRequest<T = unknown>(
  path: string,
  options: ApiRequestOptions = {},
  _retried = false
): Promise<T> {
  const method = (options.method ?? 'GET').toUpperCase();
  const companyId = apiCache.getActiveCompany();
  const cacheableGet = method === 'GET' && !options.skipCache && isCacheableGetPath(path);

  if (cacheableGet && companyId) {
    if (!options.fresh) {
      const hit = apiCache.get<T>(companyId, path);
      if (hit?.isFresh) {
        return hit.value;
      }
    }
    const existing = apiCache.getInFlight<T>(companyId, path);
    if (existing) {
      return existing;
    }
  }

  const execute = async (): Promise<T> => {
    const headers: Record<string, string> = {
      'X-Requested-With': 'nexus-wlo',
      ...(options.headers || {}),
    };
    const token = await resolveBearerToken(false);
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    const res = await fetch(`/api/v1${path}`, {
      method,
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });

    if (res.status === 401 && !_retried && auth.currentUser) {
      const refreshed = await resolveBearerToken(true);
      if (refreshed) {
        const retryHeaders: Record<string, string> = {
          ...headers,
          Authorization: `Bearer ${refreshed}`,
        };
        const retryRes = await fetch(`/api/v1${path}`, {
          method,
          headers: retryHeaders,
          body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        });
        const retryData = (await retryRes.json().catch(() => ({}))) as Record<string, unknown>;
        if (!retryRes.ok) {
          throw new ApiError(
            String(retryData.error || `Request failed (${retryRes.status})`),
            retryRes.status,
            typeof retryData.code === 'string' ? retryData.code : undefined,
            retryData
          );
        }
        if (cacheableGet && apiCache.getActiveCompany() === companyId && companyId) {
          apiCache.set(companyId, path, retryData);
        } else if (method !== 'GET') {
          apiCache.invalidatePrefixes(apiCache.getActiveCompany(), getInvalidationPrefixesForMutation(method, path));
        }
        return retryData as T;
      }
    }

    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      throw new ApiError(
        String(data.error || `Request failed (${res.status})`),
        res.status,
        typeof data.code === 'string' ? data.code : undefined,
        data
      );
    }

    if (cacheableGet && apiCache.getActiveCompany() === companyId && companyId) {
      apiCache.set(companyId, path, data);
    } else if (method !== 'GET') {
      apiCache.invalidatePrefixes(apiCache.getActiveCompany(), getInvalidationPrefixesForMutation(method, path));
    }

    return data as T;
  };

  const promise = execute();
  if (cacheableGet && companyId) {
    return apiCache.setInFlight(companyId, path, promise);
  }
  return promise;
}

export async function apiDownloadFile(path: string, fallbackFilename: string): Promise<void> {
  const headers: Record<string, string> = {
    'X-Requested-With': 'nexus-wlo',
  };
  const token = await resolveBearerToken(false);
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  let res = await fetch(`/api/v1${path}`, { method: 'GET', headers });
  if (res.status === 401 && auth.currentUser) {
    const refreshed = await resolveBearerToken(true);
    if (refreshed) {
      res = await fetch(`/api/v1${path}`, {
        method: 'GET',
        headers: { ...headers, Authorization: `Bearer ${refreshed}` },
      });
    }
  }
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    throw new ApiError(String(data.error || `Download failed (${res.status})`), res.status);
  }
  const blob = await res.blob();
  const disposition = res.headers.get('Content-Disposition') || '';
  const match = disposition.match(/filename="([^"]+)"/);
  const filename = match?.[1] || fallbackFilename;

  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}
