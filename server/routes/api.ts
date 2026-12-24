import fs from 'node:fs';
import express, { Request, Response, NextFunction } from 'express';
import { resolveSafeCompanyDbPath } from '../config';
import { BackupEngine } from '../db/backup';
import { CompanyDbManager } from '../db/companyDb';
import { InstallationDb } from '../db/installationDb';
import { CreateCompanyInput, ProvisioningEngine } from '../db/provisioning';
import { generateId, normalizeCode, roundMoney } from '../security';
import { calculateEarnings, convertRate, WorkerPayEngine } from '../services/workerPayEngine';
import {
  AuthorizedCompany,
  CompanyPermissions,
  CompanyRole,
  defaultPermissionsForRole,
  NexusSessionContext,
  ProductionStage,
  ProductWorkflow,
  RateBasis,
  RatePricingMode,
  WorkerCategory,
} from '../types';

declare global {
  namespace Express {
    interface Request {
      nexusSession?: NexusSessionContext;
      companyDb?: ReturnType<CompanyDbManager['getCompanyDbById']>;
      activeCompany?: AuthorizedCompany;
    }
  }
}

export interface ApiDependencies {
  installDb: InstallationDb;
  companyDbManager: CompanyDbManager;
  provisioning: ProvisioningEngine;
  backupEngine: BackupEngine;
  workerPay: WorkerPayEngine;
}

export function createApiRouter(deps: ApiDependencies): express.Router {
  const { installDb, companyDbManager, provisioning, backupEngine, workerPay } = deps;
  const router = express.Router();

  const handleError = (res: Response, err: unknown, status = 400) => {
    const message = err instanceof Error ? err.message : 'Unexpected server error';
    res.status(status).json({ error: message });
  };

  // Helper: Require authenticated Nexus installation session
  const requireSession = (req: Request, res: Response, next: NextFunction) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      res.status(401).json({
        error: 'Nexus authentication session is unavailable. Please reconnect.',
        code: 'SESSION_UNAVAILABLE',
      });
      return;
    }
    const token = authHeader.slice('Bearer '.length).trim();
    const session = installDb.getSessionByToken(token);
    if (!session) {
      res.status(401).json({
        error: 'Nexus session has expired or was revoked. Please reconnect.',
        code: 'SESSION_EXPIRED',
      });
      return;
    }
    req.nexusSession = session;
    next();
  };

  // Helper: Require active authorized company & attach isolated SQLite DB
  const requireCompany = (req: Request, res: Response, next: NextFunction) => {
    const session = req.nexusSession;
    if (!session || !session.active_company) {
      res.status(403).json({
        error: 'No active authorized company selected.',
        code: 'NO_ACTIVE_COMPANY',
      });
      return;
    }
    // Always re-verify membership & company status against installation DB
    const verified = installDb.getAuthorizedCompany(session.user.global_user_id, session.active_company.company_id);
    if (!verified || verified.company_status !== 'ACTIVE') {
      res.status(403).json({
        error: 'Access to this company is no longer authorized or the company is archived.',
        code: 'COMPANY_UNAUTHORIZED',
      });
      return;
    }
    req.activeCompany = verified;
    req.companyDb = companyDbManager.getCompanyDbById(verified.company_id);
    next();
  };

  // Helper: Require granular company permission
  const requirePerm = (perm: keyof CompanyPermissions) => (req: Request, res: Response, next: NextFunction) => {
    const company = req.activeCompany;
    if (!company || !company.permissions[perm]) {
      installDb.recordSecurityEvent({
        eventType: 'PERMISSION_DENIED',
        actorUserId: req.nexusSession?.user.global_user_id ?? null,
        companyId: company?.company_id ?? null,
        outcome: 'DENIED',
        message: `Blocked unauthorized operation requiring permission: ${perm}`,
      });
      res.status(403).json({
        error: `Your role (${company?.role ?? 'UNKNOWN'}) in this company does not have permission: ${perm}.`,
        code: 'FORBIDDEN',
      });
      return;
    }
    next();
  };

  const writeAudit = (req: Request, action: string, entityType: string, entityId: string, details: Record<string, unknown>) => {
    req.companyDb!
      .prepare(
        `INSERT INTO company_audit_log (audit_id, actor_user_id, action, entity_type, entity_id, details_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        generateId('aud'),
        req.nexusSession?.user.global_user_id ?? null,
        action,
        entityType,
        entityId,
        JSON.stringify(details),
        new Date().toISOString()
      );
  };

  // -------------------------------------------------------------------------
  // 1. HEALTH & DIAGNOSTICS (unauthenticated minimal health)
  // -------------------------------------------------------------------------
  router.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      service: 'nexus-wlo',
      version: '1.0.0',
      database: 'sqlite-isolated',
      timestamp: new Date().toISOString(),
    });
  });

  // -------------------------------------------------------------------------
  // 2. NEXUS SESSION CONTEXT (No separate WLO login screen!)
  // Automatically binds to the existing Nexus installation owner session
  // -------------------------------------------------------------------------
  router.post('/session/connect', (req, res) => {
    try {
      const ownerId = installDb.getSetting('installation_owner_id');
      const fallbackUser = ownerId
        ? installDb.getUserById(ownerId)
        : installDb.listAllGlobalUsers().find((u) => u.account_status === 'ACTIVE') ?? null;

      if (!fallbackUser || fallbackUser.account_status !== 'ACTIVE') {
        res.status(503).json({
          error: 'No active Nexus installation identity found. Verify Nexus ERP connection.',
          code: 'NO_NEXUS_IDENTITY',
        });
        return;
      }

      const preferredCompanyId = typeof req.body?.company_id === 'string' ? req.body.company_id : null;
      const { token, context } = installDb.createOrGetActiveSession(fallbackUser.global_user_id, preferredCompanyId);
      installDb.recordSecurityEvent({
        eventType: 'SESSION_CONNECTED',
        actorUserId: fallbackUser.global_user_id,
        companyId: context.active_company?.company_id ?? null,
        outcome: 'ALLOWED',
        message: `WLO connected to existing Nexus identity (${fallbackUser.username})`,
      });
      res.json({ token, session: context });
    } catch (err) {
      handleError(res, err, 500);
    }
  });

  router.get('/session', requireSession, (req, res) => {
    res.json({ session: req.nexusSession });
  });

  router.post('/session/switch-company', requireSession, (req, res) => {
    try {
      const companyId = String(req.body?.company_id ?? '').trim();
      if (!companyId) {
        res.status(400).json({ error: 'Target company_id is required' });
        return;
      }
      const switched = installDb.setSessionActiveCompany(
        req.nexusSession!.session_id,
        req.nexusSession!.user.global_user_id,
        companyId
      );
      const updated = installDb.buildSessionContext(req.nexusSession!.session_id);
      res.json({ active_company: switched, session: updated });
    } catch (err) {
      handleError(res, err, 403);
    }
  });

  // Switch active Nexus installation session persona for RBAC verification (strictly server-checked)
  router.get('/installation/users', requireSession, (_req, res) => {
    res.json({ users: installDb.listAllGlobalUsers() });
  });

  // -------------------------------------------------------------------------
  // 3. COMPANIES: LIST, CREATE (Auto Creator = ADMIN!), ARCHIVE, RESTORE, GUARDED DELETE
  // -------------------------------------------------------------------------
  router.get('/companies', requireSession, (req, res) => {
    const uid = req.nexusSession!.user.global_user_id;
    res.json({
      active: installDb.listAuthorizedCompanies(uid, false),
      archived: installDb.listAuthorizedCompanies(uid, true).filter((c) => c.company_status === 'ARCHIVED'),
    });
  });

  router.post('/companies', requireSession, (req, res) => {
    try {
      const input = req.body as CreateCompanyInput;
      const result = provisioning.provisionCompany(req.nexusSession!.user.global_user_id, input);
      // Automatically switch session into the newly provisioned company!
      installDb.setSessionActiveCompany(
        req.nexusSession!.session_id,
        req.nexusSession!.user.global_user_id,
        result.company_id
      );
      const updated = installDb.buildSessionContext(req.nexusSession!.session_id);
      res.status(201).json({ ...result, session: updated });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  router.post('/companies/:companyId/archive', requireSession, (req, res) => {
    try {
      const companyId = req.params.companyId;
      const auth = installDb.getAuthorizedCompany(req.nexusSession!.user.global_user_id, companyId);
      if (!auth || !auth.permissions.manageArchive) {
        res.status(403).json({ error: 'Not authorized to archive this company' });
        return;
      }
      const entry = installDb.getCompanyById(companyId)!;
      if (entry.is_default === 1) {
        res.status(400).json({ error: 'The default company cannot be archived' });
        return;
      }
      installDb.setCompanyStatus(companyId, 'ARCHIVED');
      installDb.recordSecurityEvent({
        eventType: 'COMPANY_ARCHIVED',
        actorUserId: req.nexusSession!.user.global_user_id,
        companyId,
        outcome: 'WARNING',
        message: `Archived company ${entry.display_name}`,
      });
      const updated = installDb.buildSessionContext(req.nexusSession!.session_id);
      res.json({ archived: true, session: updated });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  router.post('/companies/:companyId/restore', requireSession, (req, res) => {
    try {
      const companyId = req.params.companyId;
      const auth = installDb.getAuthorizedCompany(req.nexusSession!.user.global_user_id, companyId);
      if (!auth || !auth.permissions.manageArchive) {
        res.status(403).json({ error: 'Not authorized to restore this company' });
        return;
      }
      installDb.setCompanyStatus(companyId, 'ACTIVE');
      installDb.recordSecurityEvent({
        eventType: 'COMPANY_RESTORED',
        actorUserId: req.nexusSession!.user.global_user_id,
        companyId,
        outcome: 'INFO',
        message: `Restored archived company ${auth.display_name}`,
      });
      const updated = installDb.buildSessionContext(req.nexusSession!.session_id);
      res.json({ restored: true, session: updated });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  // Guarded Hard Delete: inspects PERSISTED SQLite tables, refuses if ANY business record exists!
  router.delete('/companies/:companyId', requireSession, (req, res) => {
    try {
      const companyId = req.params.companyId;
      const auth = installDb.getAuthorizedCompany(req.nexusSession!.user.global_user_id, companyId);
      if (!auth || !auth.permissions.manageArchive) {
        res.status(403).json({ error: 'Not authorized to delete this company' });
        return;
      }
      const entry = installDb.getCompanyById(companyId)!;
      if (entry.is_default === 1) {
        res.status(400).json({ error: 'Default company is protected and cannot be deleted. Archive is not permitted either.' });
        return;
      }
      const db = companyDbManager.getCompanyDbById(companyId);
      const counts = {
        lots: Number((db.prepare('SELECT COUNT(*) AS c FROM lots').get() as { c: number }).c),
        earnings: Number((db.prepare('SELECT COUNT(*) AS c FROM worker_earnings_ledger').get() as { c: number }).c),
        payments: Number((db.prepare('SELECT COUNT(*) AS c FROM worker_payments').get() as { c: number }).c),
        advances: Number((db.prepare('SELECT COUNT(*) AS c FROM worker_advances').get() as { c: number }).c),
        products: Number((db.prepare('SELECT COUNT(*) AS c FROM products').get() as { c: number }).c),
        workers: Number((db.prepare('SELECT COUNT(*) AS c FROM workers').get() as { c: number }).c),
      };
      const totalProtected = Object.values(counts).reduce((a, b) => a + b, 0);
      if (totalProtected > 0) {
        res.status(409).json({
          error: 'Company contains persisted lot, product, worker, or payroll records and cannot be permanently deleted. Archive it instead.',
          counts,
        });
        return;
      }
      companyDbManager.closeCompany(companyId);
      const dbPath = resolveSafeCompanyDbPath(entry.database_reference, installDb.dataDir);
      for (const suffix of ['', '-wal', '-shm']) {
        if (fs.existsSync(dbPath + suffix)) fs.unlinkSync(dbPath + suffix);
      }
      installDb.runInTransaction(() => {
        installDb.db.prepare('UPDATE nexus_sessions SET active_company_id = NULL WHERE active_company_id = ?').run(companyId);
        installDb.db.prepare('DELETE FROM company_memberships WHERE company_id = ?').run(companyId);
        installDb.db.prepare('DELETE FROM company_directory WHERE company_id = ?').run(companyId);
        installDb.recordSecurityEvent({
          eventType: 'COMPANY_DELETED',
          actorUserId: req.nexusSession!.user.global_user_id,
          companyId,
          outcome: 'WARNING',
          message: `Permanently deleted unused empty company ${entry.display_name}`,
        });
      });
      res.json({ deleted: true, session: installDb.buildSessionContext(req.nexusSession!.session_id) });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  // -------------------------------------------------------------------------
  // 4. COMPANY MEMBERSHIPS & ROLES (Admin only)
  // -------------------------------------------------------------------------
  router.get('/company/members', requireSession, requireCompany, (req, res) => {
    const members = installDb.listCompanyMembers(req.activeCompany!.company_id);
    res.json({ members });
  });

  router.post('/company/members/add-existing', requireSession, requireCompany, requirePerm('manageUsers'), (req, res) => {
    try {
      const globalUserId = String(req.body?.global_user_id ?? '').trim();
      const role: CompanyRole = req.body?.role === 'ADMIN' ? 'ADMIN' : 'STAFF';
      const user = installDb.getUserById(globalUserId);
      if (!user) throw new Error('Global Nexus user not found');

      const membershipId = installDb.upsertMembership({
        globalUserId,
        companyId: req.activeCompany!.company_id,
        role,
        invitedBy: req.nexusSession!.user.global_user_id,
      });
      writeAudit(req, 'MEMBER_ADDED', 'MEMBERSHIP', membershipId, { global_user_id: globalUserId, username: user.username, role });
      res.status(201).json({ membership_id: membershipId, members: installDb.listCompanyMembers(req.activeCompany!.company_id) });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  router.post('/company/members/create-user', requireSession, requireCompany, requirePerm('manageUsers'), (req, res) => {
    try {
      const username = String(req.body?.username ?? '').trim();
      const fullName = String(req.body?.full_name ?? '').trim();
      const email = req.body?.email ? String(req.body.email).trim() : null;
      const role: CompanyRole = req.body?.role === 'ADMIN' ? 'ADMIN' : 'STAFF';
      if (!username || !fullName) throw new Error('Username and full name are required');
      if (installDb.getUserByUsername(username)) {
        throw new Error(`Global Nexus user "${username}" already exists — use Add Existing User instead`);
      }

      const newUser = installDb.createGlobalUser({ username, fullName, email, isOwner: false });
      const membershipId = installDb.upsertMembership({
        globalUserId: newUser.global_user_id,
        companyId: req.activeCompany!.company_id,
        role,
        invitedBy: req.nexusSession!.user.global_user_id,
      });
      writeAudit(req, 'GLOBAL_USER_AND_MEMBER_CREATED', 'MEMBERSHIP', membershipId, {
        global_user_id: newUser.global_user_id,
        username,
        role,
      });
      res.status(201).json({
        user: newUser,
        membership_id: membershipId,
        members: installDb.listCompanyMembers(req.activeCompany!.company_id),
      });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  router.patch('/company/members/:globalUserId', requireSession, requireCompany, requirePerm('manageUsers'), (req, res) => {
    try {
      const targetUserId = req.params.globalUserId;
      const companyId = req.activeCompany!.company_id;
      const role: CompanyRole = req.body?.role === 'ADMIN' ? 'ADMIN' : 'STAFF';
      const status = req.body?.membership_status === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE';
      const perms = req.body?.permissions ? (req.body.permissions as CompanyPermissions) : defaultPermissionsForRole(role);

      installDb.upsertMembership({
        globalUserId: targetUserId,
        companyId,
        role,
        permissions: perms,
        status,
        invitedBy: req.nexusSession!.user.global_user_id,
      });
      writeAudit(req, 'MEMBER_UPDATED', 'MEMBERSHIP', targetUserId, { role, status });
      res.json({ members: installDb.listCompanyMembers(companyId) });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  router.delete('/company/members/:globalUserId', requireSession, requireCompany, requirePerm('manageUsers'), (req, res) => {
    try {
      const targetUserId = req.params.globalUserId;
      const company = installDb.getCompanyById(req.activeCompany!.company_id)!;
      if (targetUserId === company.company_owner_user_id) {
        res.status(400).json({ error: 'Cannot remove the Company Owner membership' });
        return;
      }
      // Remove membership ONLY — NEVER delete global login identity!
      installDb.db
        .prepare('DELETE FROM company_memberships WHERE global_user_id = ? AND company_id = ?')
        .run(targetUserId, company.company_id);
      writeAudit(req, 'MEMBER_REMOVED', 'MEMBERSHIP', targetUserId, { global_identity_preserved: true });
      res.json({ removed: true, members: installDb.listCompanyMembers(company.company_id) });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  // -------------------------------------------------------------------------
  // 5. DASHBOARD, SEARCH & RECONCILIATION
  // -------------------------------------------------------------------------
  router.get('/dashboard', requireSession, requireCompany, (req, res) => {
    const db = req.companyDb!;
    const recon = workerPay.getReconciliationSummary(db);
    const activeLots = Number(
      (db.prepare("SELECT COUNT(*) AS c FROM lots WHERE status IN ('PLANNED', 'IN_PROGRESS')").get() as { c: number }).c
    );
    const totalLots = Number((db.prepare('SELECT COUNT(*) AS c FROM lots').get() as { c: number }).c);
    const productsCount = Number((db.prepare('SELECT COUNT(*) AS c FROM products WHERE active = 1').get() as { c: number }).c);
    const workersCount = Number((db.prepare('SELECT COUNT(*) AS c FROM workers WHERE active = 1').get() as { c: number }).c);
    const pendingAlt = Number(
      (
        db
          .prepare("SELECT COALESCE(SUM(MAX(0, qty - COALESCE(returned_qty, 0))), 0) AS c FROM alterations WHERE status IN ('PENDING', 'IN_STITCHING', 'PARTIALLY_RETURNED')")
          .get() as { c: number }
      ).c
    );

    const recentLots = db
      .prepare(
        `SELECT l.lot_id, l.lot_number, p.name AS product_name, c.name AS cutter_name,
                l.status, l.planned_qty, l.total_pieces, l.total_dozens, l.created_at,
                COALESCE((SELECT SUM(outstanding_qty) FROM packer_piece_balance b WHERE b.lot_id = l.lot_id AND b.status != 'RECONCILED'), 0) AS packer_outstanding,
                COALESCE((SELECT SUM(held_amount) FROM worker_earnings_ledger e WHERE e.lot_id = l.lot_id AND e.status != 'REVERSED'), 0) AS held_amount
         FROM lots l
         JOIN products p ON p.product_id = l.product_id
         LEFT JOIN workers c ON c.worker_id = l.cutter_id
         ORDER BY l.created_at DESC LIMIT 8`
      )
      .all();

    const holdSettings = db
      .prepare('SELECT per_piece_hold_enabled, per_lot_hold_enabled, hold_effective_date FROM company_settings WHERE id = 1')
      .get();

    const notifications: Array<{ id: string; level: 'info' | 'warning'; title: string; detail: string }> = [];
    if (pendingAlt > 0) {
      notifications.push({
        id: 'notif_alt',
        level: 'warning',
        title: `${pendingAlt} piece(s) pending alteration`,
        detail: 'Assign an eligible Stitching worker in the Alteration queue.',
      });
    }
    if (Number(recon.packer_outstanding_pieces) > 0) {
      notifications.push({
        id: 'notif_packer',
        level: 'info',
        title: `${recon.packer_outstanding_pieces} piece(s) held by Packers`,
        detail: 'Reconcile via FIFO to release linked per-piece financial holds.',
      });
    }

    res.json({
      company: req.activeCompany,
      metrics: {
        ...recon,
        active_lots: activeLots,
        total_lots: totalLots,
        products_count: productsCount,
        workers_count: workersCount,
        pending_alteration_pieces: pendingAlt,
      },
      hold_settings: holdSettings,
      recent_lots: recentLots,
      notifications,
    });
  });

  router.get('/search', requireSession, requireCompany, (req, res) => {
    const q = `%${String(req.query.q ?? '').trim()}%`;
    const db = req.companyDb!;
    res.json({
      products: db.prepare('SELECT product_id, sku, product_code, name FROM products WHERE name LIKE ? OR sku LIKE ? OR COALESCE(product_code, "") LIKE ? LIMIT 5').all(q, q, q),
      workers: db.prepare('SELECT worker_id, code, name, primary_category FROM workers WHERE name LIKE ? OR code LIKE ? LIMIT 5').all(q, q),
      lots: db.prepare('SELECT lot_id, lot_number, status FROM lots WHERE lot_number LIKE ? LIMIT 5').all(q),
    });
  });

  // -------------------------------------------------------------------------
  // 6. MASTERS: PRODUCT GROUPS, TYPES, BRANDS, SIZE GROUPS, REASONS, PRODUCTS & RATES
  // -------------------------------------------------------------------------
  const STAGE_CATEGORY_MAP: Record<ProductionStage, WorkerCategory> = {
    CUTTING: 'CUTTER',
    PRINTING: 'PRINTING_WORKER',
    STITCHING: 'STITCHER',
    PACKING: 'PACKER',
  };

  const normalizeWorkflow = (rawWf: unknown, printingFallback = true): ProductWorkflow => {
    const obj = rawWf && typeof rawWf === 'object' ? (rawWf as Partial<Record<ProductionStage, unknown>>) : {};
    return {
      CUTTING: true,
      PRINTING: obj.PRINTING !== undefined ? Boolean(obj.PRINTING) : printingFallback,
      STITCHING: true,
      PACKING: true,
    };
  };

  router.get('/product-groups', requireSession, requireCompany, (req, res) => {
    const db = req.companyDb!;
    const groups = db
      .prepare(
        `SELECT g.*, sg.name AS default_size_group_name,
                (SELECT COUNT(*) FROM products p WHERE p.product_group_id = g.product_group_id) AS product_count
         FROM product_groups g
         LEFT JOIN size_groups sg ON sg.size_group_id = g.default_size_group_id
         ORDER BY g.name ASC`
      )
      .all() as Array<Record<string, unknown>>;
    const groupRates = db
      .prepare('SELECT * FROM product_group_rates WHERE active = 1 ORDER BY stage ASC')
      .all() as Array<Record<string, unknown>>;

    res.json({
      product_groups: groups.map((g) => ({
        ...g,
        default_workflow: normalizeWorkflow(
          g.default_workflow_json ? JSON.parse(String(g.default_workflow_json)) : {},
          true
        ),
        rates: groupRates.filter((r) => r.product_group_id === g.product_group_id),
      })),
    });
  });

  router.get('/product-groups/:id', requireSession, requireCompany, (req, res) => {
    const db = req.companyDb!;
    const group = db
      .prepare(
        `SELECT g.*, sg.name AS default_size_group_name
         FROM product_groups g
         LEFT JOIN size_groups sg ON sg.size_group_id = g.default_size_group_id
         WHERE g.product_group_id = ?`
      )
      .get(req.params.id) as Record<string, unknown> | undefined;
    if (!group) {
      res.status(404).json({ error: 'Product group not found' });
      return;
    }

    const rates = db
      .prepare('SELECT * FROM product_group_rates WHERE product_group_id = ? AND active = 1 ORDER BY stage ASC')
      .all(req.params.id);
    const rateHistory = db
      .prepare('SELECT * FROM product_group_rates WHERE product_group_id = ? AND active = 0 ORDER BY updated_at DESC LIMIT 30')
      .all(req.params.id);

    const linkedRows = db
      .prepare('SELECT product_id, sku, name, status, workflow_json FROM products WHERE product_group_id = ? ORDER BY name ASC')
      .all(req.params.id) as Array<{ product_id: string; sku: string; name: string; status: string; workflow_json: string }>;

    const linkedProducts = linkedRows.map((p) => {
      const wf = normalizeWorkflow(p.workflow_json ? JSON.parse(p.workflow_json) : {}, true);
      const stages: ProductionStage[] = (['CUTTING', 'PRINTING', 'STITCHING', 'PACKING'] as ProductionStage[]).filter((s) => wf[s]);
      const stageSummaries = stages.map((st) => {
        try {
          const eff = workerPay.resolveEffectiveProductStageRate(db, {
            productId: p.product_id,
            stage: st,
            workerCategory: STAGE_CATEGORY_MAP[st],
          });
          return { stage: st, ...eff };
        } catch {
          return { stage: st, pricing_mode: 'UNCONFIGURED', rate: 0, rate_basis: 'PER_DOZEN', explain: 'Not configured' };
        }
      });
      return { ...p, stage_rates: stageSummaries };
    });

    res.json({
      product_group: {
        ...group,
        default_workflow: normalizeWorkflow(group.default_workflow_json ? JSON.parse(String(group.default_workflow_json)) : {}, true),
        rates,
        rate_history: rateHistory,
      },
      linked_products: linkedProducts,
    });
  });

  router.post('/product-groups/:id/rate-impact-preview', requireSession, requireCompany, requirePerm('manageProducts'), (req, res) => {
    try {
      const db = req.companyDb!;
      const groupId = req.params.id;
      const group = db.prepare('SELECT product_group_id, name FROM product_groups WHERE product_group_id = ?').get(groupId) as
        | { product_group_id: string; name: string }
        | undefined;
      if (!group) throw new Error('Product group not found');

      const incoming = Array.isArray(req.body?.rates) ? (req.body.rates as Array<Record<string, unknown>>) : [];
      const currentRates = db
        .prepare('SELECT stage, rate_basis, rate FROM product_group_rates WHERE product_group_id = ? AND active = 1')
        .all(groupId) as Array<{ stage: ProductionStage; rate_basis: RateBasis; rate: number }>;

      const proposedByStage = new Map<ProductionStage, { rate_basis: RateBasis; rate: number }>();
      for (const r of incoming) {
        const st = String(r.stage) as ProductionStage;
        const val = roundMoney(Number(r.rate));
        if (!['CUTTING', 'PRINTING', 'STITCHING', 'PACKING'].includes(st) || !(val > 0)) continue;
        proposedByStage.set(st, { rate_basis: (String(r.rate_basis || 'PER_DOZEN') as RateBasis), rate: val });
      }

      const linkedProducts = db
        .prepare('SELECT product_id, sku, name, status FROM products WHERE product_group_id = ? ORDER BY name ASC')
        .all(groupId) as Array<{ product_id: string; sku: string; name: string; status: string }>;

      const inheritedChanges: Array<{
        product_id: string;
        sku: string;
        name: string;
        stage: ProductionStage;
        before_rate: number;
        before_basis: RateBasis;
        after_rate: number;
        after_basis: RateBasis;
      }> = [];
      const deltaChanges: Array<{
        product_id: string;
        sku: string;
        name: string;
        stage: ProductionStage;
        delta_amount: number;
        before_rate: number;
        after_rate: number;
        basis: RateBasis;
      }> = [];
      const fixedOverrides: Array<{
        product_id: string;
        sku: string;
        name: string;
        stage: ProductionStage;
        fixed_rate: number;
        basis: RateBasis;
      }> = [];

      for (const p of linkedProducts) {
        for (const [st, prop] of proposedByStage.entries()) {
          const curGroup = currentRates.find((c) => c.stage === st);
          const pRate = db
            .prepare(
              `SELECT rate_id, pricing_mode, rate, rate_basis, delta_amount, delta_basis
               FROM product_worker_rates
               WHERE product_id = ? AND stage = ? AND active = 1 AND worker_id IS NULL AND size_code IS NULL
               LIMIT 1`
            )
            .get(p.product_id, st) as
            | {
                rate_id: string;
                pricing_mode: RatePricingMode;
                rate: number;
                rate_basis: RateBasis;
                delta_amount: number;
                delta_basis: RateBasis | null;
              }
            | undefined;

          const mode: RatePricingMode = pRate?.pricing_mode ?? 'INHERIT_GROUP';
          if (mode === 'FIXED_OVERRIDE') {
            fixedOverrides.push({
              product_id: p.product_id,
              sku: p.sku,
              name: p.name,
              stage: st,
              fixed_rate: Number(pRate?.rate ?? 0),
              basis: pRate?.rate_basis ?? prop.rate_basis,
            });
          } else if (mode === 'GROUP_DELTA' && pRate) {
            const beforeBase = curGroup ? Number(curGroup.rate) : 0;
            const dAmt = Number(pRate.delta_amount ?? 0);
            const dBasis = pRate.delta_basis ?? prop.rate_basis;
            const convBefore = curGroup ? convertRate(dAmt, dBasis, curGroup.rate_basis) : dAmt;
            const convAfter = convertRate(dAmt, dBasis, prop.rate_basis);
            const beforeEff = roundMoney(beforeBase + convBefore);
            const afterEff = roundMoney(prop.rate + convAfter);
            if (beforeEff !== afterEff || curGroup?.rate_basis !== prop.rate_basis) {
              deltaChanges.push({
                product_id: p.product_id,
                sku: p.sku,
                name: p.name,
                stage: st,
                delta_amount: convAfter,
                before_rate: beforeEff,
                after_rate: afterEff,
                basis: prop.rate_basis,
              });
            }
          } else {
            const beforeRate = curGroup ? Number(curGroup.rate) : 0;
            const beforeBasis = curGroup?.rate_basis ?? prop.rate_basis;
            if (beforeRate !== prop.rate || beforeBasis !== prop.rate_basis) {
              inheritedChanges.push({
                product_id: p.product_id,
                sku: p.sku,
                name: p.name,
                stage: st,
                before_rate: beforeRate,
                before_basis: beforeBasis,
                after_rate: prop.rate,
                after_basis: prop.rate_basis,
              });
            }
          }
        }
      }

      res.json({
        product_group_id: groupId,
        group_name: group.name,
        total_linked_products: linkedProducts.length,
        inherited_products: inheritedChanges,
        delta_products: deltaChanges,
        fixed_override_products: fixedOverrides,
        existing_lots_affected: 0,
      });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  router.post('/product-groups/:id/rates', requireSession, requireCompany, requirePerm('manageProducts'), (req, res) => {
    try {
      const db = req.companyDb!;
      const groupId = req.params.id;
      const existing = db.prepare('SELECT product_group_id, name FROM product_groups WHERE product_group_id = ?').get(groupId) as
        | { product_group_id: string; name: string }
        | undefined;
      if (!existing) throw new Error('Product group not found');

      const ratesInput = Array.isArray(req.body?.rates) ? (req.body.rates as Array<Record<string, unknown>>) : [];
      if (ratesInput.length === 0) throw new Error('At least one stage rate is required');

      const now = new Date().toISOString();
      const effectiveFrom = String(req.body?.effective_from || now.slice(0, 10));

      companyDbManager.runInTransaction(db, () => {
        const verRow = db.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM product_group_rates WHERE product_group_id = ?').get(groupId) as { v: number };
        const nextVer = Number(verRow.v) + 1;
        const ins = db.prepare(
          `INSERT INTO product_group_rates (
             group_rate_id, product_group_id, stage, worker_category, rate_basis, rate,
             alteration_rate, effective_from, version, active, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
        );

        for (const r of ratesInput) {
          const stage = String(r.stage) as ProductionStage;
          if (!['CUTTING', 'PRINTING', 'STITCHING', 'PACKING'].includes(stage)) continue;
          const val = roundMoney(Number(r.rate));
          if (!(val > 0)) throw new Error(`Group rate for ${stage} must be greater than zero`);
          const basis = (String(r.rate_basis || 'PER_DOZEN') as RateBasis);
          const altRate = roundMoney(Number(r.alteration_rate ?? 0));

          db.prepare('UPDATE product_group_rates SET active = 0, updated_at = ? WHERE product_group_id = ? AND stage = ? AND active = 1')
            .run(now, groupId, stage);
          ins.run(generateId('grt'), groupId, stage, STAGE_CATEGORY_MAP[stage], basis, val, altRate, effectiveFrom, nextVer, now, now);
        }

        writeAudit(req, 'PRODUCT_GROUP_RATES_UPDATED', 'PRODUCT_GROUP', groupId, {
          name: existing.name,
          version: nextVer,
          note: 'Inherited/delta products update for future lots; existing lots keep frozen snapshots',
        });
      });

      res.json({ updated: true });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  router.post('/product-groups', requireSession, requireCompany, requirePerm('manageProducts'), (req, res) => {
    try {
      const db = req.companyDb!;
      const name = String(req.body?.name ?? '').trim();
      const code = req.body?.code ? normalizeCode(String(req.body.code)) : normalizeCode(name).slice(0, 12);
      if (!name) throw new Error('Product group name is required');
      const dup = db
        .prepare('SELECT product_group_id FROM product_groups WHERE lower(name) = ? OR (code IS NOT NULL AND code = ?)')
        .get(name.toLowerCase(), code);
      if (dup) throw new Error(`Product group "${name}" or code "${code}" already exists`);

      const id = generateId('pg');
      const now = new Date().toISOString();
      const defaultSgId = req.body?.default_size_group_id ? String(req.body.default_size_group_id).trim() : null;
      const defaultWf = normalizeWorkflow(req.body?.default_workflow, true);
      const defaultAltHold = req.body?.default_alteration_hold_enabled === false || req.body?.default_alteration_hold_enabled === 0 ? 0 : 1;
      const defaultAltCap =
        req.body?.default_alteration_hold_qty_cap === null || req.body?.default_alteration_hold_qty_cap === undefined || req.body?.default_alteration_hold_qty_cap === ''
          ? null
          : Math.max(0, Math.floor(Number(req.body.default_alteration_hold_qty_cap)));

      companyDbManager.runInTransaction(db, () => {
        db.prepare(
          `INSERT INTO product_groups (
             product_group_id, code, name, description,
             default_size_group_id, default_workflow_json, default_alteration_hold_enabled, default_alteration_hold_qty_cap,
             active, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
        ).run(id, code || null, name, String(req.body?.description ?? '').trim(), defaultSgId, JSON.stringify(defaultWf), defaultAltHold, defaultAltCap, now, now);

        if (Array.isArray(req.body?.rates)) {
          const ins = db.prepare(
            `INSERT INTO product_group_rates (
               group_rate_id, product_group_id, stage, worker_category, rate_basis, rate,
               alteration_rate, effective_from, version, active, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?)`
          );
          for (const r of req.body.rates as Array<Record<string, unknown>>) {
            const st = String(r.stage) as ProductionStage;
            const val = roundMoney(Number(r.rate));
            if (!['CUTTING', 'PRINTING', 'STITCHING', 'PACKING'].includes(st) || !(val > 0)) continue;
            ins.run(generateId('grt'), id, st, STAGE_CATEGORY_MAP[st], String(r.rate_basis || 'PER_DOZEN'), val, roundMoney(Number(r.alteration_rate ?? 0)), now.slice(0, 10), now, now);
          }
        }
        writeAudit(req, 'PRODUCT_GROUP_CREATED', 'PRODUCT_GROUP', id, { code, name });
      });

      res.status(201).json({ product_group_id: id, code, name });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  router.patch('/product-groups/:id', requireSession, requireCompany, requirePerm('manageProducts'), (req, res) => {
    try {
      const db = req.companyDb!;
      const id = req.params.id;
      const existing = db.prepare('SELECT * FROM product_groups WHERE product_group_id = ?').get(id) as Record<string, unknown> | undefined;
      if (!existing) throw new Error('Product group not found');
      const name = req.body?.name !== undefined ? String(req.body.name).trim() : String(existing.name);
      const code = req.body?.code !== undefined ? normalizeCode(String(req.body.code)) : String(existing.code ?? '');
      if (!name) throw new Error('Product group name is required');
      const dup = db
        .prepare('SELECT product_group_id FROM product_groups WHERE (lower(name) = ? OR (code IS NOT NULL AND code = ?)) AND product_group_id != ?')
        .get(name.toLowerCase(), code, id);
      if (dup) throw new Error(`Another product group already uses "${name}" or code "${code}"`);

      const active = req.body?.active !== undefined ? (req.body.active ? 1 : 0) : Number(existing.active);
      const desc = req.body?.description !== undefined ? String(req.body.description).trim() : String(existing.description ?? '');
      const defaultSgId = req.body?.default_size_group_id !== undefined
        ? (req.body.default_size_group_id ? String(req.body.default_size_group_id).trim() : null)
        : (existing.default_size_group_id as string | null);
      const defaultWf = req.body?.default_workflow !== undefined
        ? normalizeWorkflow(req.body.default_workflow, true)
        : normalizeWorkflow(existing.default_workflow_json ? JSON.parse(String(existing.default_workflow_json)) : {}, true);
      const defaultAltHold = req.body?.default_alteration_hold_enabled !== undefined
        ? (req.body.default_alteration_hold_enabled ? 1 : 0)
        : Number(existing.default_alteration_hold_enabled ?? 1);
      const defaultAltCap = req.body?.default_alteration_hold_qty_cap !== undefined
        ? (req.body.default_alteration_hold_qty_cap === null || req.body.default_alteration_hold_qty_cap === '' ? null : Math.max(0, Math.floor(Number(req.body.default_alteration_hold_qty_cap))))
        : (existing.default_alteration_hold_qty_cap as number | null);

      const now = new Date().toISOString();
      db.prepare(
        `UPDATE product_groups
         SET code = ?, name = ?, description = ?, default_size_group_id = ?, default_workflow_json = ?,
             default_alteration_hold_enabled = ?, default_alteration_hold_qty_cap = ?, active = ?, updated_at = ?
         WHERE product_group_id = ?`
      ).run(code || null, name, desc, defaultSgId, JSON.stringify(defaultWf), defaultAltHold, defaultAltCap, active, now, id);
      writeAudit(req, 'PRODUCT_GROUP_UPDATED', 'PRODUCT_GROUP', id, { before: existing, after: { code, name, desc, active } });
      res.json({ updated: true });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  router.post('/product-groups/:id/toggle-active', requireSession, requireCompany, requirePerm('manageProducts'), (req, res) => {
    try {
      const db = req.companyDb!;
      const existing = db.prepare('SELECT product_group_id, name, active FROM product_groups WHERE product_group_id = ?').get(req.params.id) as
        | { product_group_id: string; name: string; active: number }
        | undefined;
      if (!existing) throw new Error('Product group not found');
      const next = existing.active ? 0 : 1;
      db.prepare('UPDATE product_groups SET active = ?, updated_at = ? WHERE product_group_id = ?').run(next, new Date().toISOString(), req.params.id);
      writeAudit(req, 'PRODUCT_GROUP_TOGGLED', 'PRODUCT_GROUP', req.params.id, { name: existing.name, active: next });
      res.json({ active: next });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  router.delete('/product-groups/:id', requireSession, requireCompany, requirePerm('manageProducts'), (req, res) => {
    try {
      const db = req.companyDb!;
      const id = req.params.id;
      const existing = db.prepare('SELECT product_group_id, name FROM product_groups WHERE product_group_id = ?').get(id) as
        | { product_group_id: string; name: string }
        | undefined;
      if (!existing) {
        res.status(404).json({ error: 'Product group not found' });
        return;
      }
      const productCount = Number((db.prepare('SELECT COUNT(*) AS c FROM products WHERE product_group_id = ?').get(id) as { c: number }).c);
      if (productCount > 0) {
        res.status(409).json({
          error: `Cannot delete Product Group "${existing.name}" because ${productCount} product(s) reference it. Deactivate it instead.`,
          counts: { products: productCount },
        });
        return;
      }
      companyDbManager.runInTransaction(db, () => {
        db.prepare('DELETE FROM product_group_rates WHERE product_group_id = ?').run(id);
        db.prepare('DELETE FROM product_groups WHERE product_group_id = ?').run(id);
        writeAudit(req, 'PRODUCT_GROUP_DELETED', 'PRODUCT_GROUP', id, { name: existing.name });
      });
      res.json({ deleted: true });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  router.get('/product-types', requireSession, requireCompany, (req, res) => {
    const db = req.companyDb!;
    const rows = db
      .prepare(
        `SELECT t.*, (SELECT COUNT(*) FROM products p WHERE p.product_type_id = t.product_type_id) AS product_count
         FROM product_types t ORDER BY t.name ASC`
      )
      .all();
    res.json({ product_types: rows });
  });

  router.post('/product-types', requireSession, requireCompany, requirePerm('manageProducts'), (req, res) => {
    try {
      const db = req.companyDb!;
      const name = String(req.body?.name ?? '').trim();
      if (!name) throw new Error('Product type name is required');
      if (db.prepare('SELECT product_type_id FROM product_types WHERE lower(name) = ?').get(name.toLowerCase())) {
        throw new Error(`Product type "${name}" already exists`);
      }
      const id = generateId('pt');
      const now = new Date().toISOString();
      db.prepare('INSERT INTO product_types (product_type_id, name, active, created_at, updated_at) VALUES (?, ?, 1, ?, ?)').run(id, name, now, now);
      writeAudit(req, 'PRODUCT_TYPE_CREATED', 'PRODUCT_TYPE', id, { name });
      res.status(201).json({ product_type_id: id, name });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  router.patch('/product-types/:id', requireSession, requireCompany, requirePerm('manageProducts'), (req, res) => {
    try {
      const db = req.companyDb!;
      const existing = db.prepare('SELECT * FROM product_types WHERE product_type_id = ?').get(req.params.id) as Record<string, unknown> | undefined;
      if (!existing) throw new Error('Product type not found');
      const name = req.body?.name !== undefined ? String(req.body.name).trim() : String(existing.name);
      if (!name) throw new Error('Product type name is required');
      if (db.prepare('SELECT product_type_id FROM product_types WHERE lower(name) = ? AND product_type_id != ?').get(name.toLowerCase(), req.params.id)) {
        throw new Error(`Product type "${name}" already exists`);
      }
      const active = req.body?.active !== undefined ? (req.body.active ? 1 : 0) : Number(existing.active);
      db.prepare('UPDATE product_types SET name = ?, active = ?, updated_at = ? WHERE product_type_id = ?').run(name, active, new Date().toISOString(), req.params.id);
      writeAudit(req, 'PRODUCT_TYPE_UPDATED', 'PRODUCT_TYPE', req.params.id, { before: existing, after: { name, active } });
      res.json({ updated: true });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  router.post('/product-types/:id/toggle-active', requireSession, requireCompany, requirePerm('manageProducts'), (req, res) => {
    try {
      const db = req.companyDb!;
      const existing = db.prepare('SELECT product_type_id, name, active FROM product_types WHERE product_type_id = ?').get(req.params.id) as
        | { product_type_id: string; name: string; active: number }
        | undefined;
      if (!existing) throw new Error('Product type not found');
      const next = existing.active ? 0 : 1;
      db.prepare('UPDATE product_types SET active = ?, updated_at = ? WHERE product_type_id = ?').run(next, new Date().toISOString(), req.params.id);
      writeAudit(req, 'PRODUCT_TYPE_TOGGLED', 'PRODUCT_TYPE', req.params.id, { name: existing.name, active: next });
      res.json({ active: next });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  router.get('/brands', requireSession, requireCompany, (req, res) => {
    const db = req.companyDb!;
    const rows = db
      .prepare(
        `SELECT b.*, (SELECT COUNT(*) FROM products p WHERE p.brand_id = b.brand_id) AS product_count
         FROM brands b ORDER BY b.name ASC`
      )
      .all();
    res.json({ brands: rows });
  });

  router.post('/brands', requireSession, requireCompany, requirePerm('manageProducts'), (req, res) => {
    try {
      const db = req.companyDb!;
      const name = String(req.body?.name ?? '').trim();
      if (!name) throw new Error('Brand name is required');
      if (db.prepare('SELECT brand_id FROM brands WHERE lower(name) = ?').get(name.toLowerCase())) {
        throw new Error(`Brand "${name}" already exists`);
      }
      const id = generateId('brd');
      const now = new Date().toISOString();
      db.prepare('INSERT INTO brands (brand_id, name, active, created_at, updated_at) VALUES (?, ?, 1, ?, ?)').run(id, name, now, now);
      writeAudit(req, 'BRAND_CREATED', 'BRAND', id, { name });
      res.status(201).json({ brand_id: id, name });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  router.patch('/brands/:id', requireSession, requireCompany, requirePerm('manageProducts'), (req, res) => {
    try {
      const db = req.companyDb!;
      const existing = db.prepare('SELECT * FROM brands WHERE brand_id = ?').get(req.params.id) as Record<string, unknown> | undefined;
      if (!existing) throw new Error('Brand not found');
      const name = req.body?.name !== undefined ? String(req.body.name).trim() : String(existing.name);
      if (!name) throw new Error('Brand name is required');
      if (db.prepare('SELECT brand_id FROM brands WHERE lower(name) = ? AND brand_id != ?').get(name.toLowerCase(), req.params.id)) {
        throw new Error(`Brand "${name}" already exists`);
      }
      const active = req.body?.active !== undefined ? (req.body.active ? 1 : 0) : Number(existing.active);
      db.prepare('UPDATE brands SET name = ?, active = ?, updated_at = ? WHERE brand_id = ?').run(name, active, new Date().toISOString(), req.params.id);
      writeAudit(req, 'BRAND_UPDATED', 'BRAND', req.params.id, { before: existing, after: { name, active } });
      res.json({ updated: true });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  router.post('/brands/:id/toggle-active', requireSession, requireCompany, requirePerm('manageProducts'), (req, res) => {
    try {
      const db = req.companyDb!;
      const existing = db.prepare('SELECT brand_id, name, active FROM brands WHERE brand_id = ?').get(req.params.id) as
        | { brand_id: string; name: string; active: number }
        | undefined;
      if (!existing) throw new Error('Brand not found');
      const next = existing.active ? 0 : 1;
      db.prepare('UPDATE brands SET active = ?, updated_at = ? WHERE brand_id = ?').run(next, new Date().toISOString(), req.params.id);
      writeAudit(req, 'BRAND_TOGGLED', 'BRAND', req.params.id, { name: existing.name, active: next });
      res.json({ active: next });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  router.get('/size-groups', requireSession, requireCompany, (req, res) => {
    const db = req.companyDb!;
    const groups = db
      .prepare(
        `SELECT sg.*, (SELECT COUNT(*) FROM products p WHERE p.size_group_id = sg.size_group_id) AS product_count
         FROM size_groups sg ORDER BY sg.display_order ASC, sg.name ASC`
      )
      .all() as Array<Record<string, unknown>>;
    const allSizes = db
      .prepare('SELECT * FROM sizes ORDER BY display_order ASC, name ASC')
      .all() as Array<Record<string, unknown>>;
    res.json({
      size_groups: groups.map((g) => ({
        ...g,
        sizes: allSizes.filter((s) => s.size_group_id === g.size_group_id && Number(s.active) === 1),
        all_sizes: allSizes.filter((s) => s.size_group_id === g.size_group_id),
      })),
    });
  });

  router.get('/size-groups/:id/usage', requireSession, requireCompany, (req, res) => {
    const db = req.companyDb!;
    const productCount = Number((db.prepare('SELECT COUNT(*) AS c FROM products WHERE size_group_id = ?').get(req.params.id) as { c: number }).c);
    res.json({ product_count: productCount });
  });

  router.post('/size-groups', requireSession, requireCompany, requirePerm('manageProducts'), (req, res) => {
    try {
      const db = req.companyDb!;
      const name = String(req.body?.name ?? '').trim();
      const rawSizes = Array.isArray(req.body?.sizes) ? (req.body.sizes as unknown[]) : [];
      const cleanSizes = rawSizes.map((s) => String(s).trim()).filter(Boolean);
      if (!name) throw new Error('Size group name is required');
      if (cleanSizes.length === 0) throw new Error('At least one size is required in a Size Group');
      if (new Set(cleanSizes.map((s) => s.toLowerCase())).size !== cleanSizes.length) {
        throw new Error('Duplicate sizes are not allowed inside the same Size Group');
      }
      if (db.prepare('SELECT size_group_id FROM size_groups WHERE lower(name) = ?').get(name.toLowerCase())) {
        throw new Error(`Size group "${name}" already exists`);
      }

      const sgId = generateId('sg');
      const now = new Date().toISOString();
      const order = Number(req.body?.display_order ?? 10);

      companyDbManager.runInTransaction(db, () => {
        db.prepare(
          'INSERT INTO size_groups (size_group_id, name, description, display_order, active, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)'
        ).run(sgId, name, String(req.body?.description ?? '').trim(), order, now, now);

        const insSz = db.prepare(
          'INSERT INTO sizes (size_id, size_group_id, name, display_order, active, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)'
        );
        cleanSizes.forEach((szName, idx) => {
          insSz.run(generateId('sz'), sgId, szName, idx + 1, now, now);
        });
        writeAudit(req, 'SIZE_GROUP_CREATED', 'SIZE_GROUP', sgId, { name, sizes: cleanSizes });
      });

      res.status(201).json({ size_group_id: sgId, name, sizes: cleanSizes });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  router.patch('/size-groups/:id', requireSession, requireCompany, requirePerm('manageProducts'), (req, res) => {
    try {
      const db = req.companyDb!;
      const id = req.params.id;
      const existing = db.prepare('SELECT * FROM size_groups WHERE size_group_id = ?').get(id) as Record<string, unknown> | undefined;
      if (!existing) throw new Error('Size group not found');

      const name = req.body?.name !== undefined ? String(req.body.name).trim() : String(existing.name);
      if (!name) throw new Error('Size group name is required');
      if (db.prepare('SELECT size_group_id FROM size_groups WHERE lower(name) = ? AND size_group_id != ?').get(name.toLowerCase(), id)) {
        throw new Error(`Size group "${name}" already exists`);
      }

      const rawSizes = Array.isArray(req.body?.sizes) ? (req.body.sizes as unknown[]).map((s) => String(s).trim()).filter(Boolean) : null;
      if (rawSizes) {
        if (rawSizes.length === 0) throw new Error('At least one active size is required');
        if (new Set(rawSizes.map((s) => s.toLowerCase())).size !== rawSizes.length) {
          throw new Error('Duplicate sizes are not allowed inside the same Size Group');
        }
      }

      const now = new Date().toISOString();
      companyDbManager.runInTransaction(db, () => {
        db.prepare('UPDATE size_groups SET name = ?, description = ?, display_order = ?, active = ?, updated_at = ? WHERE size_group_id = ?').run(
          name,
          req.body?.description !== undefined ? String(req.body.description).trim() : String(existing.description ?? ''),
          req.body?.display_order !== undefined ? Number(req.body.display_order) : Number(existing.display_order),
          req.body?.active !== undefined ? (req.body.active ? 1 : 0) : Number(existing.active),
          now,
          id
        );

        if (rawSizes) {
          // Deactivate sizes removed from the active list (never hard-delete to preserve audit/history)
          db.prepare('UPDATE sizes SET active = 0, updated_at = ? WHERE size_group_id = ?').run(now, id);
          rawSizes.forEach((szName, idx) => {
            const match = db
              .prepare('SELECT size_id FROM sizes WHERE size_group_id = ? AND name = ?')
              .get(id, szName) as { size_id: string } | undefined;
            if (match) {
              db.prepare('UPDATE sizes SET active = 1, display_order = ?, updated_at = ? WHERE size_id = ?').run(idx + 1, now, match.size_id);
            } else {
              db.prepare('INSERT INTO sizes (size_id, size_group_id, name, display_order, active, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)')
                .run(generateId('sz'), id, szName, idx + 1, now, now);
            }
          });
        }
        writeAudit(req, 'SIZE_GROUP_UPDATED', 'SIZE_GROUP', id, { name, sizes: rawSizes });
      });

      res.json({ updated: true });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  router.post('/size-groups/:id/toggle-active', requireSession, requireCompany, requirePerm('manageProducts'), (req, res) => {
    try {
      const db = req.companyDb!;
      const existing = db.prepare('SELECT size_group_id, name, active FROM size_groups WHERE size_group_id = ?').get(req.params.id) as
        | { size_group_id: string; name: string; active: number }
        | undefined;
      if (!existing) throw new Error('Size group not found');
      const next = existing.active ? 0 : 1;
      db.prepare('UPDATE size_groups SET active = ?, updated_at = ? WHERE size_group_id = ?').run(next, new Date().toISOString(), req.params.id);
      writeAudit(req, 'SIZE_GROUP_TOGGLED', 'SIZE_GROUP', req.params.id, { name: existing.name, active: next });
      res.json({ active: next });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  router.delete('/size-groups/:id', requireSession, requireCompany, requirePerm('manageProducts'), (req, res) => {
    try {
      const db = req.companyDb!;
      const id = req.params.id;
      const existing = db.prepare('SELECT size_group_id, name FROM size_groups WHERE size_group_id = ?').get(id) as
        | { size_group_id: string; name: string }
        | undefined;
      if (!existing) {
        res.status(404).json({ error: 'Size group not found' });
        return;
      }
      const productCount = Number((db.prepare('SELECT COUNT(*) AS c FROM products WHERE size_group_id = ?').get(id) as { c: number }).c);
      if (productCount > 0) {
        res.status(409).json({
          error: `Cannot delete Size Group "${existing.name}" because ${productCount} product(s) reference it. Deactivate it instead.`,
          counts: { products: productCount },
        });
        return;
      }
      companyDbManager.runInTransaction(db, () => {
        db.prepare('DELETE FROM sizes WHERE size_group_id = ?').run(id);
        db.prepare('DELETE FROM size_groups WHERE size_group_id = ?').run(id);
        writeAudit(req, 'SIZE_GROUP_DELETED', 'SIZE_GROUP', id, { name: existing.name });
      });
      res.json({ deleted: true });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  router.get('/reasons', requireSession, requireCompany, (req, res) => {
    const db = req.companyDb!;
    res.json({
      reasons: db.prepare('SELECT * FROM reason_masters ORDER BY reason_type ASC, name ASC').all(),
    });
  });

  router.post('/reasons', requireSession, requireCompany, requirePerm('manageProducts'), (req, res) => {
    try {
      const db = req.companyDb!;
      const reasonType = String(req.body?.reason_type ?? '');
      const code = normalizeCode(String(req.body?.code ?? ''));
      const name = String(req.body?.name ?? '').trim();
      const penaltyMode = String(req.body?.penalty_mode || 'NONE');
      const penaltyAmount = roundMoney(Number(req.body?.penalty_amount ?? 0));
      if (!['ALTERATION', 'DEFECT', 'HOLD_RELEASE', 'ADJUSTMENT'].includes(reasonType) || !code || !name) {
        throw new Error('Valid reason_type, unique code, and name are required');
      }
      if (!['NONE', 'FIXED', 'PER_PIECE'].includes(penaltyMode) || penaltyAmount < 0) {
        throw new Error('Invalid defect/adjustment penalty rule');
      }
      if (db.prepare('SELECT reason_id FROM reason_masters WHERE code = ?').get(code)) {
        throw new Error(`Reason code "${code}" already exists`);
      }
      const id = generateId('rsn');
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO reason_masters (reason_id, reason_type, code, name, penalty_mode, penalty_amount, active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`
      ).run(id, reasonType, code, name, penaltyMode, penaltyAmount, now, now);
      writeAudit(req, 'REASON_MASTER_CREATED', 'REASON', id, { reasonType, code, name, penaltyMode, penaltyAmount });
      res.status(201).json({ reason_id: id });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  router.patch('/reasons/:id', requireSession, requireCompany, requirePerm('manageProducts'), (req, res) => {
    try {
      const db = req.companyDb!;
      const existing = db.prepare('SELECT * FROM reason_masters WHERE reason_id = ?').get(req.params.id) as Record<string, unknown> | undefined;
      if (!existing) throw new Error('Reason master not found');
      const name = req.body?.name !== undefined ? String(req.body.name).trim() : String(existing.name);
      const penaltyMode = req.body?.penalty_mode !== undefined ? String(req.body.penalty_mode) : String(existing.penalty_mode);
      const penaltyAmount = req.body?.penalty_amount !== undefined ? roundMoney(Number(req.body.penalty_amount)) : Number(existing.penalty_amount);
      const active = req.body?.active !== undefined ? (req.body.active ? 1 : 0) : Number(existing.active);
      if (!name || penaltyAmount < 0) throw new Error('Valid name and non-negative penalty required');
      db.prepare('UPDATE reason_masters SET name = ?, penalty_mode = ?, penalty_amount = ?, active = ?, updated_at = ? WHERE reason_id = ?')
        .run(name, penaltyMode, penaltyAmount, active, new Date().toISOString(), req.params.id);
      writeAudit(req, 'REASON_MASTER_UPDATED', 'REASON', req.params.id, { before: existing, after: { name, penaltyMode, penaltyAmount, active } });
      res.json({ updated: true });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  router.post('/reasons/:id/toggle-active', requireSession, requireCompany, requirePerm('manageProducts'), (req, res) => {
    try {
      const db = req.companyDb!;
      const existing = db.prepare('SELECT reason_id, code, active FROM reason_masters WHERE reason_id = ?').get(req.params.id) as
        | { reason_id: string; code: string; active: number }
        | undefined;
      if (!existing) throw new Error('Reason master not found');
      const next = existing.active ? 0 : 1;
      db.prepare('UPDATE reason_masters SET active = ?, updated_at = ? WHERE reason_id = ?').run(next, new Date().toISOString(), req.params.id);
      writeAudit(req, 'REASON_MASTER_TOGGLED', 'REASON', req.params.id, { code: existing.code, active: next });
      res.json({ active: next });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  // Defect Penalty Rules Master CRUD
  router.get('/defect-penalty-rules', requireSession, requireCompany, (req, res) => {
    const db = req.companyDb!;
    const rules = db
      .prepare(
        `SELECT r.*, p.name AS product_name, p.sku AS product_sku
         FROM defect_penalty_rules r
         LEFT JOIN products p ON p.product_id = r.product_id
         ORDER BY r.active DESC, r.created_at DESC`
      )
      .all();
    res.json({ rules });
  });

  router.post('/defect-penalty-rules', requireSession, requireCompany, requirePerm('manageProducts'), (req, res) => {
    try {
      const db = req.companyDb!;
      const productId = req.body?.product_id ? String(req.body.product_id).trim() : null;
      const stage = req.body?.stage ? String(req.body.stage).trim() : null;
      const defectCategory = String(req.body?.defect_category ?? '').trim();
      const penaltyBasis = String(req.body?.penalty_basis ?? 'PER_PIECE').trim();
      const penaltyAmount = roundMoney(Number(req.body?.penalty_amount ?? 0));
      if (!defectCategory) throw new Error('Defect category is required');
      if (stage && !['CUTTING', 'PRINTING', 'STITCHING', 'PACKING'].includes(stage)) {
        throw new Error('Invalid production stage');
      }
      if (!['FIXED', 'PER_PIECE'].includes(penaltyBasis) || penaltyAmount < 0) {
        throw new Error('Valid penalty basis (FIXED | PER_PIECE) and non-negative amount required');
      }
      const id = generateId('dpr');
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO defect_penalty_rules (penalty_rule_id, product_id, stage, defect_category, penalty_basis, penalty_amount, active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`
      ).run(id, productId, stage, defectCategory, penaltyBasis, penaltyAmount, now, now);
      writeAudit(req, 'DEFECT_PENALTY_RULE_CREATED', 'DEFECT_PENALTY_RULE', id, { productId, stage, defectCategory, penaltyBasis, penaltyAmount });
      res.status(201).json({ penalty_rule_id: id });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  router.patch('/defect-penalty-rules/:ruleId', requireSession, requireCompany, requirePerm('manageProducts'), (req, res) => {
    try {
      const db = req.companyDb!;
      const existing = db.prepare('SELECT * FROM defect_penalty_rules WHERE penalty_rule_id = ?').get(req.params.ruleId) as
        | Record<string, unknown>
        | undefined;
      if (!existing) throw new Error('Defect penalty rule not found');
      const defectCategory = req.body?.defect_category !== undefined ? String(req.body.defect_category).trim() : String(existing.defect_category);
      const penaltyBasis = req.body?.penalty_basis !== undefined ? String(req.body.penalty_basis) : String(existing.penalty_basis);
      const penaltyAmount = req.body?.penalty_amount !== undefined ? roundMoney(Number(req.body.penalty_amount)) : Number(existing.penalty_amount);
      const stage = req.body?.stage !== undefined ? (req.body.stage ? String(req.body.stage) : null) : (existing.stage as string | null);
      const productId = req.body?.product_id !== undefined ? (req.body.product_id ? String(req.body.product_id) : null) : (existing.product_id as string | null);
      const active = req.body?.active !== undefined ? (req.body.active ? 1 : 0) : Number(existing.active);
      if (!defectCategory || !['FIXED', 'PER_PIECE'].includes(penaltyBasis) || penaltyAmount < 0) {
        throw new Error('Valid defect category, basis, and non-negative amount required');
      }
      db.prepare(
        `UPDATE defect_penalty_rules
         SET product_id = ?, stage = ?, defect_category = ?, penalty_basis = ?, penalty_amount = ?, active = ?, updated_at = ?
         WHERE penalty_rule_id = ?`
      ).run(productId, stage, defectCategory, penaltyBasis, penaltyAmount, active, new Date().toISOString(), req.params.ruleId);
      writeAudit(req, 'DEFECT_PENALTY_RULE_UPDATED', 'DEFECT_PENALTY_RULE', req.params.ruleId, { defectCategory, penaltyBasis, penaltyAmount, active });
      res.json({ updated: true });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  router.post('/defect-penalty-rules/:ruleId/toggle-active', requireSession, requireCompany, requirePerm('manageProducts'), (req, res) => {
    try {
      const db = req.companyDb!;
      const existing = db.prepare('SELECT penalty_rule_id, active FROM defect_penalty_rules WHERE penalty_rule_id = ?').get(req.params.ruleId) as
        | { penalty_rule_id: string; active: number }
        | undefined;
      if (!existing) throw new Error('Defect penalty rule not found');
      const next = existing.active ? 0 : 1;
      db.prepare('UPDATE defect_penalty_rules SET active = ?, updated_at = ? WHERE penalty_rule_id = ?').run(next, new Date().toISOString(), req.params.ruleId);
      res.json({ active: next });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  // Helper to enrich product rows cleanly with live Group Inheritance, Deltas, Custom Sizes & Workflow
  const buildProductResponse = (db: NonNullable<Request['companyDb']>, p: Record<string, unknown>) => {
    const productId = String(p.product_id);
    const activeRates = db
      .prepare(
        `SELECT r.*, w.name AS worker_name
         FROM product_worker_rates r
         LEFT JOIN workers w ON w.worker_id = r.worker_id
         WHERE r.product_id = ? AND r.active = 1
         ORDER BY r.stage ASC, r.size_code ASC`
      )
      .all(productId) as Array<Record<string, unknown>>;

    const rateHistory = db
      .prepare(
        `SELECT r.*, w.name AS worker_name
         FROM product_worker_rates r
         LEFT JOIN workers w ON w.worker_id = r.worker_id
         WHERE r.product_id = ? AND r.active = 0
         ORDER BY r.updated_at DESC LIMIT 30`
      )
      .all(productId) as Array<Record<string, unknown>>;

    const wf = normalizeWorkflow(
      p.workflow_json ? JSON.parse(String(p.workflow_json)) : {},
      Number(p.printing_applicable ?? 1) === 1
    );
    const reqStages = (['CUTTING', 'PRINTING', 'STITCHING', 'PACKING'] as ProductionStage[]).filter((s) => wf[s]);

    let standardCostPerPiece = 0;
    const missingStages: string[] = [];
    const effectiveRates: Record<string, unknown> = {};

    for (const st of reqStages) {
      try {
        const eff = workerPay.resolveEffectiveProductStageRate(db, {
          productId,
          stage: st,
          workerCategory: STAGE_CATEGORY_MAP[st],
        });
        effectiveRates[st] = eff;
        if (eff.rate_basis === 'PER_PIECE') standardCostPerPiece += eff.rate;
        else if (eff.rate_basis === 'PER_DOZEN') standardCostPerPiece += eff.rate / 12;
      } catch {
        missingStages.push(st);
      }
    }

    // Enrich explicit active rate rows with resolved effective value & explainability
    const enrichedRates = activeRates.map((r) => {
      try {
        const eff = workerPay.resolveEffectiveProductStageRate(db, {
          productId,
          stage: r.stage as ProductionStage,
          workerCategory: r.worker_category as WorkerCategory,
          workerId: r.worker_id ? String(r.worker_id) : undefined,
          sizeCode: r.size_code ? String(r.size_code) : undefined,
        });
        return {
          ...r,
          effective_rate: eff.rate,
          effective_basis: eff.rate_basis,
          explain: eff.explain,
        };
      } catch {
        return {
          ...r,
          effective_rate: Number(r.rate ?? 0),
          effective_basis: r.rate_basis,
          explain: 'Pending group base rate',
        };
      }
    });

    const sizes = JSON.parse(String(p.sizes_json || '[]')) as string[];
    const customSizes = JSON.parse(String(p.custom_sizes_json || '[]')) as string[];

    return {
      ...p,
      size_mode: String(p.size_mode || 'SIZE_GROUP'),
      custom_sizes: customSizes,
      sizes,
      workflow: wf,
      workflow_inherited: Number(p.workflow_inherited ?? 1),
      rates: enrichedRates,
      effective_rates: effectiveRates,
      rate_history: rateHistory,
      missing_stages: missingStages,
      standard_cost_per_piece: roundMoney(standardCostPerPiece),
      standard_cost_per_dozen: roundMoney(standardCostPerPiece * 12),
    };
  };

  router.get('/products', requireSession, requireCompany, (req, res) => {
    const db = req.companyDb!;
    const statusFilter = String(req.query.status ?? 'ALL').toUpperCase();
    const pgId = req.query.product_group_id ? String(req.query.product_group_id) : '';
    const sgId = req.query.size_group_id ? String(req.query.size_group_id) : '';
    const q = String(req.query.q ?? '').trim().toLowerCase();

    const rows = db
      .prepare(
        `SELECT p.*,
                pg.name AS product_group_name,
                pt.name AS product_type_name,
                br.name AS brand_name,
                COALESCE(sg.name, p.size_group_name) AS resolved_size_group_name,
                (SELECT COUNT(*) FROM lots l WHERE l.product_id = p.product_id) AS lot_count,
                (SELECT COUNT(*) FROM worker_earnings_ledger e WHERE e.product_id = p.product_id AND e.status != 'REVERSED') AS earning_count
         FROM products p
         LEFT JOIN product_groups pg ON pg.product_group_id = p.product_group_id
         LEFT JOIN product_types pt ON pt.product_type_id = p.product_type_id
         LEFT JOIN brands br ON br.brand_id = p.brand_id
         LEFT JOIN size_groups sg ON sg.size_group_id = p.size_group_id
         ORDER BY p.name ASC`
      )
      .all() as Array<Record<string, unknown>>;

    const filtered = rows.filter((p) => {
      if (statusFilter !== 'ALL' && String(p.status) !== statusFilter) return false;
      if (pgId && String(p.product_group_id ?? '') !== pgId) return false;
      if (sgId && String(p.size_group_id ?? '') !== sgId) return false;
      if (q) {
        const hay = `${p.name} ${p.sku} ${p.product_code ?? ''} ${p.product_group_name ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    res.json({ products: filtered.map((p) => buildProductResponse(db, p)) });
  });

  router.get('/products/:productId', requireSession, requireCompany, (req, res) => {
    const db = req.companyDb!;
    const p = db
      .prepare(
        `SELECT p.*,
                pg.name AS product_group_name,
                pt.name AS product_type_name,
                br.name AS brand_name,
                COALESCE(sg.name, p.size_group_name) AS resolved_size_group_name,
                (SELECT COUNT(*) FROM lots l WHERE l.product_id = p.product_id) AS lot_count,
                (SELECT COUNT(*) FROM worker_earnings_ledger e WHERE e.product_id = p.product_id AND e.status != 'REVERSED') AS earning_count
         FROM products p
         LEFT JOIN product_groups pg ON pg.product_group_id = p.product_group_id
         LEFT JOIN product_types pt ON pt.product_type_id = p.product_type_id
         LEFT JOIN brands br ON br.brand_id = p.brand_id
         LEFT JOIN size_groups sg ON sg.size_group_id = p.size_group_id
         WHERE p.product_id = ?`
      )
      .get(req.params.productId) as Record<string, unknown> | undefined;
    if (!p) {
      res.status(404).json({ error: 'Product not found' });
      return;
    }
    res.json({ product: buildProductResponse(db, p) });
  });

  router.get('/products/:productId/usage', requireSession, requireCompany, (req, res) => {
    const db = req.companyDb!;
    const lotCount = Number((db.prepare('SELECT COUNT(*) AS c FROM lots WHERE product_id = ?').get(req.params.productId) as { c: number }).c);
    const earningCount = Number(
      (db.prepare("SELECT COUNT(*) AS c FROM worker_earnings_ledger WHERE product_id = ? AND status != 'REVERSED'").get(req.params.productId) as { c: number }).c
    );
    res.json({ lot_count: lotCount, earning_count: earningCount, snapshot_protected: lotCount > 0 });
  });

  const validateRateEntry = (
    db: NonNullable<Request['companyDb']>,
    productGroupId: string | null,
    r: Record<string, unknown>,
    allowedSizes: string[]
  ) => {
    const stage = String(r.stage) as ProductionStage;
    const category = String(r.worker_category || STAGE_CATEGORY_MAP[stage]) as WorkerCategory;
    const pricingMode = String(r.pricing_mode || 'FIXED_OVERRIDE') as RatePricingMode;
    if (!['INHERIT_GROUP', 'GROUP_DELTA', 'FIXED_OVERRIDE'].includes(pricingMode)) {
      throw new Error(`Invalid pricing_mode "${pricingMode}" on ${stage}`);
    }
    if (r.size_code && !allowedSizes.includes(String(r.size_code))) {
      throw new Error(`Rate size "${String(r.size_code)}" does not belong to this product's sizes`);
    }

    const rateBasis = String(r.rate_basis || 'PER_DOZEN') as RateBasis;
    const deltaAmt = roundMoney(Number(r.delta_amount ?? 0));
    const deltaBasis = (r.delta_basis ? String(r.delta_basis) : rateBasis) as RateBasis;
    const explicitRate = roundMoney(Number(r.rate ?? 0));

    if (pricingMode === 'FIXED_OVERRIDE' && !(explicitRate > 0)) {
      throw new Error(`Fixed override rate for ${stage} must be greater than zero`);
    }

    if ((pricingMode === 'INHERIT_GROUP' || pricingMode === 'GROUP_DELTA') && productGroupId) {
      const grpRate = db
        .prepare('SELECT rate_basis, rate FROM product_group_rates WHERE product_group_id = ? AND stage = ? AND active = 1 ORDER BY version DESC LIMIT 1')
        .get(productGroupId, stage) as { rate_basis: RateBasis; rate: number } | undefined;
      if (pricingMode === 'GROUP_DELTA' && grpRate) {
        const convertedDelta = convertRate(deltaAmt, deltaBasis, grpRate.rate_basis);
        if (!(grpRate.rate + convertedDelta > 0)) {
          throw new Error(`Group rate + delta for ${stage} must be positive`);
        }
      } else if (pricingMode === 'GROUP_DELTA' && deltaBasis === 'PER_LOT' && rateBasis !== 'PER_LOT') {
        throw new Error('INCOMPATIBLE_RATE_BASIS: PER_LOT delta cannot combine with per-piece/per-dozen basis');
      }
    }

    return {
      stage,
      category,
      pricingMode,
      rateBasis,
      rate: pricingMode === 'FIXED_OVERRIDE' ? explicitRate : Math.max(0, explicitRate),
      deltaAmount: pricingMode === 'GROUP_DELTA' ? deltaAmt : 0,
      deltaBasis: pricingMode === 'GROUP_DELTA' ? deltaBasis : null,
      overrideReason: String(r.override_reason ?? '').trim(),
      alterationRate: roundMoney(Number(r.alteration_rate ?? 0)),
      workerId: r.worker_id ? String(r.worker_id) : null,
      sizeCode: r.size_code ? String(r.size_code).trim() : null,
    };
  };

  router.post('/products', requireSession, requireCompany, requirePerm('manageProducts'), (req, res) => {
    try {
      const db = req.companyDb!;
      const name = String(req.body?.name ?? '').trim();
      const sku = normalizeCode(String(req.body?.sku ?? req.body?.product_code ?? ''));
      const productCode = normalizeCode(String(req.body?.product_code ?? sku));
      if (!name || !sku || !productCode) throw new Error('Product name, SKU, and product code are required');

      const sizeMode = String(req.body?.size_mode || 'SIZE_GROUP').toUpperCase() === 'CUSTOM' ? 'CUSTOM' : 'SIZE_GROUP';
      let sizeGroupId: string | null = req.body?.size_group_id ? String(req.body.size_group_id).trim() : null;
      let sizeGroupName = 'Custom Sizes';
      let customSizes: string[] = [];
      let requestedSizes: string[] = [];

      if (sizeMode === 'CUSTOM') {
        const rawCustom = Array.isArray(req.body?.custom_sizes)
          ? req.body.custom_sizes
          : Array.isArray(req.body?.sizes)
          ? req.body.sizes
          : [];
        customSizes = (rawCustom as unknown[]).map((s) => String(s).trim()).filter(Boolean);
        if (customSizes.length === 0) {
          throw new Error('CUSTOM_SIZES_REQUIRED: Add at least one custom size for this product');
        }
        if (new Set(customSizes.map((s) => s.toLowerCase())).size !== customSizes.length) {
          throw new Error('Duplicate custom sizes are not allowed on the same product');
        }
        sizeGroupId = null;
        sizeGroupName = 'Custom Sizes';
        requestedSizes = customSizes;
      } else {
        if (!sizeGroupId) {
          throw new Error('SIZE_GROUP_REQUIRED: Selecting a valid Size Group is mandatory (or switch to Custom Sizes)');
        }
        const sgRow = db.prepare('SELECT size_group_id, name, active FROM size_groups WHERE size_group_id = ?').get(sizeGroupId) as
          | { size_group_id: string; name: string; active: number }
          | undefined;
        if (!sgRow || !sgRow.active) {
          throw new Error(`SIZE_GROUP_INVALID: Size Group "${sizeGroupId}" does not exist or is inactive`);
        }
        sizeGroupName = sgRow.name;
        const groupSizes = (
          db.prepare('SELECT name FROM sizes WHERE size_group_id = ? AND active = 1 ORDER BY display_order ASC').all(sizeGroupId) as Array<{ name: string }>
        ).map((r) => r.name);
        if (groupSizes.length === 0) {
          throw new Error(`Size Group "${sgRow.name}" has no active sizes`);
        }
        requestedSizes = Array.isArray(req.body?.sizes) && req.body.sizes.length
          ? (req.body.sizes as unknown[]).map((s) => String(s).trim()).filter(Boolean)
          : groupSizes;
        for (const s of requestedSizes) {
          if (!groupSizes.includes(s)) {
            throw new Error(`Size "${s}" does not belong to Size Group "${sgRow.name}"`);
          }
        }
      }

      const productGroupId = req.body?.product_group_id ? String(req.body.product_group_id).trim() : null;
      const productTypeId = req.body?.product_type_id ? String(req.body.product_type_id).trim() : null;
      const brandId = req.body?.brand_id ? String(req.body.brand_id).trim() : null;

      let categoryLabel = String(req.body?.category ?? 'Finished Goods');
      let pgDefaults: { default_workflow_json?: string; default_alteration_hold_enabled?: number; default_alteration_hold_qty_cap?: number | null } | undefined;
      if (productGroupId) {
        const pg = db
          .prepare('SELECT name, default_workflow_json, default_alteration_hold_enabled, default_alteration_hold_qty_cap FROM product_groups WHERE product_group_id = ?')
          .get(productGroupId) as
          | { name: string; default_workflow_json?: string; default_alteration_hold_enabled?: number; default_alteration_hold_qty_cap?: number | null }
          | undefined;
        if (!pg) throw new Error('Selected Product Group not found');
        categoryLabel = pg.name;
        pgDefaults = pg;
      }

      const status = String(req.body?.status ?? 'ACTIVE').toUpperCase();
      if (!['DRAFT', 'ACTIVE', 'INACTIVE'].includes(status)) throw new Error('Invalid product status');

      const wfInherited = req.body?.workflow_inherited === false || req.body?.workflow_inherited === 0 ? 0 : 1;
      const baseWf =
        wfInherited && pgDefaults?.default_workflow_json
          ? JSON.parse(pgDefaults.default_workflow_json)
          : req.body?.workflow;
      const workflow = normalizeWorkflow(
        req.body?.workflow ?? baseWf,
        req.body?.printing_applicable !== undefined ? Boolean(req.body.printing_applicable) : true
      );
      const printingApplicable = workflow.PRINTING ? 1 : 0;

      const altHoldEnabled = req.body?.alteration_hold_enabled !== undefined
        ? (req.body.alteration_hold_enabled === false || req.body.alteration_hold_enabled === 0 ? 0 : 1)
        : (pgDefaults?.default_alteration_hold_enabled ?? 1);
      const altHoldCap =
        req.body?.alteration_hold_qty_cap === null || req.body?.alteration_hold_qty_cap === undefined || req.body?.alteration_hold_qty_cap === ''
          ? (pgDefaults?.default_alteration_hold_qty_cap ?? null)
          : Math.max(0, Math.floor(Number(req.body.alteration_hold_qty_cap)));

      const ratesInput = Array.isArray(req.body?.rates) ? (req.body.rates as Array<Record<string, unknown>>) : [];
      const validatedRates = ratesInput
        .filter((r) => {
          const pm = String(r.pricing_mode || 'FIXED_OVERRIDE');
          return pm === 'INHERIT_GROUP' || pm === 'GROUP_DELTA' || Number(r.rate) > 0;
        })
        .map((r) => validateRateEntry(db, productGroupId, r, requestedSizes));

      const productId = generateId('prd');
      const now = new Date().toISOString();

      companyDbManager.runInTransaction(db, () => {
        db.prepare(
          `INSERT INTO products (
             product_id, sku, product_code, name, category, unit,
             product_group_id, product_type_id, brand_id, size_group_id, size_group_name,
             size_mode, custom_sizes_json, sizes_json, selling_price, status,
             printing_applicable, workflow_json, workflow_inherited,
             alteration_hold_enabled, alteration_hold_qty_cap, notes, active, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          productId,
          sku,
          productCode,
          name,
          categoryLabel,
          String(req.body?.unit ?? 'PCS'),
          productGroupId,
          productTypeId,
          brandId,
          sizeGroupId,
          sizeGroupName,
          sizeMode,
          JSON.stringify(customSizes),
          JSON.stringify(requestedSizes),
          roundMoney(Number(req.body?.selling_price ?? 0)),
          status,
          printingApplicable,
          JSON.stringify(workflow),
          wfInherited,
          altHoldEnabled,
          altHoldCap,
          String(req.body?.notes ?? ''),
          status === 'ACTIVE' ? 1 : 0,
          now,
          now
        );

        const stmt = db.prepare(
          `INSERT INTO product_worker_rates (
             rate_id, product_id, stage, worker_category, worker_id, size_code,
             rate_basis, rate, pricing_mode, delta_amount, delta_basis, override_reason, alteration_rate,
             effective_from, version, currency, active, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'INR', 1, ?, ?)`
        );
        for (const r of validatedRates) {
          stmt.run(
            generateId('rate'),
            productId,
            r.stage,
            r.category,
            r.workerId,
            r.sizeCode,
            r.rateBasis,
            r.rate,
            r.pricingMode,
            r.deltaAmount,
            r.deltaBasis,
            r.overrideReason,
            r.alterationRate,
            now.slice(0, 10),
            now,
            now
          );
        }

        if (status === 'ACTIVE') {
          const reqStages = (['CUTTING', 'PRINTING', 'STITCHING', 'PACKING'] as ProductionStage[]).filter((s) => workflow[s]);
          for (const st of reqStages) {
            workerPay.resolveEffectiveProductStageRate(db, {
              productId,
              stage: st,
              workerCategory: STAGE_CATEGORY_MAP[st],
            });
          }
        }

        writeAudit(req, 'PRODUCT_CREATED', 'PRODUCT', productId, {
          sku,
          product_code: productCode,
          name,
          size_mode: sizeMode,
          size_group_id: sizeGroupId,
          workflow,
          status,
          rates_count: validatedRates.length,
        });
      });

      res.status(201).json({ product_id: productId });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  router.patch('/products/:productId', requireSession, requireCompany, requirePerm('manageProducts'), (req, res) => {
    try {
      const db = req.companyDb!;
      const productId = req.params.productId;
      const existing = db.prepare('SELECT * FROM products WHERE product_id = ?').get(productId) as Record<string, unknown> | undefined;
      if (!existing) throw new Error('Product not found');

      const name = req.body?.name !== undefined ? String(req.body.name).trim() : String(existing.name);
      const sku = req.body?.sku !== undefined ? normalizeCode(String(req.body.sku)) : String(existing.sku);
      const productCode = req.body?.product_code !== undefined
        ? normalizeCode(String(req.body.product_code))
        : String(existing.product_code ?? sku);
      if (!name || !sku || !productCode) throw new Error('Product name, SKU, and code are required');

      const nextSizeMode = req.body?.size_mode !== undefined
        ? (String(req.body.size_mode).toUpperCase() === 'CUSTOM' ? 'CUSTOM' : 'SIZE_GROUP')
        : (String(existing.size_mode || 'SIZE_GROUP') === 'CUSTOM' ? 'CUSTOM' : 'SIZE_GROUP');

      let nextSgId: string | null = req.body?.size_group_id !== undefined
        ? (req.body.size_group_id ? String(req.body.size_group_id).trim() : null)
        : (existing.size_group_id ? String(existing.size_group_id) : null);
      let nextSgName = String(existing.size_group_name ?? 'Custom');
      let nextCustomSizes = JSON.parse(String(existing.custom_sizes_json || '[]')) as string[];
      let finalSizes: string[] = [];

      if (nextSizeMode === 'CUSTOM') {
        const rawCustom = Array.isArray(req.body?.custom_sizes)
          ? req.body.custom_sizes
          : Array.isArray(req.body?.sizes)
          ? req.body.sizes
          : nextCustomSizes.length
          ? nextCustomSizes
          : JSON.parse(String(existing.sizes_json || '[]'));
        nextCustomSizes = (rawCustom as unknown[]).map((s) => String(s).trim()).filter(Boolean);
        if (nextCustomSizes.length === 0) throw new Error('CUSTOM_SIZES_REQUIRED: At least one custom size is required');
        if (new Set(nextCustomSizes.map((s) => s.toLowerCase())).size !== nextCustomSizes.length) {
          throw new Error('Duplicate custom sizes are not allowed');
        }
        nextSgId = null;
        nextSgName = 'Custom Sizes';
        finalSizes = nextCustomSizes;
      } else {
        if (!nextSgId) throw new Error('SIZE_GROUP_REQUIRED: Product must stay linked to a valid Size Group');
        const sgRow = db.prepare('SELECT size_group_id, name, active FROM size_groups WHERE size_group_id = ?').get(nextSgId) as
          | { size_group_id: string; name: string; active: number }
          | undefined;
        if (!sgRow || !sgRow.active) throw new Error(`SIZE_GROUP_INVALID: Size Group "${nextSgId}" not found or inactive`);
        nextSgName = sgRow.name;
        const groupSizes = (
          db.prepare('SELECT name FROM sizes WHERE size_group_id = ? AND active = 1 ORDER BY display_order ASC').all(nextSgId) as Array<{ name: string }>
        ).map((r) => r.name);

        const sgChanged = nextSgId !== String(existing.size_group_id ?? '') || String(existing.size_mode || 'SIZE_GROUP') === 'CUSTOM';
        const nextSizes = Array.isArray(req.body?.sizes) && req.body.sizes.length
          ? (req.body.sizes as unknown[]).map((s) => String(s).trim()).filter(Boolean)
          : sgChanged
          ? groupSizes
          : (JSON.parse(String(existing.sizes_json || '[]')) as string[]).filter((s) => groupSizes.includes(s));

        finalSizes = nextSizes.length > 0 ? nextSizes : groupSizes;
        for (const s of finalSizes) {
          if (!groupSizes.includes(s)) throw new Error(`Size "${s}" does not belong to Size Group "${sgRow.name}"`);
        }
      }

      const nextStatus = req.body?.status !== undefined
        ? String(req.body.status).toUpperCase()
        : req.body?.active !== undefined
        ? (req.body.active ? 'ACTIVE' : 'INACTIVE')
        : String(existing.status ?? (existing.active ? 'ACTIVE' : 'INACTIVE'));
      if (!['DRAFT', 'ACTIVE', 'INACTIVE'].includes(nextStatus)) throw new Error('Invalid product status');
      const nextActive = nextStatus === 'ACTIVE' ? 1 : 0;

      const existingWf = normalizeWorkflow(
        existing.workflow_json ? JSON.parse(String(existing.workflow_json)) : {},
        Number(existing.printing_applicable ?? 1) === 1
      );
      const nextWf = req.body?.workflow !== undefined
        ? normalizeWorkflow(req.body.workflow, existingWf.PRINTING)
        : req.body?.printing_applicable !== undefined
        ? { ...existingWf, PRINTING: Boolean(req.body.printing_applicable) }
        : existingWf;
      const printingApplicable = nextWf.PRINTING ? 1 : 0;
      const wfInherited = req.body?.workflow_inherited !== undefined
        ? (req.body.workflow_inherited ? 1 : 0)
        : Number(existing.workflow_inherited ?? 1);

      const altHoldEnabled = req.body?.alteration_hold_enabled !== undefined
        ? (req.body.alteration_hold_enabled ? 1 : 0)
        : Number(existing.alteration_hold_enabled ?? 1);
      const altHoldCap = req.body?.alteration_hold_qty_cap !== undefined
        ? (req.body.alteration_hold_qty_cap === null || req.body.alteration_hold_qty_cap === '' ? null : Math.max(0, Math.floor(Number(req.body.alteration_hold_qty_cap))))
        : (existing.alteration_hold_qty_cap as number | null);

      const productGroupId = req.body?.product_group_id !== undefined ? (req.body.product_group_id ? String(req.body.product_group_id) : null) : (existing.product_group_id ? String(existing.product_group_id) : null);
      const productTypeId = req.body?.product_type_id !== undefined ? (req.body.product_type_id || null) : existing.product_type_id;
      const brandId = req.body?.brand_id !== undefined ? (req.body.brand_id || null) : existing.brand_id;

      let categoryLabel = req.body?.category !== undefined ? String(req.body.category) : String(existing.category);
      if (productGroupId) {
        const pg = db.prepare('SELECT name FROM product_groups WHERE product_group_id = ?').get(productGroupId) as { name: string } | undefined;
        if (pg) categoryLabel = pg.name;
      }

      const now = new Date().toISOString();
      let prunedCount = 0;

      companyDbManager.runInTransaction(db, () => {
        // Prune stale size-specific rates that do not belong to the updated sizes
        const sizeRates = db
          .prepare('SELECT rate_id, size_code FROM product_worker_rates WHERE product_id = ? AND active = 1 AND size_code IS NOT NULL')
          .all(productId) as Array<{ rate_id: string; size_code: string }>;
        for (const sr of sizeRates) {
          if (!finalSizes.includes(sr.size_code)) {
            db.prepare('UPDATE product_worker_rates SET active = 0, updated_at = ? WHERE rate_id = ?').run(now, sr.rate_id);
            prunedCount++;
          }
        }

        // Update product metadata first so resolveEffectiveProductStageRate sees updated product_group_id
        db.prepare(
          `UPDATE products
           SET sku = ?, product_code = ?, name = ?, category = ?, unit = ?,
               product_group_id = ?, product_type_id = ?, brand_id = ?, size_group_id = ?, size_group_name = ?,
               size_mode = ?, custom_sizes_json = ?, sizes_json = ?, selling_price = ?, status = ?,
               printing_applicable = ?, workflow_json = ?, workflow_inherited = ?,
               alteration_hold_enabled = ?, alteration_hold_qty_cap = ?, notes = ?, active = ?, updated_at = ?
           WHERE product_id = ?`
        ).run(
          sku,
          productCode,
          name,
          categoryLabel,
          req.body?.unit !== undefined ? String(req.body.unit) : String(existing.unit),
          productGroupId,
          productTypeId ? String(productTypeId) : null,
          brandId ? String(brandId) : null,
          nextSgId,
          nextSgName,
          nextSizeMode,
          JSON.stringify(nextCustomSizes),
          JSON.stringify(finalSizes),
          req.body?.selling_price !== undefined ? roundMoney(Number(req.body.selling_price)) : Number(existing.selling_price),
          nextStatus,
          printingApplicable,
          JSON.stringify(nextWf),
          wfInherited,
          altHoldEnabled,
          altHoldCap,
          req.body?.notes !== undefined ? String(req.body.notes) : String(existing.notes ?? ''),
          nextActive,
          now,
          productId
        );

        // Optional bulk rate matrix sync from Edit screen
        if (Array.isArray(req.body?.rates)) {
          const incoming = req.body.rates as Array<Record<string, unknown>>;
          db.prepare('UPDATE product_worker_rates SET active = 0, updated_at = ? WHERE product_id = ? AND active = 1').run(now, productId);
          const maxVerRow = db.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM product_worker_rates WHERE product_id = ?').get(productId) as { v: number };
          const nextVer = Number(maxVerRow.v) + 1;
          const insRate = db.prepare(
            `INSERT INTO product_worker_rates (
               rate_id, product_id, stage, worker_category, worker_id, size_code,
               rate_basis, rate, pricing_mode, delta_amount, delta_basis, override_reason,
               alteration_rate, effective_from, version, currency, active, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'INR', 1, ?, ?)`
          );
          for (const rawR of incoming) {
            const pm = String(rawR.pricing_mode || 'FIXED_OVERRIDE');
            if (pm === 'FIXED_OVERRIDE' && !(Number(rawR.rate) > 0)) continue;
            if (rawR.size_code && !finalSizes.includes(String(rawR.size_code))) continue;
            const v = validateRateEntry(db, productGroupId, rawR, finalSizes);
            insRate.run(
              generateId('rate'),
              productId,
              v.stage,
              v.category,
              v.workerId,
              v.sizeCode,
              v.rateBasis,
              v.rate,
              v.pricingMode,
              v.deltaAmount,
              v.deltaBasis,
              v.overrideReason,
              v.alterationRate,
              String(rawR.effective_from || now.slice(0, 10)),
              nextVer,
              now,
              now
            );
          }
        }

        if (nextStatus === 'ACTIVE') {
          const reqStages = (['CUTTING', 'PRINTING', 'STITCHING', 'PACKING'] as ProductionStage[]).filter((s) => nextWf[s]);
          for (const st of reqStages) {
            workerPay.resolveEffectiveProductStageRate(db, {
              productId,
              stage: st,
              workerCategory: STAGE_CATEGORY_MAP[st],
            });
          }
        }

        writeAudit(req, 'PRODUCT_UPDATED', 'PRODUCT', productId, {
          before: { name: existing.name, sku: existing.sku, size_mode: existing.size_mode, size_group_id: existing.size_group_id, status: existing.status },
          after: { name, sku, size_mode: nextSizeMode, size_group_id: nextSgId, status: nextStatus, pruned_size_rates: prunedCount },
          note: 'Historical lot rate snapshots and posted wages remain unchanged',
        });
      });

      res.json({ updated: true, pruned_size_rates: prunedCount });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  // 1-Click Clone Product as Variant (copies group, sizes, workflow, hold rules & all active rate rules!)
  router.post('/products/:productId/clone', requireSession, requireCompany, requirePerm('manageProducts'), (req, res) => {
    try {
      const db = req.companyDb!;
      const src = db.prepare('SELECT * FROM products WHERE product_id = ?').get(req.params.productId) as Record<string, unknown> | undefined;
      if (!src) {
        res.status(404).json({ error: 'Source product not found' });
        return;
      }

      const newName = String(req.body?.name ?? `${src.name} Variant`).trim();
      const newSku = normalizeCode(String(req.body?.sku ?? `${src.sku}-V${Date.now().toString().slice(-3)}`));
      const newCode = normalizeCode(String(req.body?.product_code ?? newSku));
      if (!newName || !newSku || !newCode) throw new Error('New SKU, product code, and name are required');

      const dup = db.prepare('SELECT product_id FROM products WHERE sku = ? OR product_code = ?').get(newSku, newCode);
      if (dup) throw new Error(`SKU "${newSku}" or Product Code "${newCode}" already exists`);

      const newStatus = req.body?.status ? String(req.body.status).toUpperCase() : String(src.status || 'ACTIVE');
      const newId = generateId('prd');
      const now = new Date().toISOString();
      const srcRates = db.prepare('SELECT * FROM product_worker_rates WHERE product_id = ? AND active = 1').all(req.params.productId) as Array<Record<string, unknown>>;

      companyDbManager.runInTransaction(db, () => {
        db.prepare(
          `INSERT INTO products (
             product_id, sku, product_code, name, category, unit,
             product_group_id, product_type_id, brand_id, size_group_id, size_group_name,
             size_mode, custom_sizes_json, sizes_json, selling_price, status,
             printing_applicable, workflow_json, workflow_inherited,
             alteration_hold_enabled, alteration_hold_qty_cap, notes, active, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          newId,
          newSku,
          newCode,
          newName,
          String(src.category || 'Apparel'),
          String(src.unit || 'pcs'),
          src.product_group_id ? String(src.product_group_id) : null,
          src.product_type_id ? String(src.product_type_id) : null,
          src.brand_id ? String(src.brand_id) : null,
          src.size_group_id ? String(src.size_group_id) : null,
          String(src.size_group_name || 'Custom'),
          String(src.size_mode || 'SIZE_GROUP'),
          String(src.custom_sizes_json || '[]'),
          String(src.sizes_json || '[]'),
          req.body?.selling_price !== undefined ? roundMoney(Number(req.body.selling_price)) : Number(src.selling_price ?? 0),
          newStatus,
          Number(src.printing_applicable ?? 1),
          String(src.workflow_json || '{"CUTTING":true,"PRINTING":true,"STITCHING":true,"PACKING":true}'),
          Number(src.workflow_inherited ?? 1),
          Number(src.alteration_hold_enabled ?? 1),
          src.alteration_hold_qty_cap !== null && src.alteration_hold_qty_cap !== undefined ? Number(src.alteration_hold_qty_cap) : null,
          req.body?.notes !== undefined ? String(req.body.notes) : `Cloned from ${String(src.name)} (${String(src.sku)})`,
          newStatus === 'ACTIVE' ? 1 : 0,
          now,
          now
        );

        const insR = db.prepare(
          `INSERT INTO product_worker_rates (
             rate_id, product_id, stage, worker_category, worker_id, size_code,
             rate_basis, rate, pricing_mode, delta_amount, delta_basis, override_reason,
             alteration_rate, effective_from, version, currency, active, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'INR', 1, ?, ?)`
        );
        for (const r of srcRates) {
          insR.run(
            generateId('rate'),
            newId,
            String(r.stage),
            String(r.worker_category),
            r.worker_id ? String(r.worker_id) : null,
            r.size_code ? String(r.size_code) : null,
            String(r.rate_basis),
            Number(r.rate ?? 0),
            String(r.pricing_mode || 'FIXED_OVERRIDE'),
            Number(r.delta_amount ?? 0),
            r.delta_basis ? String(r.delta_basis) : null,
            String(r.override_reason || ''),
            Number(r.alteration_rate ?? 0),
            now.slice(0, 10),
            now,
            now
          );
        }

        writeAudit(req, 'PRODUCT_CLONED', 'PRODUCT', newId, {
          source_product_id: req.params.productId,
          source_sku: src.sku,
          new_sku: newSku,
          copied_rates: srcRates.length,
        });
      });

      const created = db
        .prepare(
          `SELECT p.*, pg.name AS product_group_name, pt.name AS product_type_name, br.name AS brand_name,
                  COALESCE(sg.name, p.size_group_name) AS resolved_size_group_name, 0 AS lot_count, 0 AS earning_count
           FROM products p
           LEFT JOIN product_groups pg ON pg.product_group_id = p.product_group_id
           LEFT JOIN product_types pt ON pt.product_type_id = p.product_type_id
           LEFT JOIN brands br ON br.brand_id = p.brand_id
           LEFT JOIN size_groups sg ON sg.size_group_id = p.size_group_id
           WHERE p.product_id = ?`
        )
        .get(newId) as Record<string, unknown>;

      res.status(201).json({ product_id: newId, product: buildProductResponse(db, created) });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  router.post('/products/:productId/toggle-active', requireSession, requireCompany, requirePerm('manageProducts'), (req, res) => {
    try {
      const db = req.companyDb!;
      const existing = db.prepare('SELECT product_id, name, active, status FROM products WHERE product_id = ?').get(req.params.productId) as
        | { product_id: string; name: string; active: number; status: string }
        | undefined;
      if (!existing) throw new Error('Product not found');
      const nextActive = existing.active ? 0 : 1;
      const nextStatus = nextActive ? 'ACTIVE' : 'INACTIVE';
      db.prepare('UPDATE products SET active = ?, status = ?, updated_at = ? WHERE product_id = ?')
        .run(nextActive, nextStatus, new Date().toISOString(), req.params.productId);
      writeAudit(req, 'PRODUCT_TOGGLED', 'PRODUCT', req.params.productId, { name: existing.name, active: nextActive, status: nextStatus });
      res.json({ active: nextActive, status: nextStatus });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  router.delete('/products/:productId', requireSession, requireCompany, requirePerm('manageProducts'), (req, res) => {
    try {
      const db = req.companyDb!;
      const id = req.params.productId;
      const existing = db.prepare('SELECT product_id, name FROM products WHERE product_id = ?').get(id) as
        | { product_id: string; name: string }
        | undefined;
      if (!existing) {
        res.status(404).json({ error: 'Product not found' });
        return;
      }
      const lotCount = Number((db.prepare('SELECT COUNT(*) AS c FROM lots WHERE product_id = ?').get(id) as { c: number }).c);
      const earningCount = Number(
        (db.prepare("SELECT COUNT(*) AS c FROM worker_earnings_ledger WHERE product_id = ? AND status != 'REVERSED'").get(id) as { c: number }).c
      );
      if (lotCount > 0 || earningCount > 0) {
        res.status(409).json({
          error: `Cannot delete Product "${existing.name}" because ${lotCount} lot(s) and ${earningCount} earning record(s) reference it. Set to Inactive instead.`,
          counts: { lots: lotCount, earnings: earningCount },
        });
        return;
      }
      companyDbManager.runInTransaction(db, () => {
        db.prepare('DELETE FROM product_worker_rates WHERE product_id = ?').run(id);
        db.prepare('DELETE FROM products WHERE product_id = ?').run(id);
        writeAudit(req, 'PRODUCT_DELETED', 'PRODUCT', id, { name: existing.name });
      });
      res.json({ deleted: true });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  router.post('/products/:productId/rates', requireSession, requireCompany, requirePerm('manageProducts'), (req, res) => {
    try {
      const db = req.companyDb!;
      const productId = req.params.productId;
      const product = db.prepare('SELECT sizes_json, product_group_id FROM products WHERE product_id = ?').get(productId) as
        | { sizes_json: string; product_group_id: string | null }
        | undefined;
      if (!product) throw new Error('Product not found');
      const allowedSizes = JSON.parse(product.sizes_json || '[]') as string[];

      const v = validateRateEntry(db, product.product_group_id, req.body ?? {}, allowedSizes);
      const now = new Date().toISOString();
      const effectiveFrom = String(req.body?.effective_from || now.slice(0, 10));

      companyDbManager.runInTransaction(db, () => {
        const prevMax = db
          .prepare(
            `SELECT COALESCE(MAX(version), 0) AS v FROM product_worker_rates
             WHERE product_id = ? AND stage = ? AND worker_category = ?
               AND COALESCE(worker_id, '') = COALESCE(?, '')
               AND COALESCE(size_code, '') = COALESCE(?, '')`
          )
          .get(productId, v.stage, v.category, v.workerId, v.sizeCode) as { v: number };

        db.prepare(
          `UPDATE product_worker_rates SET active = 0, updated_at = ?
           WHERE product_id = ? AND stage = ? AND worker_category = ?
             AND COALESCE(worker_id, '') = COALESCE(?, '')
             AND COALESCE(size_code, '') = COALESCE(?, '')`
        ).run(now, productId, v.stage, v.category, v.workerId, v.sizeCode);

        const rateId = generateId('rate');
        db.prepare(
          `INSERT INTO product_worker_rates (
             rate_id, product_id, stage, worker_category, worker_id, size_code,
             rate_basis, rate, pricing_mode, delta_amount, delta_basis, override_reason, alteration_rate,
             effective_from, version, currency, active, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'INR', 1, ?, ?)`
        ).run(
          rateId,
          productId,
          v.stage,
          v.category,
          v.workerId,
          v.sizeCode,
          v.rateBasis,
          v.rate,
          v.pricingMode,
          v.deltaAmount,
          v.deltaBasis,
          v.overrideReason,
          v.alterationRate,
          effectiveFrom,
          Number(prevMax.v) + 1,
          now,
          now
        );

        writeAudit(req, 'PRODUCT_RATE_UPDATED', 'PRODUCT_RATE', rateId, {
          product_id: productId,
          stage: v.stage,
          pricing_mode: v.pricingMode,
          basis: v.rateBasis,
          rate: v.rate,
          delta_amount: v.deltaAmount,
          version: Number(prevMax.v) + 1,
          note: 'Historical lot rate snapshots remain unchanged',
        });
      });

      res.status(201).json({ updated: true });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  router.patch('/products/:productId/rates/:rateId', requireSession, requireCompany, requirePerm('manageProducts'), (req, res) => {
    try {
      const db = req.companyDb!;
      const { productId, rateId } = req.params;
      const existing = db
        .prepare('SELECT * FROM product_worker_rates WHERE rate_id = ? AND product_id = ?')
        .get(rateId, productId) as Record<string, unknown> | undefined;
      if (!existing) throw new Error('Product rate rule not found');
      const prod = db.prepare('SELECT sizes_json, product_group_id FROM products WHERE product_id = ?').get(productId) as
        | { sizes_json: string; product_group_id: string | null }
        | undefined;

      const now = new Date().toISOString();
      const nextMode = (req.body?.pricing_mode !== undefined ? String(req.body.pricing_mode) : String(existing.pricing_mode ?? 'FIXED_OVERRIDE')) as RatePricingMode;
      const nextBasis = (req.body?.rate_basis !== undefined ? String(req.body.rate_basis) : String(existing.rate_basis)) as RateBasis;
      const nextRate = req.body?.rate !== undefined ? roundMoney(Number(req.body.rate)) : Number(existing.rate);
      const nextDeltaAmt = req.body?.delta_amount !== undefined ? roundMoney(Number(req.body.delta_amount)) : Number(existing.delta_amount ?? 0);
      const nextDeltaBasis = (req.body?.delta_basis !== undefined ? (req.body.delta_basis ? String(req.body.delta_basis) : null) : (existing.delta_basis as RateBasis | null));
      const nextReason = req.body?.override_reason !== undefined ? String(req.body.override_reason).trim() : String(existing.override_reason ?? '');
      const nextAlt = req.body?.alteration_rate !== undefined ? roundMoney(Number(req.body.alteration_rate)) : Number(existing.alteration_rate ?? 0);
      const nextActive = req.body?.active !== undefined ? (req.body.active ? 1 : 0) : Number(existing.active);

      if (nextMode === 'FIXED_OVERRIDE' && !(nextRate > 0)) throw new Error('Fixed override rate must be greater than zero');
      validateRateEntry(
        db,
        prod?.product_group_id ?? null,
        {
          stage: existing.stage,
          worker_category: existing.worker_category,
          pricing_mode: nextMode,
          rate_basis: nextBasis,
          rate: nextRate,
          delta_amount: nextDeltaAmt,
          delta_basis: nextDeltaBasis,
          override_reason: nextReason,
          alteration_rate: nextAlt,
          worker_id: existing.worker_id,
          size_code: existing.size_code,
        },
        JSON.parse(prod?.sizes_json || '[]') as string[]
      );

      companyDbManager.runInTransaction(db, () => {
        const changed =
          nextRate !== Number(existing.rate) ||
          nextBasis !== String(existing.rate_basis) ||
          nextMode !== String(existing.pricing_mode ?? 'FIXED_OVERRIDE') ||
          nextDeltaAmt !== Number(existing.delta_amount ?? 0) ||
          nextAlt !== Number(existing.alteration_rate ?? 0);

        if (nextActive === 1 && changed) {
          db.prepare('UPDATE product_worker_rates SET active = 0, updated_at = ? WHERE rate_id = ?').run(now, rateId);
          const newId = generateId('rate');
          db.prepare(
            `INSERT INTO product_worker_rates (
               rate_id, product_id, stage, worker_category, worker_id, size_code,
               rate_basis, rate, pricing_mode, delta_amount, delta_basis, override_reason,
               alteration_rate, effective_from, version, currency, active, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'INR', 1, ?, ?)`
          ).run(
            newId,
            productId,
            String(existing.stage),
            String(existing.worker_category),
            existing.worker_id ? String(existing.worker_id) : null,
            existing.size_code ? String(existing.size_code) : null,
            nextBasis,
            nextRate,
            nextMode,
            nextDeltaAmt,
            nextDeltaBasis,
            nextReason,
            nextAlt,
            String(req.body?.effective_from || now.slice(0, 10)),
            Number(existing.version ?? 1) + 1,
            now,
            now
          );
          writeAudit(req, 'PRODUCT_RATE_VERSIONED', 'PRODUCT_RATE', newId, {
            previous_rate_id: rateId,
            before: { rate: existing.rate, basis: existing.rate_basis, pricing_mode: existing.pricing_mode },
            after: { rate: nextRate, basis: nextBasis, pricing_mode: nextMode, delta_amount: nextDeltaAmt },
            note: 'Historical lot snapshots untouched',
          });
        } else {
          db.prepare('UPDATE product_worker_rates SET active = ?, updated_at = ? WHERE rate_id = ?').run(nextActive, now, rateId);
          writeAudit(req, 'PRODUCT_RATE_TOGGLED', 'PRODUCT_RATE', rateId, { active: nextActive });
        }
      });

      res.json({ updated: true });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  // -------------------------------------------------------------------------
  // 7. WORKERS & CUTTER LOT-RANGE MASTER
  // -------------------------------------------------------------------------
  router.get('/workers', requireSession, requireCompany, (req, res) => {
    const db = req.companyDb!;
    const rows = db
      .prepare(
        `SELECT w.*,
                (SELECT COUNT(*) FROM lots l WHERE l.cutter_id = w.worker_id) AS cutter_lot_count,
                (SELECT COUNT(*) FROM lot_stage_assignments a WHERE a.worker_id = w.worker_id) AS assignment_count,
                COALESCE((SELECT SUM(net_amount) FROM worker_earnings_ledger e WHERE e.worker_id = w.worker_id AND e.status != 'REVERSED'), 0) AS total_earned,
                COALESCE((SELECT SUM(held_amount) FROM worker_earnings_ledger e WHERE e.worker_id = w.worker_id AND e.status != 'REVERSED'), 0) AS total_held,
                COALESCE((SELECT SUM(payable_amount) FROM worker_earnings_ledger e WHERE e.worker_id = w.worker_id AND e.status != 'REVERSED'), 0) AS total_payable,
                COALESCE((SELECT SUM(paid_amount) FROM worker_earnings_ledger e WHERE e.worker_id = w.worker_id AND e.status != 'REVERSED'), 0) AS total_paid,
                COALESCE((SELECT SUM(outstanding_qty) FROM packer_piece_balance b WHERE b.packer_id = w.worker_id AND b.status != 'RECONCILED'), 0) AS piece_balance,
                COALESCE((SELECT SUM(remaining_amount) FROM worker_advances a WHERE a.worker_id = w.worker_id AND a.status != 'RECOVERED'), 0) AS advance_balance
         FROM workers w
         ORDER BY w.name ASC`
      )
      .all() as Array<Record<string, unknown>>;

    res.json({
      workers: rows.map((w) => ({
        ...w,
        eligible_stages: JSON.parse(String(w.eligible_stages_json || '[]')),
      })),
    });
  });

  router.get('/workers/:workerId/usage', requireSession, requireCompany, (req, res) => {
    const db = req.companyDb!;
    const lotCount = Number((db.prepare('SELECT COUNT(*) AS c FROM lots WHERE cutter_id = ?').get(req.params.workerId) as { c: number }).c);
    const earningCount = Number(
      (db.prepare("SELECT COUNT(*) AS c FROM worker_earnings_ledger WHERE worker_id = ? AND status != 'REVERSED'").get(req.params.workerId) as { c: number }).c
    );
    res.json({ lot_count: lotCount, earning_count: earningCount });
  });

  router.post('/workers', requireSession, requireCompany, requirePerm('manageWorkers'), (req, res) => {
    try {
      const db = req.companyDb!;
      const name = String(req.body?.name ?? '').trim();
      const code = normalizeCode(String(req.body?.code ?? ''));
      const category = String(req.body?.primary_category) as WorkerCategory;
      if (!name || !code || !['CUTTER', 'PRINTING_WORKER', 'STITCHER', 'PACKER'].includes(category)) {
        throw new Error('Valid name, unique code, and worker category are required');
      }
      if (db.prepare('SELECT worker_id FROM workers WHERE code = ?').get(code)) {
        throw new Error(`Worker code "${code}" already exists`);
      }

      const defaultStageMap: Record<WorkerCategory, ProductionStage> = {
        CUTTER: 'CUTTING',
        PRINTING_WORKER: 'PRINTING',
        STITCHER: 'STITCHING',
        PACKER: 'PACKING',
      };
      const eligibleStages = Array.isArray(req.body?.eligible_stages) && req.body.eligible_stages.length
        ? req.body.eligible_stages
        : [defaultStageMap[category]];

      const rangeStart = category === 'CUTTER' && req.body?.cutter_lot_range_start !== undefined && req.body?.cutter_lot_range_start !== '' && req.body?.cutter_lot_range_start !== null
        ? Math.floor(Number(req.body.cutter_lot_range_start))
        : null;
      const rangeEnd = category === 'CUTTER' && req.body?.cutter_lot_range_end !== undefined && req.body?.cutter_lot_range_end !== '' && req.body?.cutter_lot_range_end !== null
        ? Math.floor(Number(req.body.cutter_lot_range_end))
        : null;
      if (rangeStart !== null && rangeEnd !== null && rangeStart > rangeEnd) {
        throw new Error('Cutter lot range start cannot exceed range end');
      }

      const workerId = generateId('wrk');
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO workers (
           worker_id, code, name, primary_category, eligible_stages_json, phone,
           cutter_lot_range_start, cutter_lot_range_end, active, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
      ).run(workerId, code, name, category, JSON.stringify(eligibleStages), String(req.body?.phone ?? ''), rangeStart, rangeEnd, now, now);

      writeAudit(req, 'WORKER_CREATED', 'WORKER', workerId, { code, name, category, eligible_stages: eligibleStages, rangeStart, rangeEnd });
      res.status(201).json({ worker_id: workerId });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  router.patch('/workers/:workerId', requireSession, requireCompany, requirePerm('manageWorkers'), (req, res) => {
    try {
      const db = req.companyDb!;
      const workerId = req.params.workerId;
      const existing = db.prepare('SELECT * FROM workers WHERE worker_id = ?').get(workerId) as Record<string, unknown> | undefined;
      if (!existing) throw new Error('Worker not found');

      const name = req.body?.name !== undefined ? String(req.body.name).trim() : String(existing.name);
      const code = req.body?.code !== undefined ? normalizeCode(String(req.body.code)) : String(existing.code);
      const category = (req.body?.primary_category !== undefined ? String(req.body.primary_category) : String(existing.primary_category)) as WorkerCategory;
      if (!name || !code || !['CUTTER', 'PRINTING_WORKER', 'STITCHER', 'PACKER'].includes(category)) {
        throw new Error('Valid worker name, code, and category are required');
      }
      if (db.prepare('SELECT worker_id FROM workers WHERE code = ? AND worker_id != ?').get(code, workerId)) {
        throw new Error(`Worker code "${code}" already exists`);
      }

      const eligibleStages = Array.isArray(req.body?.eligible_stages) && req.body.eligible_stages.length
        ? req.body.eligible_stages
        : JSON.parse(String(existing.eligible_stages_json || '[]'));
      const phone = req.body?.phone !== undefined ? String(req.body.phone) : String(existing.phone ?? '');
      const active = req.body?.active !== undefined ? (req.body.active ? 1 : 0) : Number(existing.active);

      const rangeStart = category === 'CUTTER'
        ? (req.body?.cutter_lot_range_start === null || req.body?.cutter_lot_range_start === ''
            ? null
            : req.body?.cutter_lot_range_start !== undefined
            ? Math.floor(Number(req.body.cutter_lot_range_start))
            : (existing.cutter_lot_range_start as number | null))
        : null;
      const rangeEnd = category === 'CUTTER'
        ? (req.body?.cutter_lot_range_end === null || req.body?.cutter_lot_range_end === ''
            ? null
            : req.body?.cutter_lot_range_end !== undefined
            ? Math.floor(Number(req.body.cutter_lot_range_end))
            : (existing.cutter_lot_range_end as number | null))
        : null;
      if (rangeStart !== null && rangeEnd !== null && rangeStart > rangeEnd) {
        throw new Error('Cutter lot range start cannot exceed range end');
      }

      const now = new Date().toISOString();
      db.prepare(
        `UPDATE workers
         SET code = ?, name = ?, primary_category = ?, eligible_stages_json = ?, phone = ?,
             cutter_lot_range_start = ?, cutter_lot_range_end = ?, active = ?, updated_at = ?
         WHERE worker_id = ?`
      ).run(code, name, category, JSON.stringify(eligibleStages), phone, rangeStart, rangeEnd, active, now, workerId);

      writeAudit(req, 'WORKER_UPDATED', 'WORKER', workerId, {
        before: { name: existing.name, code: existing.code, active: existing.active, range: [existing.cutter_lot_range_start, existing.cutter_lot_range_end] },
        after: { name, code, active, range: [rangeStart, rangeEnd] },
      });
      res.json({ updated: true });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  router.post('/workers/:workerId/toggle-active', requireSession, requireCompany, requirePerm('manageWorkers'), (req, res) => {
    try {
      const db = req.companyDb!;
      const existing = db.prepare('SELECT worker_id, name, active FROM workers WHERE worker_id = ?').get(req.params.workerId) as
        | { worker_id: string; name: string; active: number }
        | undefined;
      if (!existing) throw new Error('Worker not found');
      const next = existing.active ? 0 : 1;
      db.prepare('UPDATE workers SET active = ?, updated_at = ? WHERE worker_id = ?').run(next, new Date().toISOString(), req.params.workerId);
      writeAudit(req, 'WORKER_TOGGLED', 'WORKER', req.params.workerId, { name: existing.name, active: next });
      res.json({ active: next });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  router.delete('/workers/:workerId', requireSession, requireCompany, requirePerm('manageWorkers'), (req, res) => {
    try {
      const db = req.companyDb!;
      const id = req.params.workerId;
      const existing = db.prepare('SELECT worker_id, name FROM workers WHERE worker_id = ?').get(id) as
        | { worker_id: string; name: string }
        | undefined;
      if (!existing) {
        res.status(404).json({ error: 'Worker not found' });
        return;
      }
      const lotCount = Number((db.prepare('SELECT COUNT(*) AS c FROM lots WHERE cutter_id = ?').get(id) as { c: number }).c);
      const asgCount = Number((db.prepare('SELECT COUNT(*) AS c FROM lot_stage_assignments WHERE worker_id = ?').get(id) as { c: number }).c);
      const ernCount = Number((db.prepare('SELECT COUNT(*) AS c FROM worker_earnings_ledger WHERE worker_id = ?').get(id) as { c: number }).c);
      if (lotCount > 0 || asgCount > 0 || ernCount > 0) {
        res.status(409).json({
          error: `Cannot delete Worker "${existing.name}" because ${lotCount} lot(s), ${asgCount} assignment(s), and ${ernCount} earning(s) reference them. Deactivate instead.`,
          counts: { lots: lotCount, assignments: asgCount, earnings: ernCount },
        });
        return;
      }
      db.prepare('DELETE FROM workers WHERE worker_id = ?').run(id);
      writeAudit(req, 'WORKER_DELETED', 'WORKER', id, { name: existing.name });
      res.json({ deleted: true });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  router.get('/workers/:workerId/ledger', requireSession, requireCompany, (req, res) => {
    const db = req.companyDb!;
    const workerId = req.params.workerId;
    const worker = db.prepare('SELECT * FROM workers WHERE worker_id = ?').get(workerId) as Record<string, unknown> | undefined;
    if (!worker) {
      res.status(404).json({ error: 'Worker not found' });
      return;
    }
    const earnings = db
      .prepare(
        `SELECT e.*, p.name AS product_name, l.lot_number, l.status AS lot_status
         FROM worker_earnings_ledger e
         JOIN products p ON p.product_id = e.product_id
         JOIN lots l ON l.lot_id = e.lot_id
         WHERE e.worker_id = ?
         ORDER BY e.created_at DESC`
      )
      .all(workerId);
    const holds = db
      .prepare(
        `SELECT h.*, p.name AS product_name, l.lot_number
         FROM worker_hold_ledger h
         JOIN products p ON p.product_id = h.product_id
         JOIN lots l ON l.lot_id = h.lot_id
         WHERE h.worker_id = ?
         ORDER BY h.created_at DESC`
      )
      .all(workerId);
    const advances = db
      .prepare('SELECT * FROM worker_advances WHERE worker_id = ? ORDER BY created_at DESC')
      .all(workerId);
    const payments = db
      .prepare('SELECT * FROM worker_payments WHERE worker_id = ? ORDER BY created_at DESC')
      .all(workerId);
    res.json({
      worker: {
        ...worker,
        eligible_stages: JSON.parse(String(worker.eligible_stages_json || '[]')),
      },
      earnings,
      holds,
      advances,
      payments,
    });
  });

  // -------------------------------------------------------------------------
  // 8. LOTS, STAGE ASSIGNMENTS, PACKING 3-WAY SPLIT & COMPLETION GATES
  // -------------------------------------------------------------------------
  router.get('/lots', requireSession, requireCompany, (req, res) => {
    const db = req.companyDb!;
    const lots = db
      .prepare(
        `SELECT l.*, p.name AS product_name, p.sku AS product_sku, p.printing_applicable, p.workflow_json,
                COALESCE(sg.name, p.size_group_name) AS size_group_name,
                c.name AS cutter_name, c.code AS cutter_code,
                c.cutter_lot_range_start, c.cutter_lot_range_end,
                COALESCE((SELECT SUM(outstanding_qty) FROM packer_piece_balance b WHERE b.lot_id = l.lot_id AND b.status != 'RECONCILED'), 0) AS packer_outstanding,
                COALESCE((SELECT SUM(MAX(0, a.qty - COALESCE(a.returned_qty, 0))) FROM alterations a WHERE a.lot_id = l.lot_id AND a.status IN ('PENDING', 'IN_STITCHING', 'PARTIALLY_RETURNED')), 0) AS pending_alteration,
                COALESCE((SELECT SUM(qty) FROM defects d WHERE d.lot_id = l.lot_id), 0) AS defective_pieces,
                COALESCE((SELECT SUM(held_amount) FROM worker_earnings_ledger e WHERE e.lot_id = l.lot_id AND e.status != 'REVERSED'), 0) AS held_amount,
                COALESCE((SELECT SUM(net_amount) FROM worker_earnings_ledger e WHERE e.lot_id = l.lot_id AND e.status != 'REVERSED'), 0) AS total_labour_cost
         FROM lots l
         JOIN products p ON p.product_id = l.product_id
         LEFT JOIN size_groups sg ON sg.size_group_id = p.size_group_id
         LEFT JOIN workers c ON c.worker_id = l.cutter_id
         ORDER BY l.created_at DESC`
      )
      .all() as Array<Record<string, unknown>>;

    const assignments = db
      .prepare(
        `SELECT a.*, w.name AS worker_name, w.primary_category
         FROM lot_stage_assignments a
         JOIN workers w ON w.worker_id = a.worker_id
         ORDER BY a.created_at ASC`
      )
      .all() as Array<Record<string, unknown>>;

    res.json({
      lots: lots.map((l) => {
        const parsedSnapshot = JSON.parse(String(l.rate_snapshot_json || '[]')) as
          | Array<unknown>
          | { rates?: Array<unknown>; printing_applicable?: number; alteration_hold_enabled?: number; workflow_json?: ProductWorkflow };
        const rateList = Array.isArray(parsedSnapshot) ? parsedSnapshot : (parsedSnapshot.rates ?? []);
        const wf = !Array.isArray(parsedSnapshot) && parsedSnapshot.workflow_json
          ? parsedSnapshot.workflow_json
          : normalizeWorkflow(l.workflow_json ? JSON.parse(String(l.workflow_json)) : {}, Number(l.printing_applicable ?? 1) === 1);
        return {
          ...l,
          sizes: JSON.parse(String(l.sizes_json || '{}')),
          workflow: wf,
          rate_snapshot: rateList,
          snapshot_meta: Array.isArray(parsedSnapshot) ? null : parsedSnapshot,
          assignments: assignments.filter((a) => a.lot_id === l.lot_id),
          completion_gate: workerPay.checkLotCompletionGates(db, String(l.lot_id)),
        };
      }),
    });
  });

  router.post('/lots', requireSession, requireCompany, requirePerm('manageLots'), (req, res) => {
    try {
      const db = req.companyDb!;
      const productId = String(req.body?.product_id ?? '').trim();
      const cutterId = String(req.body?.cutter_id ?? '').trim();
      if (!productId) throw new Error('Product selection is required');
      if (!cutterId) throw new Error('Selecting an active Cutter is required for Lot creation');

      const product = db
        .prepare(
          `SELECT product_id, name, status, active, size_group_id, size_group_name, size_mode, sizes_json,
                  printing_applicable, workflow_json, alteration_hold_enabled, alteration_hold_qty_cap
           FROM products WHERE product_id = ?`
        )
        .get(productId) as
        | {
            product_id: string;
            name: string;
            status: string;
            active: number;
            size_group_id: string | null;
            size_group_name: string;
            size_mode: string;
            sizes_json: string;
            printing_applicable: number;
            workflow_json: string;
            alteration_hold_enabled: number;
            alteration_hold_qty_cap: number | null;
          }
        | undefined;
      if (!product) throw new Error('Selected product not found in this company');
      if (!product.active || product.status !== 'ACTIVE') {
        throw new Error(`Product "${product.name}" is ${product.status}. Only ACTIVE products can start a Lot.`);
      }

      const cutter = db
        .prepare('SELECT worker_id, name, primary_category, eligible_stages_json, active FROM workers WHERE worker_id = ?')
        .get(cutterId) as
        | { worker_id: string; name: string; primary_category: string; eligible_stages_json: string; active: number }
        | undefined;
      if (!cutter || !cutter.active || cutter.primary_category !== 'CUTTER') {
        throw new Error('Selected Cutter must be an active CUTTER worker');
      }

      const allowedProductSizes = JSON.parse(product.sizes_json || '[]') as string[];
      const sizeMapInput = req.body?.sizes && typeof req.body.sizes === 'object' ? (req.body.sizes as Record<string, unknown>) : null;
      const cleanedSizes: Record<string, number> = {};
      let totalPieces = 0;
      if (sizeMapInput) {
        for (const [sz, rawQty] of Object.entries(sizeMapInput)) {
          const q = Math.floor(Number(rawQty) || 0);
          if (q < 0) throw new Error(`Invalid negative size quantity for ${sz}`);
          if (q > 0) {
            if (allowedProductSizes.length > 0 && !allowedProductSizes.includes(sz)) {
              throw new Error(`Size "${sz}" is not configured for product "${product.name}"`);
            }
            cleanedSizes[sz] = q;
            totalPieces += q;
          }
        }
      }
      if (totalPieces <= 0) {
        totalPieces = Math.floor(Number(req.body?.planned_qty) || 0);
        if (totalPieces > 0) cleanedSizes.ALL = totalPieces;
      }
      if (!(totalPieces > 0)) throw new Error('Total lot pieces must be greater than zero');
      const totalDozens = roundMoney(totalPieces / 12);

      // Freeze resolved effective rates (including Group Inheritance & +Delta!) into immutable lot snapshot
      const workflow = normalizeWorkflow(
        product.workflow_json ? JSON.parse(product.workflow_json) : {},
        product.printing_applicable !== 0
      );
      const enabledStages = (['CUTTING', 'PRINTING', 'STITCHING', 'PACKING'] as ProductionStage[]).filter((s) => workflow[s]);

      const snapshotRates: Array<{
        rate_id: string;
        stage: ProductionStage;
        worker_category: WorkerCategory;
        worker_id: string | null;
        size_code: string | null;
        rate_basis: RateBasis;
        rate: number;
        alteration_rate: number;
        pricing_mode: RatePricingMode;
        delta_amount: number;
        override_reason?: string;
        explain: string;
      }> = [];

      // 1) Base resolved effective rate per enabled stage
      for (const st of enabledStages) {
        const eff = workerPay.resolveEffectiveProductStageRate(db, {
          productId,
          stage: st,
          workerCategory: STAGE_CATEGORY_MAP[st],
        });
        snapshotRates.push({
          rate_id: eff.rate_id,
          stage: st,
          worker_category: STAGE_CATEGORY_MAP[st],
          worker_id: null,
          size_code: null,
          rate_basis: eff.rate_basis,
          rate: eff.rate,
          alteration_rate: eff.alteration_rate,
          pricing_mode: eff.pricing_mode,
          delta_amount: eff.delta_amount,
          override_reason: eff.override_reason,
          explain: eff.explain,
        });
      }

      // 2) Specific worker / size override rules resolved at lot creation time
      const overrideRows = db
        .prepare(
          `SELECT rate_id, stage, worker_category, worker_id, size_code
           FROM product_worker_rates
           WHERE product_id = ? AND active = 1 AND (worker_id IS NOT NULL OR size_code IS NOT NULL)`
        )
        .all(productId) as Array<{
        rate_id: string;
        stage: ProductionStage;
        worker_category: WorkerCategory;
        worker_id: string | null;
        size_code: string | null;
      }>;
      for (const ovr of overrideRows) {
        if (!workflow[ovr.stage]) continue;
        const eff = workerPay.resolveEffectiveProductStageRate(db, {
          productId,
          stage: ovr.stage,
          workerCategory: ovr.worker_category,
          workerId: ovr.worker_id ?? undefined,
          sizeCode: ovr.size_code ?? undefined,
        });
        snapshotRates.push({
          rate_id: ovr.rate_id,
          stage: ovr.stage,
          worker_category: ovr.worker_category,
          worker_id: ovr.worker_id,
          size_code: ovr.size_code,
          rate_basis: eff.rate_basis,
          rate: eff.rate,
          alteration_rate: eff.alteration_rate,
          pricing_mode: eff.pricing_mode,
          delta_amount: eff.delta_amount,
          override_reason: eff.override_reason,
          explain: eff.explain,
        });
      }

      const snapshotPayload = {
        rates: snapshotRates,
        printing_applicable: workflow.PRINTING ? 1 : 0,
        workflow_json: workflow,
        alteration_hold_enabled: product.alteration_hold_enabled,
        alteration_hold_qty_cap: product.alteration_hold_qty_cap,
        size_mode: product.size_mode || 'SIZE_GROUP',
        ordered_sizes: allowedProductSizes,
        size_group_id: product.size_group_id,
        size_group_name: product.size_group_name,
      };

      const settings = db
        .prepare('SELECT lot_prefix, next_lot_seq FROM company_settings WHERE id = 1')
        .get() as { lot_prefix: string; next_lot_seq: number };

      const lotId = generateId('lot');
      const lotNumber = req.body?.lot_number
        ? String(req.body.lot_number).trim().toUpperCase()
        : `${settings.lot_prefix}-${String(settings.next_lot_seq).padStart(3, '0')}`;
      const now = new Date().toISOString();

      companyDbManager.runInTransaction(db, () => {
        db.prepare(
          `INSERT INTO lots (
             lot_id, lot_number, product_id, cutter_id, status, planned_qty, total_pieces, total_dozens,
             sizes_json, rate_snapshot_json, material_reconciled, defects_resolved, notes, created_at, updated_at
           ) VALUES (?, ?, ?, ?, 'PLANNED', ?, ?, ?, ?, ?, 0, 1, ?, ?, ?)`
        ).run(
          lotId,
          lotNumber,
          productId,
          cutterId,
          totalPieces,
          totalPieces,
          totalDozens,
          JSON.stringify(cleanedSizes),
          JSON.stringify(snapshotPayload),
          String(req.body?.notes ?? ''),
          now,
          now
        );
        db.prepare('UPDATE company_settings SET next_lot_seq = next_lot_seq + 1 WHERE id = 1').run();
        writeAudit(req, 'LOT_CREATED', 'LOT', lotId, {
          lot_number: lotNumber,
          product_id: productId,
          cutter_id: cutterId,
          total_pieces: totalPieces,
          total_dozens: totalDozens,
          snapshotted_rates: snapshotRates.length,
        });
      });

      res.status(201).json({ lot_id: lotId, lot_number: lotNumber, total_pieces: totalPieces, total_dozens: totalDozens });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  // Live Wage & Hold Preview before submitting stage output
  router.post('/lots/:lotId/stage-work/preview', requireSession, requireCompany, (req, res) => {
    try {
      const db = req.companyDb!;
      const lotId = req.params.lotId;
      const stage = String(req.body?.stage) as ProductionStage;
      const workerId = String(req.body?.worker_id ?? '').trim();
      const sizeCode = String(req.body?.size_code || 'ALL').trim();
      const qty = Math.max(0, Math.floor(Number(req.body?.eligible_qty ?? req.body?.accepted_qty ?? 0)));
      const altQty = Math.max(0, Math.floor(Number(req.body?.alteration_qty ?? 0)));

      const lot = db.prepare('SELECT lot_id, product_id, status FROM lots WHERE lot_id = ?').get(lotId) as
        | { lot_id: string; product_id: string; status: string }
        | undefined;
      if (!lot) throw new Error('Lot not found');
      const worker = db.prepare('SELECT worker_id, primary_category FROM workers WHERE worker_id = ?').get(workerId) as
        | { worker_id: string; primary_category: WorkerCategory }
        | undefined;
      if (!worker) throw new Error('Worker not found');

      const resolvedRate = workerPay.resolveRate(db, {
        productId: lot.product_id,
        lotId,
        stage,
        workerCategory: worker.primary_category,
        workerId,
        sizeCode,
      });

      const grossAmount = calculateEarnings(qty, resolvedRate.rate, resolvedRate.rate_basis);
      const policy = workerPay.getEffectiveHoldPolicy(db, {
        workerCategory: worker.primary_category,
        stage,
        productId: lot.product_id,
        workerId,
      });
      const previewHold = workerPay.resolveWorkerHold({
        policy,
        netAmount: grossAmount,
        grossAmount,
        paidAmount: 0,
        qtyEligible: qty,
        qtyUnresolved: stage === 'STITCHING' ? altQty : 0,
        rateSnapshot: resolvedRate.rate,
        rateBasis: resolvedRate.rate_basis,
        lotCompleted: lot.status === 'COMPLETED' || lot.status === 'CLOSED',
        stage,
      });

      res.json({
        rate: resolvedRate,
        gross_amount: grossAmount,
        estimated_held: previewHold.held_amount,
        estimated_payable: previewHold.payable_amount,
        release_condition: previewHold.release_condition,
        policy,
      });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  router.get('/lots/:lotId/stitchers', requireSession, requireCompany, (req, res) => {
    const db = req.companyDb!;
    const stitchers = db
      .prepare(
        `SELECT e.worker_id, w.name AS worker_name, w.code AS worker_code,
                e.earning_id, e.size_code, e.qty, e.created_at
         FROM worker_earnings_ledger e
         JOIN workers w ON w.worker_id = e.worker_id
         WHERE e.lot_id = ? AND e.stage = 'STITCHING' AND e.source_type = 'PRODUCTION' AND e.status != 'REVERSED'
         ORDER BY e.created_at DESC`
      )
      .all(req.params.lotId);
    res.json({ stitchers });
  });

  // Shared handler for stage work & Packing 3-Way Split (Accepted + Alteration + Defective === Assigned)
  const recordStageWorkHandler = (req: Request, res: Response, forcedStage?: ProductionStage) => {
    try {
      const db = req.companyDb!;
      const lotId = req.params.lotId;
      const stage = (forcedStage ?? String(req.body?.stage)) as ProductionStage;
      const workerId = String(req.body?.worker_id ?? '').trim();
      const sizeCode = String(req.body?.size_code || 'ALL').trim();
      const idempotencyKey = String(req.body?.idempotency_key || generateId('idmp'));

      if (!['CUTTING', 'PRINTING', 'STITCHING', 'PACKING'].includes(stage)) {
        throw new Error('Invalid production stage. Valid stages are CUTTING, PRINTING, STITCHING, PACKING.');
      }

      const existing = db
        .prepare('SELECT assignment_id FROM lot_stage_assignments WHERE idempotency_key = ?')
        .get(idempotencyKey) as { assignment_id: string } | undefined;
      if (existing) {
        res.json({ duplicate_ignored: true, assignment_id: existing.assignment_id });
        return;
      }

      const lot = db.prepare('SELECT * FROM lots WHERE lot_id = ?').get(lotId) as
        | { lot_id: string; lot_number: string; product_id: string; status: string; rate_snapshot_json: string }
        | undefined;
      if (!lot) throw new Error('Lot not found');
      if (lot.status === 'CLOSED') throw new Error('Cannot record production on a closed lot');

      const parsedSnap = JSON.parse(lot.rate_snapshot_json || '{}') as { workflow_json?: Partial<ProductWorkflow>; printing_applicable?: number };
      if (!Array.isArray(parsedSnap) && parsedSnap.workflow_json && parsedSnap.workflow_json[stage] === false) {
        throw new Error(`WORKFLOW_STAGE_DISABLED: Stage ${stage} is disabled in this product's workflow`);
      }

      const worker = db.prepare('SELECT * FROM workers WHERE worker_id = ?').get(workerId) as
        | { worker_id: string; name: string; primary_category: WorkerCategory; eligible_stages_json: string; active: number }
        | undefined;
      if (!worker || !worker.active) throw new Error('Active worker not found in this company');

      const eligibleStages = JSON.parse(worker.eligible_stages_json) as string[];
      if (!eligibleStages.includes(stage)) {
        throw new Error(`Worker ${worker.name} (${worker.primary_category}) is not eligible for ${stage}`);
      }

      let acceptedQty = 0;
      let alterationQty = 0;
      let defectiveQty = 0;
      let assignedQty = 0;

      const hasThreeWayFields =
        forcedStage === 'PACKING' ||
        req.body?.accepted_qty !== undefined ||
        req.body?.alteration_qty !== undefined ||
        req.body?.defective_qty !== undefined;

      if (stage === 'PACKING' && hasThreeWayFields) {
        acceptedQty = Math.floor(Number(req.body?.accepted_qty ?? 0));
        alterationQty = Math.floor(Number(req.body?.alteration_qty ?? 0));
        defectiveQty = Math.floor(Number(req.body?.defective_qty ?? 0));
        if (acceptedQty < 0 || alterationQty < 0 || defectiveQty < 0) {
          throw new Error('Accepted, alteration, and defective quantities cannot be negative');
        }
        const splitSum = acceptedQty + alterationQty + defectiveQty;
        if (req.body?.assigned_qty !== undefined) {
          assignedQty = Math.floor(Number(req.body.assigned_qty));
          if (splitSum !== assignedQty) {
            throw new Error(`Packing 3-way split mismatch: Accepted (${acceptedQty}) + Alteration (${alterationQty}) + Defective (${defectiveQty}) must equal Assigned Qty (${assignedQty})`);
          }
        } else {
          assignedQty = splitSum;
        }
        if (!(assignedQty > 0)) {
          throw new Error('Assigned Packing quantity must be greater than zero');
        }
      } else {
        const eligibleQty = Math.floor(Number(req.body?.eligible_qty));
        const rejectedQty = Math.max(0, Math.floor(Number(req.body?.rejected_qty ?? 0)));
        if (!(eligibleQty > 0)) throw new Error('Eligible completed quantity must be greater than zero');
        acceptedQty = eligibleQty;
        defectiveQty = rejectedQty;
        assignedQty = eligibleQty + rejectedQty;
      }

      // Canonical rate resolution — throws RATE_NOT_CONFIGURED if missing!
      const resolvedRate = workerPay.resolveRate(db, {
        productId: lot.product_id,
        lotId,
        stage,
        workerCategory: worker.primary_category,
        workerId,
        sizeCode,
      });

      const eligibleQty = acceptedQty;
      const rejectedQty = alterationQty + defectiveQty;
      const grossAmount = eligibleQty > 0 ? calculateEarnings(eligibleQty, resolvedRate.rate, resolvedRate.rate_basis) : 0;
      const assignmentId = generateId('asg');
      const earningId = eligibleQty > 0 ? generateId('ern') : null;
      const now = new Date().toISOString();

      let createdBalanceId: string | null = null;
      let createdAlterationId: string | null = null;
      let createdDefectId: string | null = null;
      const createdBalanceIds: string[] = [];
      const createdAlterationIds: string[] = [];

      companyDbManager.runInTransaction(db, () => {
        db.prepare(
          `INSERT INTO lot_stage_assignments (
             assignment_id, idempotency_key, lot_id, product_id, stage, worker_id, size_code,
             assigned_qty, eligible_qty, rejected_qty, accepted_qty, alteration_qty, defective_qty,
             rate_basis_snapshot, rate_snapshot, status, created_at, completed_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'COMPLETED', ?, ?)`
        ).run(
          assignmentId,
          idempotencyKey,
          lotId,
          lot.product_id,
          stage,
          workerId,
          sizeCode,
          assignedQty,
          eligibleQty,
          rejectedQty,
          acceptedQty,
          alterationQty,
          defectiveQty,
          resolvedRate.rate_basis,
          resolvedRate.rate,
          now,
          now
        );

        if (earningId && eligibleQty > 0) {
          db.prepare(
            `INSERT INTO worker_earnings_ledger (
               earning_id, idempotency_key, worker_id, product_id, lot_id, stage, source_type, source_ref_id,
               size_code, qty, rate_basis, rate_snapshot, rate_explain, gross_amount, penalty_amount, adjustment_amount, advance_recovery_amount,
               net_amount, held_amount, per_piece_held_amount, per_lot_held_amount, payable_amount, paid_amount, status, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, 'PRODUCTION', ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, 0, 0, 0, ?, 0, 'PAYABLE', ?, ?)`
          ).run(
            earningId,
            `ern_${idempotencyKey}`,
            workerId,
            lot.product_id,
            lotId,
            stage,
            assignmentId,
            sizeCode,
            eligibleQty,
            resolvedRate.rate_basis,
            resolvedRate.rate,
            resolvedRate.explain,
            grossAmount,
            grossAmount,
            grossAmount,
            now,
            now
          );
        }

        // Defective qty -> Defects table ONLY. NEVER creates packer_piece_balance or alteration hold!
        if (stage === 'PACKING' && defectiveQty > 0) {
          createdDefectId = generateId('def');
          let defectReason = String(req.body?.defect_reason || 'Damaged / Defective Piece').trim();
          let defectPenalty = Math.max(0, roundMoney(Number(req.body?.defect_penalty_amount ?? 0)));
          if (req.body?.penalty_rule_id) {
            const rule = db
              .prepare('SELECT * FROM defect_penalty_rules WHERE penalty_rule_id = ? AND active = 1')
              .get(String(req.body.penalty_rule_id)) as
              | { defect_category: string; penalty_basis: string; penalty_amount: number }
              | undefined;
            if (rule) {
              if (!req.body?.defect_reason) defectReason = rule.defect_category;
              if (req.body?.defect_penalty_amount === undefined) {
                defectPenalty = rule.penalty_basis === 'FIXED' ? roundMoney(rule.penalty_amount) : roundMoney(rule.penalty_amount * defectiveQty);
              }
            }
          }
          db.prepare(
            `INSERT INTO defects (
               defect_id, lot_id, product_id, stage, worker_id, size_code, qty, defect_type, penalty_amount, status, created_at
             ) VALUES (?, ?, ?, 'PACKING', ?, ?, ?, ?, ?, 'OPEN', ?)`
          ).run(createdDefectId, lotId, lot.product_id, workerId, sizeCode, defectiveQty, defectReason, defectPenalty, now);
        }

        // Alteration qty -> Packer Piece Balance + Alteration queue + Stitcher financial hold ONLY
        if (stage === 'PACKING' && alterationQty > 0) {
          const explicitAllocations = Array.isArray(req.body?.stitcher_allocations)
            ? (req.body.stitcher_allocations as Array<{ stitcher_id: string; qty: number }>).filter((a) => Number(a.qty) > 0)
            : null;

          const lotStitchEarnings = db
            .prepare(
              `SELECT DISTINCT e.worker_id, e.earning_id, e.size_code, e.created_at
               FROM worker_earnings_ledger e
               WHERE e.lot_id = ? AND e.stage = 'STITCHING' AND e.source_type = 'PRODUCTION' AND e.status != 'REVERSED'
               ORDER BY CASE WHEN e.size_code = ? THEN 0 ELSE 1 END, e.created_at DESC`
            )
            .all(lotId, sizeCode) as Array<{ worker_id: string; earning_id: string; size_code: string }>;

          let allocations: Array<{ stitcher_id: string | null; earning_id: string | null; qty: number }> = [];
          if (explicitAllocations && explicitAllocations.length > 0) {
            const allocSum = explicitAllocations.reduce((s, a) => s + Math.floor(Number(a.qty)), 0);
            if (allocSum !== alterationQty) {
              throw new Error(`Stitcher alteration breakdown (${allocSum}) must equal Alteration Qty (${alterationQty})`);
            }
            allocations = explicitAllocations.map((a) => {
              const matched = lotStitchEarnings.find((e) => e.worker_id === a.stitcher_id);
              return {
                stitcher_id: a.stitcher_id,
                earning_id: matched?.earning_id ?? null,
                qty: Math.floor(Number(a.qty)),
              };
            });
          } else {
            const requestedStitcherId = req.body?.original_stitcher_id ? String(req.body.original_stitcher_id).trim() : null;
            const distinctStitcherIds = Array.from(new Set(lotStitchEarnings.map((s) => s.worker_id)));
            if (!requestedStitcherId && distinctStitcherIds.length > 1) {
              throw new Error('Multiple Stitchers worked on this lot. Specify original_stitcher_id or stitcher_allocations.');
            }
            const stitchEarning = requestedStitcherId
              ? (lotStitchEarnings.find((e) => e.worker_id === requestedStitcherId) ?? { worker_id: requestedStitcherId, earning_id: null })
              : (lotStitchEarnings[0] ?? null);
            allocations = [
              {
                stitcher_id: stitchEarning?.worker_id ?? null,
                earning_id: stitchEarning?.earning_id ?? null,
                qty: alterationQty,
              },
            ];
          }

          allocations.forEach((alloc, idx) => {
            let altRate = 0;
            try {
              const stRate = workerPay.resolveRate(db, {
                productId: lot.product_id,
                lotId,
                stage: 'STITCHING',
                workerCategory: 'STITCHER',
                workerId: alloc.stitcher_id ?? undefined,
                sizeCode,
              });
              altRate = stRate.alteration_rate;
            } catch {
              altRate = 0;
            }

            const balId = generateId('bal');
            if (!createdBalanceId) createdBalanceId = balId;
            createdBalanceIds.push(balId);
            db.prepare(
              `INSERT INTO packer_piece_balance (
                 balance_id, idempotency_key, packer_id, lot_id, product_id, size_code, color,
                 original_stitcher_id, original_earning_id,
                 initial_qty, outstanding_qty, reconciled_qty, status, created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, 0, 'OPEN', ?, ?)`
            ).run(
              balId,
              `bal_${idempotencyKey}_${idx}`,
              workerId,
              lotId,
              lot.product_id,
              sizeCode,
              alloc.stitcher_id,
              alloc.earning_id,
              alloc.qty,
              alloc.qty,
              now,
              now
            );

            const altId = generateId('alt');
            if (!createdAlterationId) createdAlterationId = altId;
            createdAlterationIds.push(altId);
            db.prepare(
              `INSERT INTO alterations (
                 alteration_id, idempotency_key, lot_id, product_id, size_code, packer_id, source_balance_id,
                 original_stitcher_id, alteration_worker_id, qty, returned_qty, reason, alteration_rate_snapshot, status, created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 0, ?, ?, 'PENDING', ?, ?)`
            ).run(
              altId,
              `alt_${idempotencyKey}_${idx}`,
              lotId,
              lot.product_id,
              sizeCode,
              workerId,
              balId,
              alloc.stitcher_id,
              alloc.qty,
              String(req.body?.alteration_reason || 'Flagged at Packing 3-way split').trim(),
              altRate,
              now,
              now
            );
          });
        }

        db.prepare("UPDATE lots SET status = CASE WHEN status = 'PLANNED' THEN 'IN_PROGRESS' ELSE status END, updated_at = ? WHERE lot_id = ?").run(
          now,
          lotId
        );

        workerPay.reevaluateLotHolds(db, lotId);
        writeAudit(req, 'STAGE_WORK_RECORDED', 'ASSIGNMENT', assignmentId, {
          lot_id: lotId,
          stage,
          worker_id: workerId,
          assigned_qty: assignedQty,
          accepted_qty: acceptedQty,
          alteration_qty: alterationQty,
          defective_qty: defectiveQty,
          rate: resolvedRate.rate,
          gross_amount: grossAmount,
        });
      });

      res.status(201).json({
        assignment_id: assignmentId,
        earning_id: earningId,
        balance_id: createdBalanceId,
        balance_ids: createdBalanceIds,
        alteration_id: createdAlterationId,
        alteration_ids: createdAlterationIds,
        defect_id: createdDefectId,
        gross_amount: grossAmount,
        rate: resolvedRate,
      });
    } catch (err) {
      handleError(res, err, 400);
    }
  };

  router.post('/lots/:lotId/stage-work', requireSession, requireCompany, requirePerm('manageProduction'), (req, res) => {
    recordStageWorkHandler(req, res);
  });

  router.post('/lots/:lotId/packing-inspection', requireSession, requireCompany, requirePerm('manageProduction'), (req, res) => {
    recordStageWorkHandler(req, res, 'PACKING');
  });

  router.post('/lots/:lotId/complete', requireSession, requireCompany, requirePerm('manageLots'), (req, res) => {
    try {
      const db = req.companyDb!;
      const lotId = req.params.lotId;
      const gates = workerPay.checkLotCompletionGates(db, lotId);
      if (!gates.eligible) {
        res.status(409).json({
          error: `Lot cannot be completed yet: ${gates.blockers.join('; ')}`,
          blockers: gates.blockers,
        });
        return;
      }

      const now = new Date().toISOString();
      companyDbManager.runInTransaction(db, () => {
        db.prepare("UPDATE lots SET status = 'COMPLETED', completed_at = ?, updated_at = ? WHERE lot_id = ?").run(now, now, lotId);
        const releasedCount = workerPay.reevaluateLotHolds(db, lotId, `lot_completed_${lotId}`);
        writeAudit(req, 'LOT_COMPLETED', 'LOT', lotId, { earnings_reevaluated: releasedCount });
      });

      res.json({ completed: true, lot_id: lotId });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  // -------------------------------------------------------------------------
  // 9. PACKER-ONLY PIECE BALANCE & DETERMINISTIC FIFO RECONCILIATION
  // -------------------------------------------------------------------------
  router.get('/packer-balances', requireSession, requireCompany, (req, res) => {
    const db = req.companyDb!;
    const balances = db
      .prepare(
        `SELECT b.*, pw.name AS packer_name, sw.name AS original_stitcher_name,
                l.lot_number, p.name AS product_name
         FROM packer_piece_balance b
         JOIN workers pw ON pw.worker_id = b.packer_id
         LEFT JOIN workers sw ON sw.worker_id = b.original_stitcher_id
         JOIN lots l ON l.lot_id = b.lot_id
         JOIN products p ON p.product_id = b.product_id
         ORDER BY b.created_at ASC, b.balance_id ASC`
      )
      .all();
    const logs = db
      .prepare(
        `SELECT r.*, pw.name AS packer_name, l.lot_number
         FROM packer_reconciliation_logs r
         JOIN workers pw ON pw.worker_id = r.packer_id
         JOIN lots l ON l.lot_id = r.lot_id
         ORDER BY r.created_at DESC LIMIT 40`
      )
      .all();
    res.json({ balances, logs });
  });

  router.post('/packer-balances', requireSession, requireCompany, requirePerm('manageProduction'), (req, res) => {
    try {
      const db = req.companyDb!;
      const packerId = String(req.body?.packer_id ?? '').trim();
      const lotId = String(req.body?.lot_id ?? '').trim();
      const productId = String(req.body?.product_id ?? '').trim();
      const sizeCode = String(req.body?.size_code || 'ALL').trim();
      const qty = Number(req.body?.qty);
      if (!(qty > 0)) throw new Error('Quantity must be greater than zero');

      const worker = db.prepare('SELECT primary_category, name, active FROM workers WHERE worker_id = ?').get(packerId) as
        | { primary_category: string; name: string; active: number }
        | undefined;
      if (!worker || !worker.active) throw new Error('Active worker not found');
      if (worker.primary_category !== 'PACKER') {
        throw new Error(`RULE VIOLATION: Worker Piece Balance belongs exclusively to PACKERS (${worker.name} is ${worker.primary_category})`);
      }

      const originalStitcherId = req.body?.original_stitcher_id ? String(req.body.original_stitcher_id) : null;
      let originalEarningId: string | null = req.body?.original_earning_id ? String(req.body.original_earning_id) : null;
      if (originalStitcherId && !originalEarningId) {
        const eRow = db
          .prepare(
            "SELECT earning_id FROM worker_earnings_ledger WHERE lot_id = ? AND worker_id = ? AND stage = 'STITCHING' AND status != 'REVERSED' ORDER BY created_at DESC LIMIT 1"
          )
          .get(lotId, originalStitcherId) as { earning_id: string } | undefined;
        originalEarningId = eRow?.earning_id ?? null;
      }

      const balanceId = generateId('bal');
      const now = new Date().toISOString();

      companyDbManager.runInTransaction(db, () => {
        db.prepare(
          `INSERT INTO packer_piece_balance (
             balance_id, idempotency_key, packer_id, lot_id, product_id, size_code, color,
             original_stitcher_id, original_earning_id,
             initial_qty, outstanding_qty, reconciled_qty, status, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'OPEN', ?, ?)`
        ).run(
          balanceId,
          String(req.body?.idempotency_key || generateId('idmp_bal')),
          packerId,
          lotId,
          productId,
          sizeCode,
          String(req.body?.color ?? ''),
          originalStitcherId,
          originalEarningId,
          qty,
          qty,
          now,
          now
        );

        workerPay.reevaluateLotHolds(db, lotId);
        writeAudit(req, 'PACKER_BALANCE_CREATED', 'PACKER_BALANCE', balanceId, { packer_id: packerId, lot_id: lotId, size_code: sizeCode, qty });
      });

      res.status(201).json({ balance_id: balanceId });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  // Deterministic FIFO reconciliation across Lots (created_at ASC, balance_id ASC)
  router.post('/packer-balances/reconcile-fifo', requireSession, requireCompany, requirePerm('manageProduction'), (req, res) => {
    try {
      const db = req.companyDb!;
      const packerId = String(req.body?.packer_id ?? '').trim();
      const qtyToReconcile = Number(req.body?.qty);
      const productId = req.body?.product_id ? String(req.body.product_id) : null;
      const sizeCode = req.body?.size_code ? String(req.body.size_code) : null;
      const idempotencyKey = String(req.body?.idempotency_key || generateId('idmp_rec'));

      if (!packerId || !(qtyToReconcile > 0)) throw new Error('Packer and positive reconciliation quantity are required');

      const existing = db
        .prepare('SELECT recon_id FROM packer_reconciliation_logs WHERE idempotency_key = ? LIMIT 1')
        .get(idempotencyKey);
      if (existing) {
        res.json({ duplicate_ignored: true });
        return;
      }

      const params: string[] = [packerId];
      let filterSql = '';
      if (productId) {
        filterSql += ' AND product_id = ?';
        params.push(productId);
      }
      if (sizeCode) {
        filterSql += ' AND size_code = ?';
        params.push(sizeCode);
      }

      const openBalances = db
        .prepare(
          `SELECT * FROM packer_piece_balance
           WHERE packer_id = ? AND status != 'RECONCILED' AND outstanding_qty > 0 ${filterSql}
           ORDER BY created_at ASC, balance_id ASC`
        )
        .all(...params) as Array<{
        balance_id: string;
        lot_id: string;
        product_id: string;
        size_code: string;
        outstanding_qty: number;
        reconciled_qty: number;
      }>;

      const totalAvailable = openBalances.reduce((s, b) => s + b.outstanding_qty, 0);
      if (qtyToReconcile > totalAvailable) {
        throw new Error(`Requested reconciliation (${qtyToReconcile}) exceeds open Packer balance (${totalAvailable})`);
      }

      const allocations: Array<{ balance_id: string; lot_id: string; size_code: string; allocated: number }> = [];
      const affectedLots = new Set<string>();
      const now = new Date().toISOString();

      companyDbManager.runInTransaction(db, () => {
        let remaining = qtyToReconcile;
        for (const bal of openBalances) {
          if (remaining <= 0) break;
          const take = Math.min(remaining, bal.outstanding_qty);
          const nextOut = bal.outstanding_qty - take;
          const nextRec = bal.reconciled_qty + take;
          const nextStatus = nextOut === 0 ? 'RECONCILED' : 'PARTIALLY_RECONCILED';

          db.prepare(
            'UPDATE packer_piece_balance SET outstanding_qty = ?, reconciled_qty = ?, status = ?, updated_at = ? WHERE balance_id = ?'
          ).run(nextOut, nextRec, nextStatus, now, bal.balance_id);

          db.prepare(
            `INSERT INTO packer_reconciliation_logs (
               recon_id, idempotency_key, packer_id, balance_id, lot_id, product_id, size_code, qty_reconciled, notes, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).run(
            generateId('rec'),
            idempotencyKey,
            packerId,
            bal.balance_id,
            bal.lot_id,
            bal.product_id,
            bal.size_code,
            take,
            String(req.body?.notes ?? 'FIFO reconciliation'),
            now
          );

          allocations.push({ balance_id: bal.balance_id, lot_id: bal.lot_id, size_code: bal.size_code, allocated: take });
          affectedLots.add(bal.lot_id);
          remaining -= take;
        }

        // Automatically re-evaluate linked Stitcher holds for every affected Lot!
        for (const lotId of affectedLots) {
          workerPay.reevaluateLotHolds(db, lotId, `fifo_${idempotencyKey}`);
        }

        writeAudit(req, 'PACKER_FIFO_RECONCILED', 'PACKER_BALANCE', packerId, {
          qty_reconciled: qtyToReconcile,
          allocations,
        });
      });

      res.json({ reconciled: qtyToReconcile, allocations });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  router.get('/defects', requireSession, requireCompany, (req, res) => {
    const db = req.companyDb!;
    const defects = db
      .prepare(
        `SELECT d.*, l.lot_number, p.name AS product_name, w.name AS worker_name, w.primary_category
         FROM defects d
         JOIN lots l ON l.lot_id = d.lot_id
         JOIN products p ON p.product_id = d.product_id
         JOIN workers w ON w.worker_id = d.worker_id
         ORDER BY d.created_at DESC`
      )
      .all();
    res.json({ defects });
  });

  // -------------------------------------------------------------------------
  // 10. STITCHING-ONLY ALTERATIONS (NOT a 5th production stage!)
  // -------------------------------------------------------------------------
  router.get('/alterations', requireSession, requireCompany, (req, res) => {
    const db = req.companyDb!;
    const alterations = db
      .prepare(
        `SELECT a.*, l.lot_number, p.name AS product_name,
                pw.name AS packer_name, sw.name AS original_stitcher_name, aw.name AS alteration_worker_name,
                COALESCE(a.returned_qty, 0) AS returned_qty,
                MAX(0, a.qty - COALESCE(a.returned_qty, 0)) AS remaining_qty
         FROM alterations a
         JOIN lots l ON l.lot_id = a.lot_id
         JOIN products p ON p.product_id = a.product_id
         JOIN workers pw ON pw.worker_id = a.packer_id
         LEFT JOIN workers sw ON sw.worker_id = a.original_stitcher_id
         LEFT JOIN workers aw ON aw.worker_id = a.alteration_worker_id
         ORDER BY a.created_at DESC`
      )
      .all();
    res.json({ alterations });
  });

  router.post('/alterations', requireSession, requireCompany, requirePerm('manageProduction'), (req, res) => {
    try {
      const db = req.companyDb!;
      const sourceBalanceId = String(req.body?.source_balance_id ?? '').trim();
      const qty = Number(req.body?.qty);
      const reason = String(req.body?.reason ?? '').trim();
      if (!sourceBalanceId || !(qty > 0) || !reason) {
        throw new Error('Source packer balance, positive quantity, and reason are required');
      }

      const bal = db.prepare('SELECT * FROM packer_piece_balance WHERE balance_id = ?').get(sourceBalanceId) as
        | { balance_id: string; lot_id: string; product_id: string; size_code: string; packer_id: string; original_stitcher_id: string | null; outstanding_qty: number }
        | undefined;
      if (!bal) throw new Error('Source Packer piece balance not found');
      if (qty > bal.outstanding_qty) {
        throw new Error(`Alteration quantity (${qty}) exceeds Packer outstanding balance (${bal.outstanding_qty})`);
      }

      let altRate = 0;
      try {
        const resolved = workerPay.resolveRate(db, {
          productId: bal.product_id,
          lotId: bal.lot_id,
          stage: 'STITCHING',
          workerCategory: 'STITCHER',
        });
        altRate = resolved.alteration_rate;
      } catch {
        altRate = 0;
      }

      const alterationId = generateId('alt');
      const now = new Date().toISOString();
      // NOTE: Packer physical balance stays INTACT while pieces go for alteration!
      db.prepare(
        `INSERT INTO alterations (
           alteration_id, idempotency_key, lot_id, product_id, size_code, packer_id, source_balance_id,
           original_stitcher_id, alteration_worker_id, qty, returned_qty, reason, alteration_rate_snapshot, status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 0, ?, ?, 'PENDING', ?, ?)`
      ).run(
        alterationId,
        String(req.body?.idempotency_key || generateId('idmp_alt')),
        bal.lot_id,
        bal.product_id,
        bal.size_code,
        bal.packer_id,
        bal.balance_id,
        bal.original_stitcher_id,
        qty,
        reason,
        altRate,
        now,
        now
      );

      writeAudit(req, 'ALTERATION_CREATED', 'ALTERATION', alterationId, {
        lot_id: bal.lot_id,
        packer_id: bal.packer_id,
        qty,
        reason,
        packer_balance_preserved: true,
      });

      res.status(201).json({ alteration_id: alterationId });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  router.post('/alterations/:alterationId/assign', requireSession, requireCompany, requirePerm('manageProduction'), (req, res) => {
    try {
      const db = req.companyDb!;
      const workerId = String(req.body?.alteration_worker_id ?? '').trim();
      const worker = db.prepare('SELECT worker_id, name, primary_category, eligible_stages_json, active FROM workers WHERE worker_id = ?').get(workerId) as
        | { worker_id: string; name: string; primary_category: string; eligible_stages_json: string; active: number }
        | undefined;
      if (!worker || !worker.active) throw new Error('Active worker not found');

      const stages = JSON.parse(worker.eligible_stages_json) as string[];
      if (!stages.includes('STITCHING')) {
        throw new Error(`RULE VIOLATION: Only eligible Stitching workers can perform alteration (${worker.name} is ${worker.primary_category})`);
      }

      db.prepare(
        "UPDATE alterations SET alteration_worker_id = ?, status = 'IN_STITCHING', updated_at = ? WHERE alteration_id = ? AND status IN ('PENDING', 'PARTIALLY_RETURNED')"
      ).run(workerId, new Date().toISOString(), req.params.alterationId);

      writeAudit(req, 'ALTERATION_ASSIGNED', 'ALTERATION', req.params.alterationId, { alteration_worker_id: workerId });
      res.json({ assigned: true });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  router.post('/alterations/:alterationId/return', requireSession, requireCompany, requirePerm('manageProduction'), (req, res) => {
    try {
      const db = req.companyDb!;
      const alt = db.prepare('SELECT * FROM alterations WHERE alteration_id = ?').get(req.params.alterationId) as
        | {
            alteration_id: string;
            lot_id: string;
            product_id: string;
            size_code: string;
            packer_id: string;
            source_balance_id: string | null;
            alteration_worker_id: string | null;
            qty: number;
            returned_qty: number;
            alteration_rate_snapshot: number;
            status: string;
          }
        | undefined;
      if (!alt) throw new Error('Alteration case not found');
      if (alt.status === 'CORRECTED_RETURNED') {
        res.json({ duplicate_ignored: true });
        return;
      }
      if (!alt.alteration_worker_id) {
        throw new Error('Assign an eligible Stitching worker before returning altered pieces');
      }

      const alreadyReturned = Number(alt.returned_qty ?? 0);
      const remainingQty = Math.max(0, alt.qty - alreadyReturned);
      if (remainingQty <= 0) {
        res.json({ duplicate_ignored: true });
        return;
      }

      const requestedQty = req.body?.return_qty !== undefined ? Math.floor(Number(req.body.return_qty)) : remainingQty;
      if (!(requestedQty > 0) || requestedQty > remainingQty) {
        throw new Error(`Return quantity (${requestedQty}) must be between 1 and remaining open quantity (${remainingQty})`);
      }

      const nextReturned = alreadyReturned + requestedQty;
      const isFullyReturned = nextReturned >= alt.qty;
      const nextStatus = isFullyReturned ? 'CORRECTED_RETURNED' : 'PARTIALLY_RETURNED';
      const now = new Date().toISOString();
      const returnKey = String(req.body?.idempotency_key || generateId('alt_ret'));

      companyDbManager.runInTransaction(db, () => {
        let earningId: string | null = null;
        if (alt.alteration_rate_snapshot > 0) {
          earningId = generateId('ern');
          const amt = roundMoney(requestedQty * alt.alteration_rate_snapshot);
          db.prepare(
            `INSERT INTO worker_earnings_ledger (
               earning_id, idempotency_key, worker_id, product_id, lot_id, stage, source_type, source_ref_id,
               size_code, qty, rate_basis, rate_snapshot, gross_amount, penalty_amount, adjustment_amount, advance_recovery_amount,
               net_amount, held_amount, per_piece_held_amount, per_lot_held_amount, payable_amount, paid_amount, status, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, 'STITCHING', 'ALTERATION', ?, ?, ?, 'PER_PIECE', ?, ?, 0, 0, 0, ?, 0, 0, 0, ?, 0, 'PAYABLE', ?, ?)`
          ).run(
            earningId,
            `alt_ern_${alt.alteration_id}_${returnKey}`,
            alt.alteration_worker_id,
            alt.product_id,
            alt.lot_id,
            alt.alteration_id,
            alt.size_code,
            requestedQty,
            alt.alteration_rate_snapshot,
            amt,
            amt,
            amt,
            now,
            now
          );
        }

        // Reconcile the returned quantity on the linked Packer piece balance (Stitcher NEVER gets physical balance)
        if (alt.source_balance_id) {
          const bal = db
            .prepare('SELECT balance_id, packer_id, lot_id, product_id, size_code, initial_qty, outstanding_qty, reconciled_qty FROM packer_piece_balance WHERE balance_id = ?')
            .get(alt.source_balance_id) as
            | {
                balance_id: string;
                packer_id: string;
                lot_id: string;
                product_id: string;
                size_code: string;
                initial_qty: number;
                outstanding_qty: number;
                reconciled_qty: number;
              }
            | undefined;
          if (bal && bal.outstanding_qty > 0) {
            const cut = Math.min(requestedQty, bal.outstanding_qty);
            const nextOutstanding = bal.outstanding_qty - cut;
            const nextReconciled = bal.reconciled_qty + cut;
            const nextBalStatus = nextOutstanding === 0 ? 'RECONCILED' : 'PARTIALLY_RECONCILED';
            db.prepare(
              'UPDATE packer_piece_balance SET outstanding_qty = ?, reconciled_qty = ?, status = ?, updated_at = ? WHERE balance_id = ?'
            ).run(nextOutstanding, nextReconciled, nextBalStatus, now, bal.balance_id);
            db.prepare(
              `INSERT INTO packer_reconciliation_logs (recon_id, idempotency_key, packer_id, balance_id, lot_id, product_id, size_code, qty_reconciled, notes, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            ).run(
              generateId('rec'),
              `rec_${alt.alteration_id}_${returnKey}`,
              bal.packer_id,
              bal.balance_id,
              bal.lot_id,
              bal.product_id,
              bal.size_code,
              cut,
              `Alteration return from Stitching (${requestedQty} pcs)`,
              now
            );
          }
        }

        db.prepare(
          `UPDATE alterations
           SET returned_qty = ?,
               status = ?,
               alteration_earning_id = COALESCE(?, alteration_earning_id),
               completed_at = CASE WHEN ? = 'CORRECTED_RETURNED' THEN ? ELSE completed_at END,
               updated_at = ?
           WHERE alteration_id = ?`
        ).run(nextReturned, nextStatus, earningId, nextStatus, now, now, alt.alteration_id);

        workerPay.reevaluateLotHolds(db, alt.lot_id, `alt_ret_${alt.alteration_id}`);
        writeAudit(req, 'ALTERATION_RETURNED_TO_PACKING', 'ALTERATION', alt.alteration_id, {
          returned_now: requestedQty,
          returned_total: nextReturned,
          remaining_qty: alt.qty - nextReturned,
          status: nextStatus,
          alteration_earning_id: earningId,
          stitcher_piece_balance_created: false,
        });
      });

      res.json({
        completed: isFullyReturned,
        status: nextStatus,
        returned_qty: nextReturned,
        remaining_qty: alt.qty - nextReturned,
      });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  // -------------------------------------------------------------------------
  // 11. EARNINGS, HOLD REGISTER, ADVANCED HOLD SETTINGS & OVERRIDES
  // -------------------------------------------------------------------------
  router.get('/earnings', requireSession, requireCompany, (req, res) => {
    const db = req.companyDb!;
    const earnings = db
      .prepare(
        `SELECT e.*, w.name AS worker_name, w.primary_category, p.name AS product_name, l.lot_number, l.status AS lot_status
         FROM worker_earnings_ledger e
         JOIN workers w ON w.worker_id = e.worker_id
         JOIN products p ON p.product_id = e.product_id
         JOIN lots l ON l.lot_id = e.lot_id
         ORDER BY e.created_at DESC`
      )
      .all();
    res.json({ earnings });
  });

  router.get('/holds', requireSession, requireCompany, (req, res) => {
    const db = req.companyDb!;
    const holds = db
      .prepare(
        `SELECT h.*, w.name AS worker_name, w.primary_category, p.name AS product_name, l.lot_number, l.status AS lot_status
         FROM worker_hold_ledger h
         JOIN workers w ON w.worker_id = h.worker_id
         JOIN products p ON p.product_id = h.product_id
         JOIN lots l ON l.lot_id = h.lot_id
         ORDER BY CASE h.status WHEN 'ACTIVE' THEN 0 WHEN 'PARTIALLY_RELEASED' THEN 1 ELSE 2 END, h.created_at DESC`
      )
      .all();
    res.json({ holds });
  });

  router.post('/holds/:holdId/manual-release', requireSession, requireCompany, requirePerm('manualReleaseHolds'), (req, res) => {
    try {
      const db = req.companyDb!;
      const reason = String(req.body?.reason ?? '').trim();
      if (reason.length < 5) throw new Error('A clear audit reason (min 5 characters) is required for manual hold release');

      const hold = db.prepare('SELECT * FROM worker_hold_ledger WHERE hold_id = ?').get(req.params.holdId) as
        | { hold_id: string; earning_id: string; held_amount: number; status: string }
        | undefined;
      if (!hold || hold.status === 'RELEASED') throw new Error('Active hold not found');

      const now = new Date().toISOString();
      companyDbManager.runInTransaction(db, () => {
        const earning = db.prepare('SELECT net_amount, paid_amount FROM worker_earnings_ledger WHERE earning_id = ?').get(hold.earning_id) as {
          net_amount: number;
          paid_amount: number;
        };
        const fullPayable = Math.max(0, roundMoney(earning.net_amount - earning.paid_amount));
        db.prepare(
          `UPDATE worker_earnings_ledger
           SET held_amount = 0, per_piece_held_amount = 0, per_lot_held_amount = 0,
               payable_amount = ?, status = CASE WHEN paid_amount > 0 THEN 'PARTIALLY_PAID' ELSE 'PAYABLE' END, updated_at = ?
           WHERE earning_id = ?`
        ).run(fullPayable, now, hold.earning_id);

        db.prepare(
          `UPDATE worker_hold_ledger
           SET held_amount = 0, per_piece_hold_amount = 0, per_lot_hold_amount = 0,
               status = 'RELEASED', other_reason = ?, release_ref = ?, released_at = ?
           WHERE hold_id = ?`
        ).run(`Manual authorized release: ${reason}`, `manual_${req.nexusSession!.user.username}`, now, hold.hold_id);

        writeAudit(req, 'MANUAL_HOLD_RELEASE', 'HOLD', hold.hold_id, {
          released_amount: hold.held_amount,
          reason,
        });
      });

      res.json({ released: true });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  router.get('/settings/holds', requireSession, requireCompany, (req, res) => {
    const db = req.companyDb!;
    const settings = db
      .prepare(
        `SELECT base_currency, decimal_precision, lot_prefix, next_lot_seq,
                per_piece_hold_enabled, per_lot_hold_enabled, hold_effective_date,
                payment_modes_json, allow_partial_payments, auto_advance_recovery, max_advance_recovery_pct,
                date_format, cutter_range_mode, require_stage_confirmation, packing_split_strict,
                partial_return_enabled, reinspection_required
         FROM company_settings WHERE id = 1`
      )
      .get() as Record<string, unknown>;
    const overrides = db.prepare('SELECT * FROM hold_rule_overrides ORDER BY scope_type ASC, scope_label ASC').all();
    res.json({
      settings: {
        ...settings,
        per_piece_hold_enabled: Boolean(settings.per_piece_hold_enabled),
        per_lot_hold_enabled: Boolean(settings.per_lot_hold_enabled),
        allow_partial_payments: Boolean(settings.allow_partial_payments),
        auto_advance_recovery: Boolean(settings.auto_advance_recovery),
        require_stage_confirmation: Boolean(settings.require_stage_confirmation ?? 1),
        packing_split_strict: Boolean(settings.packing_split_strict ?? 1),
        partial_return_enabled: Boolean(settings.partial_return_enabled ?? 1),
        reinspection_required: Boolean(settings.reinspection_required ?? 0),
        payment_modes: JSON.parse(String(settings.payment_modes_json || '["Cash","Bank","UPI"]')),
      },
      overrides,
    });
  });

  router.put('/settings/holds', requireSession, requireCompany, requirePerm('manageHolds'), (req, res) => {
    try {
      const db = req.companyDb!;
      const existing = db.prepare('SELECT * FROM company_settings WHERE id = 1').get() as Record<string, unknown>;
      const perPiece = req.body?.per_piece_hold_enabled !== undefined ? (req.body.per_piece_hold_enabled ? 1 : 0) : Number(existing.per_piece_hold_enabled);
      const perLot = req.body?.per_lot_hold_enabled !== undefined ? (req.body.per_lot_hold_enabled ? 1 : 0) : Number(existing.per_lot_hold_enabled);
      const paymentModes = Array.isArray(req.body?.payment_modes)
        ? JSON.stringify(req.body.payment_modes.map((m: unknown) => String(m).trim()).filter(Boolean))
        : String(existing.payment_modes_json || '["Cash","Bank","UPI"]');
      const now = new Date().toISOString();

      companyDbManager.runInTransaction(db, () => {
        db.prepare(
          `UPDATE company_settings
           SET per_piece_hold_enabled = ?, per_lot_hold_enabled = ?, hold_effective_date = ?,
               allow_partial_payments = ?, auto_advance_recovery = ?, max_advance_recovery_pct = ?,
               base_currency = ?, decimal_precision = ?, lot_prefix = ?, next_lot_seq = ?,
               payment_modes_json = ?, date_format = ?, cutter_range_mode = ?,
               require_stage_confirmation = ?, packing_split_strict = ?, partial_return_enabled = ?,
               reinspection_required = ?, updated_at = ?
           WHERE id = 1`
        ).run(
          perPiece,
          perLot,
          String(req.body?.hold_effective_date || existing.hold_effective_date || now.slice(0, 10)),
          req.body?.allow_partial_payments !== undefined ? (req.body.allow_partial_payments ? 1 : 0) : Number(existing.allow_partial_payments),
          req.body?.auto_advance_recovery !== undefined ? (req.body.auto_advance_recovery ? 1 : 0) : Number(existing.auto_advance_recovery),
          Math.max(0, Math.min(100, Number(req.body?.max_advance_recovery_pct ?? existing.max_advance_recovery_pct ?? 50))),
          String(req.body?.base_currency || existing.base_currency || 'INR'),
          Math.max(0, Math.min(4, Number(req.body?.decimal_precision ?? existing.decimal_precision ?? 2))),
          String(req.body?.lot_prefix || existing.lot_prefix || 'LOT').toUpperCase(),
          Math.max(1, Math.floor(Number(req.body?.next_lot_seq ?? existing.next_lot_seq ?? 1))),
          paymentModes,
          String(req.body?.date_format || existing.date_format || 'DD-MMM-YYYY'),
          String(req.body?.cutter_range_mode || existing.cutter_range_mode || 'WARN'),
          req.body?.require_stage_confirmation !== undefined ? (req.body.require_stage_confirmation ? 1 : 0) : Number(existing.require_stage_confirmation ?? 1),
          req.body?.packing_split_strict !== undefined ? (req.body.packing_split_strict ? 1 : 0) : Number(existing.packing_split_strict ?? 1),
          req.body?.partial_return_enabled !== undefined ? (req.body.partial_return_enabled ? 1 : 0) : Number(existing.partial_return_enabled ?? 1),
          req.body?.reinspection_required !== undefined ? (req.body.reinspection_required ? 1 : 0) : Number(existing.reinspection_required ?? 0),
          now
        );

        // Optional explicit forward re-evaluation flag
        if (req.body?.reevaluate_open_lots === true) {
          const openLots = db.prepare("SELECT lot_id FROM lots WHERE status != 'CLOSED'").all() as Array<{ lot_id: string }>;
          for (const l of openLots) workerPay.reevaluateLotHolds(db, l.lot_id, 'policy_update');
        }

        writeAudit(req, 'HOLD_SETTINGS_UPDATED', 'SETTINGS', 'hold_policy', {
          per_piece_hold_enabled: Boolean(perPiece),
          per_lot_hold_enabled: Boolean(perLot),
          reevaluated: Boolean(req.body?.reevaluate_open_lots),
        });
      });

      res.json({ saved: true });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  router.post('/settings/holds/overrides', requireSession, requireCompany, requirePerm('manageHolds'), (req, res) => {
    try {
      const db = req.companyDb!;
      const scopeType = String(req.body?.scope_type);
      const scopeId = String(req.body?.scope_id ?? '').trim();
      const scopeLabel = String(req.body?.scope_label ?? scopeId).trim();
      if (!['CATEGORY', 'STAGE', 'PRODUCT', 'WORKER'].includes(scopeType) || !scopeId) {
        throw new Error('Valid scope_type and scope_id required');
      }
      const pp = req.body?.per_piece_hold_enabled === null || req.body?.per_piece_hold_enabled === undefined
        ? null
        : req.body.per_piece_hold_enabled ? 1 : 0;
      const pl = req.body?.per_lot_hold_enabled === null || req.body?.per_lot_hold_enabled === undefined
        ? null
        : req.body.per_lot_hold_enabled ? 1 : 0;
      const now = new Date().toISOString();

      db.prepare(
        `INSERT INTO hold_rule_overrides (override_id, scope_type, scope_id, scope_label, per_piece_hold_enabled, per_lot_hold_enabled, effective_date, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(scope_type, scope_id) DO UPDATE SET
           scope_label = excluded.scope_label,
           per_piece_hold_enabled = excluded.per_piece_hold_enabled,
           per_lot_hold_enabled = excluded.per_lot_hold_enabled,
           effective_date = excluded.effective_date`
      ).run(generateId('ovr'), scopeType, scopeId, scopeLabel, pp, pl, now.slice(0, 10), now);

      writeAudit(req, 'HOLD_OVERRIDE_SAVED', 'HOLD_OVERRIDE', scopeId, { scopeType, scopeLabel, per_piece: pp, per_lot: pl });
      res.status(201).json({ saved: true });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  router.delete('/settings/holds/overrides/:overrideId', requireSession, requireCompany, requirePerm('manageHolds'), (req, res) => {
    const db = req.companyDb!;
    db.prepare('DELETE FROM hold_rule_overrides WHERE override_id = ?').run(req.params.overrideId);
    writeAudit(req, 'HOLD_OVERRIDE_DELETED', 'HOLD_OVERRIDE', req.params.overrideId, {});
    res.json({ deleted: true });
  });

  router.post('/settings/holds/preview', requireSession, requireCompany, (req, res) => {
    const policy = workerPay.getEffectiveHoldPolicy(req.companyDb!, {
      workerCategory: req.body?.worker_category,
      stage: req.body?.stage,
      productId: req.body?.product_id,
      workerId: req.body?.worker_id,
    });
    res.json({ policy });
  });

  // -------------------------------------------------------------------------
  // 12. WORKER ADVANCES & PAYMENTS (ATOMIC, IDEMPOTENT, BALANCED JOURNALS!)
  // -------------------------------------------------------------------------
  router.get('/advances', requireSession, requireCompany, (req, res) => {
    const db = req.companyDb!;
    const advances = db
      .prepare(
        `SELECT a.*, w.name AS worker_name, w.primary_category
         FROM worker_advances a
         JOIN workers w ON w.worker_id = a.worker_id
         ORDER BY a.created_at DESC`
      )
      .all();
    res.json({ advances });
  });

  router.post('/advances', requireSession, requireCompany, requirePerm('manageAdvances'), (req, res) => {
    try {
      const db = req.companyDb!;
      const workerId = String(req.body?.worker_id ?? '').trim();
      const amount = roundMoney(Number(req.body?.amount));
      const mode = String(req.body?.payment_mode || 'Cash');
      const reference = String(req.body?.reference || `ADV-${Date.now().toString().slice(-5)}`);
      const idempotencyKey = String(req.body?.idempotency_key || generateId('idmp_adv'));
      if (!workerId || !(amount > 0)) throw new Error('Worker and positive advance amount are required');

      const existing = db.prepare('SELECT advance_id FROM worker_advances WHERE idempotency_key = ?').get(idempotencyKey);
      if (existing) {
        res.json({ duplicate_ignored: true });
        return;
      }

      const advanceId = generateId('adv');
      const now = new Date().toISOString();

      companyDbManager.runInTransaction(db, () => {
        db.prepare(
          `INSERT INTO worker_advances (
             advance_id, idempotency_key, worker_id, amount, recovered_amount, remaining_amount,
             payment_mode, reference, advance_date, notes, voucher_id, status, created_at
           ) VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, NULL, 'OPEN', ?)`
        ).run(advanceId, idempotencyKey, workerId, amount, amount, mode, reference, String(req.body?.advance_date || now.slice(0, 10)), String(req.body?.notes ?? ''), now);

        writeAudit(req, 'ADVANCE_CREATED', 'ADVANCE', advanceId, { worker_id: workerId, amount, mode });
      });

      res.status(201).json({ advance_id: advanceId });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  router.get('/payments', requireSession, requireCompany, (req, res) => {
    const db = req.companyDb!;
    const payments = db
      .prepare(
        `SELECT pay.*, w.name AS worker_name, w.primary_category
         FROM worker_payments pay
         JOIN workers w ON w.worker_id = pay.worker_id
         ORDER BY pay.created_at DESC`
      )
      .all();
    res.json({ payments });
  });

  router.post('/payments', requireSession, requireCompany, requirePerm('managePayments'), (req, res) => {
    try {
      const db = req.companyDb!;
      const workerId = String(req.body?.worker_id ?? '').trim();
      const cashAmount = roundMoney(Number(req.body?.amount ?? 0));
      const recoverAdvance = roundMoney(Number(req.body?.advance_recovery ?? 0));
      const totalSettled = roundMoney(cashAmount + recoverAdvance);
      const mode = String(req.body?.payment_mode || 'Cash');
      const reference = String(req.body?.reference || `PAY-${Date.now().toString().slice(-6)}`);
      const idempotencyKey = String(req.body?.idempotency_key || generateId('idmp_pay'));

      if (!workerId || !(totalSettled > 0) || cashAmount < 0 || recoverAdvance < 0) {
        throw new Error('Worker and positive payment or advance recovery amount required');
      }

      const dup = db.prepare('SELECT payment_id FROM worker_payments WHERE idempotency_key = ?').get(idempotencyKey);
      if (dup) {
        res.json({ duplicate_ignored: true, payment_id: (dup as { payment_id: string }).payment_id });
        return;
      }

      const worker = db.prepare('SELECT name FROM workers WHERE worker_id = ?').get(workerId) as { name: string } | undefined;
      if (!worker) throw new Error('Worker not found');

      const requestedEarningIds = Array.isArray(req.body?.earning_ids)
        ? (req.body.earning_ids as unknown[]).map((id) => String(id).trim()).filter(Boolean)
        : null;

      let payableEarnings = db
        .prepare(
          `SELECT earning_id, net_amount, held_amount, payable_amount, paid_amount
           FROM worker_earnings_ledger
           WHERE worker_id = ? AND payable_amount > 0 AND status != 'REVERSED'
           ORDER BY created_at ASC`
        )
        .all(workerId) as Array<{
        earning_id: string;
        net_amount: number;
        held_amount: number;
        payable_amount: number;
        paid_amount: number;
      }>;

      if (requestedEarningIds && requestedEarningIds.length > 0) {
        payableEarnings = payableEarnings.filter((e) => requestedEarningIds.includes(e.earning_id));
      }

      const totalPayable = roundMoney(payableEarnings.reduce((s, e) => s + e.payable_amount, 0));
      if (totalSettled > totalPayable + 0.001) {
        throw new Error(`Payment (${totalSettled}) exceeds eligible payable balance (${totalPayable}). Held earnings cannot be paid.`);
      }

      const paySettings = db
        .prepare('SELECT allow_partial_payments, max_advance_recovery_pct FROM company_settings WHERE id = 1')
        .get() as { allow_partial_payments: number; max_advance_recovery_pct: number } | undefined;
      if (paySettings && paySettings.allow_partial_payments === 0 && totalSettled < totalPayable - 0.001) {
        throw new Error(`Partial payments are disabled. Full payable balance (${totalPayable}) must be settled.`);
      }

      if (recoverAdvance > 0) {
        const advRow = db
          .prepare("SELECT COALESCE(SUM(remaining_amount), 0) AS rem FROM worker_advances WHERE worker_id = ? AND status != 'RECOVERED'")
          .get(workerId) as { rem: number };
        if (recoverAdvance > roundMoney(advRow.rem) + 0.001) {
          throw new Error(`Advance recovery (${recoverAdvance}) exceeds remaining advance (${advRow.rem})`);
        }
        const maxPct = Number(paySettings?.max_advance_recovery_pct ?? 50);
        const capAmount = roundMoney((totalSettled * maxPct) / 100);
        const canOverride = Boolean(req.body?.allow_recovery_override) && req.activeCompany!.permissions.manageHolds;
        if (!canOverride && recoverAdvance > capAmount + 0.01) {
          throw new Error(
            `Advance recovery (${recoverAdvance}) exceeds max recovery cap of ${maxPct}% (${capAmount}). Reduce recovery or apply supervisor override.`
          );
        }
      }

      const paymentId = generateId('pay');
      const now = new Date().toISOString();
      const payDate = String(req.body?.payment_date || now.slice(0, 10));

      companyDbManager.runInTransaction(db, () => {
        db.prepare(
          `INSERT INTO worker_payments (
             payment_id, idempotency_key, worker_id, total_paid, advance_recovered,
             payment_mode, reference, payment_date, notes, voucher_id, sync_status, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'POSTED', ?)`
        ).run(paymentId, idempotencyKey, workerId, cashAmount, recoverAdvance, mode, reference, payDate, String(req.body?.notes ?? ''), now);

        let remTotal = totalSettled;
        let remAdv = recoverAdvance;
        const insertAlloc = db.prepare(
          'INSERT INTO worker_payment_allocations (alloc_id, payment_id, earning_id, amount_paid, advance_recovered) VALUES (?, ?, ?, ?, ?)'
        );
        for (const e of payableEarnings) {
          if (remTotal <= 0) break;
          const settle = roundMoney(Math.min(remTotal, e.payable_amount));
          const advPart = roundMoney(Math.min(remAdv, settle));
          const nextPaid = roundMoney(e.paid_amount + settle);
          const nextPayable = Math.max(0, roundMoney(e.payable_amount - settle));
          const nextStatus = nextPayable === 0 && e.held_amount === 0 ? 'PAID' : 'PARTIALLY_PAID';

          db.prepare(
            'UPDATE worker_earnings_ledger SET paid_amount = ?, payable_amount = ?, advance_recovery_amount = ROUND(advance_recovery_amount + ?, 2), status = ?, updated_at = ? WHERE earning_id = ?'
          ).run(nextPaid, nextPayable, advPart, nextStatus, now, e.earning_id);

          insertAlloc.run(generateId('alc'), paymentId, e.earning_id, settle - advPart, advPart);
          remTotal = roundMoney(remTotal - settle);
          remAdv = roundMoney(remAdv - advPart);
        }

        // Reduce open worker advances FIFO
        let advToReduce = recoverAdvance;
        const openAdvances = db
          .prepare("SELECT * FROM worker_advances WHERE worker_id = ? AND status != 'RECOVERED' ORDER BY created_at ASC")
          .all(workerId) as Array<{ advance_id: string; recovered_amount: number; remaining_amount: number }>;
        for (const a of openAdvances) {
          if (advToReduce <= 0) break;
          const cut = roundMoney(Math.min(advToReduce, a.remaining_amount));
          const nextRem = roundMoney(a.remaining_amount - cut);
          const nextRec = roundMoney(a.recovered_amount + cut);
          db.prepare('UPDATE worker_advances SET recovered_amount = ?, remaining_amount = ?, status = ? WHERE advance_id = ?').run(
            nextRec,
            nextRem,
            nextRem === 0 ? 'RECOVERED' : 'PARTIALLY_RECOVERED',
            a.advance_id
          );
          advToReduce = roundMoney(advToReduce - cut);
        }

        writeAudit(req, 'WORKER_PAYMENT_POSTED', 'PAYMENT', paymentId, {
          worker_id: workerId,
          cash_paid: cashAmount,
          advance_recovered: recoverAdvance,
          reference,
        });
      });

      res.status(201).json({ payment_id: paymentId, settled: totalSettled });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  // -------------------------------------------------------------------------
  // 13. LOT & WORKER PAY REPORTS & COMPANY SETTINGS
  // -------------------------------------------------------------------------
  router.get('/reports/summary', requireSession, requireCompany, (req, res) => {
    const db = req.companyDb!;
    res.json({
      reconciliation: workerPay.getReconciliationSummary(db),
      by_stage: db
        .prepare(
          `SELECT stage, COUNT(*) AS entries, SUM(qty) AS total_qty, ROUND(SUM(gross_amount), 2) AS gross_amount,
                  ROUND(SUM(held_amount), 2) AS held_amount, ROUND(SUM(payable_amount), 2) AS payable_amount,
                  ROUND(SUM(paid_amount), 2) AS paid_amount
           FROM worker_earnings_ledger WHERE status != 'REVERSED' GROUP BY stage`
        )
        .all(),
      by_product: db
        .prepare(
          `SELECT p.name AS product_name, p.sku, COUNT(*) AS entries, ROUND(SUM(e.gross_amount), 2) AS gross_amount,
                  ROUND(SUM(e.held_amount), 2) AS held_amount, ROUND(SUM(e.paid_amount), 2) AS paid_amount
           FROM worker_earnings_ledger e JOIN products p ON p.product_id = e.product_id
           WHERE e.status != 'REVERSED' GROUP BY e.product_id`
        )
        .all(),
      by_lot: db
        .prepare(
          `SELECT l.lot_id, l.lot_number, p.name AS product_name, c.name AS cutter_name, l.status,
                  l.planned_qty, l.total_pieces, l.total_dozens,
                  COALESCE((SELECT SUM(e.gross_amount) FROM worker_earnings_ledger e WHERE e.lot_id = l.lot_id AND e.status != 'REVERSED'), 0) AS gross_amount,
                  COALESCE((SELECT SUM(e.held_amount) FROM worker_earnings_ledger e WHERE e.lot_id = l.lot_id AND e.status != 'REVERSED'), 0) AS held_amount,
                  COALESCE((SELECT SUM(e.payable_amount) FROM worker_earnings_ledger e WHERE e.lot_id = l.lot_id AND e.status != 'REVERSED'), 0) AS payable_amount,
                  COALESCE((SELECT SUM(e.paid_amount) FROM worker_earnings_ledger e WHERE e.lot_id = l.lot_id AND e.status != 'REVERSED'), 0) AS paid_amount,
                  COALESCE((SELECT SUM(b.outstanding_qty) FROM packer_piece_balance b WHERE b.lot_id = l.lot_id AND b.status != 'RECONCILED'), 0) AS packer_outstanding,
                  COALESCE((SELECT SUM(MAX(0, a.qty - COALESCE(a.returned_qty, 0))) FROM alterations a WHERE a.lot_id = l.lot_id AND a.status IN ('PENDING', 'IN_STITCHING', 'PARTIALLY_RETURNED')), 0) AS pending_alteration,
                  COALESCE((SELECT SUM(d.qty) FROM defects d WHERE d.lot_id = l.lot_id), 0) AS defective_pieces
           FROM lots l
           JOIN products p ON p.product_id = l.product_id
           LEFT JOIN workers c ON c.worker_id = l.cutter_id
           ORDER BY l.created_at DESC`
        )
        .all(),
      by_worker: db
        .prepare(
          `SELECT w.worker_id, w.code, w.name, w.primary_category,
                  COALESCE((SELECT SUM(e.gross_amount) FROM worker_earnings_ledger e WHERE e.worker_id = w.worker_id AND e.status != 'REVERSED'), 0) AS total_earned,
                  COALESCE((SELECT SUM(e.held_amount) FROM worker_earnings_ledger e WHERE e.worker_id = w.worker_id AND e.status != 'REVERSED'), 0) AS total_held,
                  COALESCE((SELECT SUM(e.payable_amount) FROM worker_earnings_ledger e WHERE e.worker_id = w.worker_id AND e.status != 'REVERSED'), 0) AS total_payable,
                  COALESCE((SELECT SUM(e.paid_amount) FROM worker_earnings_ledger e WHERE e.worker_id = w.worker_id AND e.status != 'REVERSED'), 0) AS total_paid,
                  COALESCE((SELECT SUM(a.remaining_amount) FROM worker_advances a WHERE a.worker_id = w.worker_id AND a.status != 'RECOVERED'), 0) AS advance_balance,
                  COALESCE((SELECT SUM(b.outstanding_qty) FROM packer_piece_balance b WHERE b.packer_id = w.worker_id AND b.status != 'RECONCILED'), 0) AS piece_balance
           FROM workers w
           ORDER BY w.name ASC`
        )
        .all(),
      packer_balances: db
        .prepare(
          `SELECT b.*, pw.name AS packer_name, sw.name AS original_stitcher_name, l.lot_number, p.name AS product_name
           FROM packer_piece_balance b
           JOIN workers pw ON pw.worker_id = b.packer_id
           LEFT JOIN workers sw ON sw.worker_id = b.original_stitcher_id
           JOIN lots l ON l.lot_id = b.lot_id
           JOIN products p ON p.product_id = b.product_id
           ORDER BY b.created_at ASC, b.balance_id ASC`
        )
        .all(),
    });
  });

  router.get('/company/profile', requireSession, requireCompany, (req, res) => {
    const db = req.companyDb!;
    res.json({
      profile: db.prepare('SELECT * FROM company_profile WHERE id = 1').get(),
      settings: db.prepare('SELECT * FROM company_settings WHERE id = 1').get(),
    });
  });

  router.put('/company/profile', requireSession, requireCompany, requirePerm('manageCompanyProfile'), (req, res) => {
    try {
      const db = req.companyDb!;
      const now = new Date().toISOString();
      const displayName = String(req.body?.display_name ?? '').trim();
      const legalName = String(req.body?.legal_name ?? '').trim();
      if (!displayName || !legalName) throw new Error('Legal name and display name are required');
      db.prepare(
        `UPDATE company_profile
         SET legal_name = ?, display_name = ?, phone = ?, email = ?, city = ?, state = ?,
             address = ?, updated_at = ?
         WHERE id = 1`
      ).run(
        legalName,
        displayName,
        String(req.body?.phone ?? ''),
        String(req.body?.email ?? ''),
        String(req.body?.city ?? ''),
        String(req.body?.state ?? ''),
        String(req.body?.address ?? ''),
        now
      );
      installDb.db
        .prepare('UPDATE company_directory SET company_name = ?, display_name = ?, location = ?, updated_at = ? WHERE company_id = ?')
        .run(
          legalName,
          displayName,
          [req.body?.city, req.body?.state].filter(Boolean).join(', ') || 'India',
          now,
          req.activeCompany!.company_id
        );
      writeAudit(req, 'COMPANY_PROFILE_UPDATED', 'COMPANY', req.activeCompany!.company_id, { displayName });
      res.json({ saved: true, session: installDb.buildSessionContext(req.nexusSession!.session_id) });
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  // -------------------------------------------------------------------------
  // 14. BACKUPS, AUDIT & SECURITY EVENTS
  // -------------------------------------------------------------------------
  router.get('/backups', requireSession, requireCompany, (req, res) => {
    res.json({
      company_backups: installDb.listBackups(req.activeCompany!.company_id),
      all_backups: req.nexusSession!.user.is_installation_owner ? installDb.listBackups() : [],
    });
  });

  router.post('/backups/company', requireSession, requireCompany, requirePerm('manageBackups'), (req, res) => {
    try {
      const passphrase = typeof req.body?.passphrase === 'string' ? req.body.passphrase : undefined;
      const result = backupEngine.createCompanyBackup(
        req.activeCompany!.company_id,
        req.nexusSession!.user.global_user_id,
        passphrase
      );
      res.status(201).json(result);
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  router.post('/backups/full', requireSession, requireCompany, requirePerm('manageBackups'), (req, res) => {
    try {
      if (!req.nexusSession!.user.is_installation_owner) {
        res.status(403).json({ error: 'Only the Nexus Installation Owner can create a full installation backup' });
        return;
      }
      const passphrase = typeof req.body?.passphrase === 'string' ? req.body.passphrase : undefined;
      const result = backupEngine.createFullInstallationBackup(req.nexusSession!.user.global_user_id, passphrase);
      res.status(201).json(result);
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  router.post('/backups/:backupId/restore', requireSession, requireCompany, requirePerm('manageBackups'), (req, res) => {
    try {
      const passphrase = typeof req.body?.passphrase === 'string' ? req.body.passphrase : undefined;
      const result = backupEngine.restoreCompanyBackup(
        req.params.backupId,
        req.activeCompany!.company_id,
        req.nexusSession!.user.global_user_id,
        passphrase
      );
      res.json(result);
    } catch (err) {
      handleError(res, err, 400);
    }
  });

  router.get('/audit', requireSession, requireCompany, requirePerm('viewAudit'), (req, res) => {
    res.json({
      company_audit: req.companyDb!.prepare('SELECT * FROM company_audit_log ORDER BY created_at DESC LIMIT 100').all(),
      security_events: req.nexusSession!.user.is_installation_owner ? installDb.listSecurityEvents(100) : [],
    });
  });

  return router;
}
