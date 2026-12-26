import path from 'node:path';
import fs from 'node:fs';

export const APP_ROOT = process.env.NEXUS_APP_ROOT?.trim() || process.cwd();

export function getDataDir(): string {
  const configured = process.env.NEXUS_DATA_DIR?.trim();
  return configured ? path.resolve(configured) : path.resolve(APP_ROOT, 'data');
}

export function getInstallationDbPath(dataDir = getDataDir()): string {
  return path.join(dataDir, 'installation.db');
}

export function getCompaniesDir(dataDir = getDataDir()): string {
  return path.join(dataDir, 'companies');
}

export function getBackupsDir(dataDir = getDataDir()): string {
  return path.join(dataDir, 'backups');
}

export function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

/**
 * Resolves a company DB filename strictly inside companiesDir using a trailing
 * path separator boundary check to prevent path traversal.
 */
export function resolveSafeCompanyDbPath(databaseReference: string, dataDir = getDataDir()): string {
  const companiesDir = getCompaniesDir(dataDir);
  if (!databaseReference || !/^[a-zA-Z0-9_-]+\.db$/.test(databaseReference)) {
    throw new Error('Invalid company database reference');
  }
  const resolved = path.resolve(companiesDir, databaseReference);
  if (!resolved.startsWith(companiesDir + path.sep)) {
    throw new Error('Company database reference escapes trusted directory');
  }
  return resolved;
}

export const PORT = Number(process.env.PORT || 3000);

export function isOfflineMode(): boolean {
  return (
    process.argv.includes('--offline') ||
    process.env.NEXUS_OFFLINE === '1' ||
    process.env.NEXUS_OFFLINE === 'true'
  );
}

export function getOfflinePgDir(dataDir = getDataDir()): string {
  return path.join(dataDir, 'offline-pg');
}

