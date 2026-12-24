import { auth } from './firebase';

let inMemorySessionToken: string | null = null;

export function setSessionToken(token: string | null): void {
  inMemorySessionToken = token;
}

export function getSessionToken(): string | null {
  return inMemorySessionToken;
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
  await auth.authStateReady();
  const user = auth.currentUser;
  if (user) {
    const fresh = await user.getIdToken(forceRefresh);
    inMemorySessionToken = fresh;
    return fresh;
  }
  return inMemorySessionToken;
}

export async function apiRequest<T = unknown>(
  path: string,
  options: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
  _retried = false
): Promise<T> {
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
    method: options.method ?? 'GET',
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
        method: options.method ?? 'GET',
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
  return data as T;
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
