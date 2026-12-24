import { DatabaseSync } from 'node:sqlite';
import { ensureDir, getDataDir, getInstallationDbPath } from '../config';
import { generateId, generateToken, hashToken, normalizeCode } from '../security';
import {
  AuthorizedCompany,
  CompanyDirectoryEntry,
  CompanyPermissions,
  CompanyRole,
  CompanyStatus,
  defaultPermissionsForRole,
  GlobalUser,
  NexusSessionContext,
} from '../types';

export interface ProvisioningJournalRow {
  journal_id: string;
  company_id: string;
  database_reference: string;
  creator_user_id: string;
  company_name: string;
  display_name: string;
  company_short_code: string;
  business_type: string;
  location: string;
  step_reached: number;
  status: 'IN_PROGRESS' | 'COMPLETED' | 'ROLLED_BACK' | 'FAILED';
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

const INSTALLATION_SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS global_users (
  global_user_id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  normalized_username TEXT NOT NULL UNIQUE,
  full_name TEXT NOT NULL,
  email TEXT,
  normalized_email TEXT UNIQUE,
  account_status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (account_status IN ('ACTIVE', 'INACTIVE')),
  is_installation_owner INTEGER NOT NULL DEFAULT 0 CHECK (is_installation_owner IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_active_at TEXT
);

CREATE TABLE IF NOT EXISTS company_directory (
  company_id TEXT PRIMARY KEY,
  company_name TEXT NOT NULL,
  display_name TEXT NOT NULL,
  company_short_code TEXT NOT NULL UNIQUE,
  business_type TEXT NOT NULL DEFAULT 'Garment Manufacturing',
  location TEXT NOT NULL DEFAULT '',
  database_reference TEXT NOT NULL UNIQUE,
  company_status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (company_status IN ('ACTIVE', 'ARCHIVED')),
  provisioning_status TEXT NOT NULL DEFAULT 'PROVISIONING' CHECK (provisioning_status IN ('PROVISIONING', 'ACTIVE', 'FAILED')),
  company_owner_user_id TEXT NOT NULL REFERENCES global_users(global_user_id),
  is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT
);

CREATE TABLE IF NOT EXISTS company_memberships (
  membership_id TEXT PRIMARY KEY,
  global_user_id TEXT NOT NULL REFERENCES global_users(global_user_id),
  company_id TEXT NOT NULL REFERENCES company_directory(company_id),
  role TEXT NOT NULL CHECK (role IN ('ADMIN', 'STAFF')),
  membership_status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (membership_status IN ('ACTIVE', 'INACTIVE')),
  permissions_json TEXT NOT NULL,
  permissions_version INTEGER NOT NULL DEFAULT 1,
  invited_by TEXT,
  last_accessed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (global_user_id, company_id)
);

CREATE TABLE IF NOT EXISTS nexus_sessions (
  session_id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  global_user_id TEXT NOT NULL REFERENCES global_users(global_user_id),
  active_company_id TEXT REFERENCES company_directory(company_id),
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'REVOKED', 'EXPIRED')),
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS installation_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS provisioning_journal (
  journal_id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL UNIQUE,
  database_reference TEXT NOT NULL,
  creator_user_id TEXT NOT NULL,
  company_name TEXT NOT NULL,
  display_name TEXT NOT NULL,
  company_short_code TEXT NOT NULL,
  business_type TEXT NOT NULL,
  location TEXT NOT NULL,
  step_reached INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('IN_PROGRESS', 'COMPLETED', 'ROLLED_BACK', 'FAILED')),
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS security_events (
  event_id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  actor_user_id TEXT,
  company_id TEXT,
  outcome TEXT NOT NULL CHECK (outcome IN ('ALLOWED', 'DENIED', 'INFO', 'WARNING')),
  message TEXT NOT NULL,
  details_json TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS backup_registry (
  backup_id TEXT PRIMARY KEY,
  scope TEXT NOT NULL CHECK (scope IN ('FULL_INSTALLATION', 'COMPANY')),
  company_id TEXT,
  filename TEXT NOT NULL,
  checksum_sha256 TEXT NOT NULL,
  encrypted INTEGER NOT NULL DEFAULT 0,
  size_bytes INTEGER NOT NULL,
  created_by TEXT,
  status TEXT NOT NULL DEFAULT 'VERIFIED',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS user_id_mappings (
  mapping_id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  legacy_local_user_id TEXT NOT NULL,
  global_user_id TEXT NOT NULL REFERENCES global_users(global_user_id),
  migrated_at TEXT NOT NULL,
  UNIQUE (company_id, legacy_local_user_id)
);

CREATE INDEX IF NOT EXISTS idx_memberships_user ON company_memberships(global_user_id);
CREATE INDEX IF NOT EXISTS idx_memberships_company ON company_memberships(company_id);
CREATE INDEX IF NOT EXISTS idx_security_events_created ON security_events(created_at DESC);
`;

export class InstallationDb {
  public readonly db: DatabaseSync;
  public readonly dataDir: string;
  public readonly dbPath: string;

  constructor(dataDir = getDataDir()) {
    this.dataDir = dataDir;
    ensureDir(dataDir);
    this.dbPath = getInstallationDbPath(dataDir);
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(INSTALLATION_SCHEMA);
  }

  public close(): void {
    this.db.close();
  }

  public runInTransaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  public recordSecurityEvent(params: {
    eventType: string;
    actorUserId?: string | null;
    companyId?: string | null;
    outcome: 'ALLOWED' | 'DENIED' | 'INFO' | 'WARNING';
    message: string;
    details?: Record<string, unknown>;
  }): void {
    this.db
      .prepare(
        `INSERT INTO security_events (event_id, event_type, actor_user_id, company_id, outcome, message, details_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        generateId('sec'),
        params.eventType,
        params.actorUserId ?? null,
        params.companyId ?? null,
        params.outcome,
        params.message,
        params.details ? JSON.stringify(params.details) : null,
        new Date().toISOString()
      );
  }

  public getSetting(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM installation_settings WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row ? row.value : null;
  }

  public setSetting(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO installation_settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
      .run(key, value, new Date().toISOString());
  }

  public hasAnyUsers(): boolean {
    const row = this.db.prepare('SELECT COUNT(*) AS count FROM global_users').get() as { count: number };
    return Number(row.count) > 0;
  }

  public createGlobalUser(params: {
    globalUserId?: string;
    username: string;
    fullName: string;
    email?: string | null;
    isOwner?: boolean;
  }): GlobalUser {
    const now = new Date().toISOString();
    const id = params.globalUserId || generateId('usr');
    const normalizedUsername = params.username.trim().toLowerCase();
    const email = params.email?.trim() || null;
    const normalizedEmail = email ? email.toLowerCase() : null;

    this.db
      .prepare(
        `INSERT INTO global_users (
           global_user_id, username, normalized_username, full_name, email, normalized_email,
           account_status, is_installation_owner, created_at, updated_at, last_active_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?, ?)`
      )
      .run(
        id,
        params.username.trim(),
        normalizedUsername,
        params.fullName.trim(),
        email,
        normalizedEmail,
        params.isOwner ? 1 : 0,
        now,
        now,
        now
      );

    return this.getUserById(id)!;
  }

  public getUserById(userId: string): GlobalUser | null {
    const row = this.db
      .prepare('SELECT * FROM global_users WHERE global_user_id = ?')
      .get(userId) as unknown as GlobalUser | undefined;
    return row ?? null;
  }

  public getUserByUsername(username: string): GlobalUser | null {
    const row = this.db
      .prepare('SELECT * FROM global_users WHERE normalized_username = ?')
      .get(username.trim().toLowerCase()) as unknown as GlobalUser | undefined;
    return row ?? null;
  }

  public listAllGlobalUsers(): GlobalUser[] {
    return this.db
      .prepare('SELECT * FROM global_users ORDER BY full_name ASC')
      .all() as unknown as GlobalUser[];
  }

  public createCompanyDirectoryEntry(params: {
    companyId: string;
    companyName: string;
    displayName: string;
    shortCode: string;
    businessType: string;
    location: string;
    databaseReference: string;
    ownerUserId: string;
    isDefault?: boolean;
    provisioningStatus?: 'PROVISIONING' | 'ACTIVE' | 'FAILED';
  }): CompanyDirectoryEntry {
    const now = new Date().toISOString();
    const shortCode = normalizeCode(params.shortCode);
    this.db
      .prepare(
        `INSERT INTO company_directory (
           company_id, company_name, display_name, company_short_code, business_type, location,
           database_reference, company_status, provisioning_status, company_owner_user_id,
           is_default, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?, ?, ?)`
      )
      .run(
        params.companyId,
        params.companyName.trim(),
        params.displayName.trim(),
        shortCode,
        params.businessType.trim() || 'Garment Manufacturing',
        params.location.trim(),
        params.databaseReference,
        params.provisioningStatus ?? 'PROVISIONING',
        params.ownerUserId,
        params.isDefault ? 1 : 0,
        now,
        now
      );
    return this.getCompanyById(params.companyId)!;
  }

  public getCompanyById(companyId: string): CompanyDirectoryEntry | null {
    const row = this.db
      .prepare('SELECT * FROM company_directory WHERE company_id = ?')
      .get(companyId) as unknown as CompanyDirectoryEntry | undefined;
    return row ?? null;
  }

  public getCompanyByShortCode(shortCode: string): CompanyDirectoryEntry | null {
    const row = this.db
      .prepare('SELECT * FROM company_directory WHERE company_short_code = ?')
      .get(normalizeCode(shortCode)) as unknown as CompanyDirectoryEntry | undefined;
    return row ?? null;
  }

  public upsertMembership(params: {
    globalUserId: string;
    companyId: string;
    role: CompanyRole;
    permissions?: CompanyPermissions;
    invitedBy?: string | null;
    status?: 'ACTIVE' | 'INACTIVE';
  }): string {
    const now = new Date().toISOString();
    const existing = this.db
      .prepare('SELECT membership_id FROM company_memberships WHERE global_user_id = ? AND company_id = ?')
      .get(params.globalUserId, params.companyId) as { membership_id: string } | undefined;
    const perms = params.permissions ?? defaultPermissionsForRole(params.role);

    if (existing) {
      this.db
        .prepare(
          `UPDATE company_memberships
           SET role = ?, membership_status = ?, permissions_json = ?,
               permissions_version = permissions_version + 1, updated_at = ?
           WHERE membership_id = ?`
        )
        .run(params.role, params.status ?? 'ACTIVE', JSON.stringify(perms), now, existing.membership_id);
      return existing.membership_id;
    }

    const id = generateId('mem');
    this.db
      .prepare(
        `INSERT INTO company_memberships (
           membership_id, global_user_id, company_id, role, membership_status,
           permissions_json, permissions_version, invited_by, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`
      )
      .run(
        id,
        params.globalUserId,
        params.companyId,
        params.role,
        params.status ?? 'ACTIVE',
        JSON.stringify(perms),
        params.invitedBy ?? null,
        now,
        now
      );
    return id;
  }

  public getAuthorizedCompany(globalUserId: string, companyId: string): AuthorizedCompany | null {
    const row = this.db
      .prepare(
        `SELECT c.*, m.role, m.membership_status, m.permissions_json, m.last_accessed_at
         FROM company_directory c
         JOIN company_memberships m ON m.company_id = c.company_id
         WHERE m.global_user_id = ? AND c.company_id = ? AND m.membership_status = 'ACTIVE'
           AND c.provisioning_status = 'ACTIVE'`
      )
      .get(globalUserId, companyId) as
      | (CompanyDirectoryEntry & {
          role: CompanyRole;
          membership_status: 'ACTIVE' | 'INACTIVE';
          permissions_json: string;
          last_accessed_at: string | null;
        })
      | undefined;

    if (!row) return null;
    const { permissions_json, ...rest } = row;
    return {
      ...rest,
      permissions: JSON.parse(permissions_json) as CompanyPermissions,
    };
  }

  public listAuthorizedCompanies(globalUserId: string, includeArchived = false): AuthorizedCompany[] {
    const statusClause = includeArchived ? '' : `AND c.company_status = 'ACTIVE'`;
    const rows = this.db
      .prepare(
        `SELECT c.*, m.role, m.membership_status, m.permissions_json, m.last_accessed_at
         FROM company_directory c
         JOIN company_memberships m ON m.company_id = c.company_id
         WHERE m.global_user_id = ? AND m.membership_status = 'ACTIVE'
           AND c.provisioning_status = 'ACTIVE'
           ${statusClause}
         ORDER BY c.is_default DESC, c.display_name ASC`
      )
      .all(globalUserId) as unknown as Array<
      CompanyDirectoryEntry & {
        role: CompanyRole;
        membership_status: 'ACTIVE' | 'INACTIVE';
        permissions_json: string;
        last_accessed_at: string | null;
      }
    >;

    return rows.map(({ permissions_json, ...rest }) => ({
      ...rest,
      permissions: JSON.parse(permissions_json) as CompanyPermissions,
    }));
  }

  public listCompanyMembers(companyId: string): Array<{
    membership_id: string;
    global_user_id: string;
    username: string;
    full_name: string;
    email: string | null;
    role: CompanyRole;
    membership_status: 'ACTIVE' | 'INACTIVE';
    permissions: CompanyPermissions;
    is_owner: boolean;
    last_accessed_at: string | null;
    created_at: string;
  }> {
    const company = this.getCompanyById(companyId);
    const rows = this.db
      .prepare(
        `SELECT m.membership_id, u.global_user_id, u.username, u.full_name, u.email,
                m.role, m.membership_status, m.permissions_json, m.last_accessed_at, m.created_at
         FROM company_memberships m
         JOIN global_users u ON u.global_user_id = m.global_user_id
         WHERE m.company_id = ?
         ORDER BY CASE m.role WHEN 'ADMIN' THEN 0 ELSE 1 END, u.full_name ASC`
      )
      .all(companyId) as Array<{
      membership_id: string;
      global_user_id: string;
      username: string;
      full_name: string;
      email: string | null;
      role: CompanyRole;
      membership_status: 'ACTIVE' | 'INACTIVE';
      permissions_json: string;
      last_accessed_at: string | null;
      created_at: string;
    }>;

    return rows.map(({ permissions_json, ...row }) => ({
      ...row,
      permissions: JSON.parse(permissions_json) as CompanyPermissions,
      is_owner: company?.company_owner_user_id === row.global_user_id,
    }));
  }

  public createOrGetActiveSession(globalUserId: string, preferredCompanyId?: string | null): {
    token: string;
    context: NexusSessionContext;
  } {
    const now = new Date();
    const expires = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
    const token = generateToken();
    const tokenHash = hashToken(token);
    const sessionId = generateId('ses');

    const activeCompanies = this.listAuthorizedCompanies(globalUserId, false);
    let chosenCompanyId: string | null = null;
    if (preferredCompanyId && activeCompanies.some((c) => c.company_id === preferredCompanyId)) {
      chosenCompanyId = preferredCompanyId;
    } else {
      const lastCompanyId = this.getSetting(`last_active_company_${globalUserId}`);
      if (lastCompanyId && activeCompanies.some((c) => c.company_id === lastCompanyId)) {
        chosenCompanyId = lastCompanyId;
      } else if (activeCompanies.length > 0) {
        chosenCompanyId = activeCompanies[0].company_id;
      }
    }

    this.db
      .prepare(
        `INSERT INTO nexus_sessions (session_id, token_hash, global_user_id, active_company_id, status, created_at, last_seen_at, expires_at)
         VALUES (?, ?, ?, ?, 'ACTIVE', ?, ?, ?)`
      )
      .run(sessionId, tokenHash, globalUserId, chosenCompanyId, now.toISOString(), now.toISOString(), expires.toISOString());

    const context = this.buildSessionContext(sessionId)!;
    return { token, context };
  }

  public getSessionByToken(rawToken: string): NexusSessionContext | null {
    const tokenHash = hashToken(rawToken);
    const row = this.db
      .prepare(
        `SELECT session_id, expires_at, status
         FROM nexus_sessions
         WHERE token_hash = ?`
      )
      .get(tokenHash) as { session_id: string; expires_at: string; status: string } | undefined;

    if (!row || row.status !== 'ACTIVE') return null;
    if (new Date(row.expires_at).getTime() <= Date.now()) {
      this.db.prepare("UPDATE nexus_sessions SET status = 'EXPIRED' WHERE session_id = ?").run(row.session_id);
      return null;
    }

    this.db
      .prepare('UPDATE nexus_sessions SET last_seen_at = ? WHERE session_id = ?')
      .run(new Date().toISOString(), row.session_id);

    return this.buildSessionContext(row.session_id);
  }

  public buildSessionContext(sessionId: string): NexusSessionContext | null {
    const row = this.db
      .prepare('SELECT session_id, global_user_id, active_company_id, status FROM nexus_sessions WHERE session_id = ?')
      .get(sessionId) as
      | { session_id: string; global_user_id: string; active_company_id: string | null; status: string }
      | undefined;

    if (!row || row.status !== 'ACTIVE') return null;
    const user = this.getUserById(row.global_user_id);
    if (!user || user.account_status !== 'ACTIVE') return null;

    const allAuthorized = this.listAuthorizedCompanies(user.global_user_id, true);
    const activeCompanies = allAuthorized.filter((c) => c.company_status === 'ACTIVE');
    const archivedCompanies = allAuthorized.filter((c) => c.company_status === 'ARCHIVED');

    let activeCompany = row.active_company_id
      ? activeCompanies.find((c) => c.company_id === row.active_company_id) ?? null
      : null;

    if (!activeCompany && activeCompanies.length > 0) {
      activeCompany = activeCompanies[0];
      this.db
        .prepare('UPDATE nexus_sessions SET active_company_id = ? WHERE session_id = ?')
        .run(activeCompany.company_id, sessionId);
    }

    return {
      session_id: row.session_id,
      user,
      active_company: activeCompany,
      authorized_companies: activeCompanies,
      archived_companies: archivedCompanies,
      integration_status: 'CONNECTED',
    };
  }

  public setSessionActiveCompany(sessionId: string, globalUserId: string, companyId: string): AuthorizedCompany {
    const target = this.getAuthorizedCompany(globalUserId, companyId);
    if (!target) {
      this.recordSecurityEvent({
        eventType: 'COMPANY_SWITCH',
        actorUserId: globalUserId,
        companyId,
        outcome: 'DENIED',
        message: `Unauthorized attempt to switch to company ${companyId}`,
      });
      throw new Error('You do not have access to this company');
    }
    if (target.company_status !== 'ACTIVE') {
      throw new Error('Archived companies cannot be opened for normal operations');
    }

    const now = new Date().toISOString();
    this.runInTransaction(() => {
      this.db
        .prepare('UPDATE nexus_sessions SET active_company_id = ?, last_seen_at = ? WHERE session_id = ?')
        .run(companyId, now, sessionId);
      this.db
        .prepare('UPDATE company_memberships SET last_accessed_at = ?, updated_at = ? WHERE global_user_id = ? AND company_id = ?')
        .run(now, now, globalUserId, companyId);
      this.setSetting(`last_active_company_${globalUserId}`, companyId);
      this.recordSecurityEvent({
        eventType: 'COMPANY_SWITCH',
        actorUserId: globalUserId,
        companyId,
        outcome: 'ALLOWED',
        message: `Switched active workspace to ${target.display_name}`,
      });
    });

    return target;
  }

  public setCompanyStatus(companyId: string, status: CompanyStatus): void {
    const now = new Date().toISOString();
    this.db
      .prepare('UPDATE company_directory SET company_status = ?, archived_at = ?, updated_at = ? WHERE company_id = ?')
      .run(status, status === 'ARCHIVED' ? now : null, now, companyId);
  }

  public listSecurityEvents(limit = 100): Array<Record<string, unknown>> {
    return this.db
      .prepare('SELECT * FROM security_events ORDER BY created_at DESC LIMIT ?')
      .all(limit) as Array<Record<string, unknown>>;
  }

  public listBackups(companyId?: string): Array<Record<string, unknown>> {
    if (companyId) {
      return this.db
        .prepare('SELECT * FROM backup_registry WHERE company_id = ? ORDER BY created_at DESC')
        .all(companyId) as Array<Record<string, unknown>>;
    }
    return this.db
      .prepare('SELECT * FROM backup_registry ORDER BY created_at DESC')
      .all() as Array<Record<string, unknown>>;
  }

  public listIncompleteProvisioning(): ProvisioningJournalRow[] {
    return this.db
      .prepare("SELECT * FROM provisioning_journal WHERE status = 'IN_PROGRESS' ORDER BY created_at ASC")
      .all() as unknown as ProvisioningJournalRow[];
  }
}
