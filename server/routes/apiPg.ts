import crypto from 'node:crypto';
import Decimal from 'decimal.js';
import express, { type NextFunction, type Request, type Response } from 'express';
import { and, asc, desc, eq, ilike, inArray, ne, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../src/db/index.ts';
import {
  alterations,
  backupRecords,
  brands,
  companies,
  companyAuditLogs,
  companyMemberships,
  defectPenaltyRules,
  defects,
  holdRuleOverrides,
  idempotencyKeys,
  lots,
  packerPieceBalances,
  packerReconciliations,
  packingSplitEntries,
  productGroupStageRates,
  productGroups,
  productRates,
  productTypes,
  productionEntries,
  products,
  reasonMasters,
  securityEvents,
  sizeGroups,
  userPreferences,
  users,
  workerAdvances,
  workerEarningsLedger,
  workerLotHolds,
  workerPaymentAllocations,
  workerPayments,
  workers,
} from '../../src/db/schema.ts';
import { buildSessionContextForUser, defaultPermissionsForRole, getOrCreateUser } from '../../src/db/users.ts';
import { genId, recalculateWorkerHolds, resolveEffectiveHoldPolicy, computeHoldBreakdown } from '../../src/lib/wlo/holds.ts';
import {
  STAGE_CATEGORY_MAP,
  buildLotSnapshot,
  calculateStageWage,
  computeCappedPenaltyDeduction,
  dec,
  evaluateStageFlowWarnings,
  getProductOrderedSizes,
  resolveBaseStageRateFromSnapshot,
  resolveEffectiveStageRate,
  resolveRateFromLotSnapshot,
  round2,
  round4,
  str2,
  str4,
} from '../../src/lib/wlo/rates.ts';
import {
  buildReportCsv,
  getAdvancesExposureReport,
  getFinancialHoldsReport,
  getLabourVarianceReport,
  getLotWipReport,
  getPackingQualityReport,
  getReconciliationMetrics,
  getReportsSummary,
  getWorkerStatementReport,
  type ReportFilter,
} from '../../src/lib/wlo/reports.ts';
import { seedInitialCloudSqlIfEmpty } from '../../src/lib/wlo/seed.ts';
import { SettlementValidationError, planWorkerPaymentSettlement } from '../../src/lib/wlo/settlement.ts';
import { isOfflineMode } from '../config.ts';
import { createRequireAuth, type AuthRequest, type TokenVerifier } from '../../src/middleware/auth.ts';
import type { CompanyPermissions, CompanyRole, ProductionStage, ProductWorkflow, RateBasis, RatePricingMode, WorkerCategory } from '../../src/types.ts';

interface PgReq extends AuthRequest {
  dbUser?: typeof users.$inferSelect;
  activeCompanyId?: string;
  activeMembership?: typeof companyMemberships.$inferSelect;
  activeCompanyRow?: typeof companies.$inferSelect;
  permissions?: CompanyPermissions;
}

export interface PgRouterOptions {
  verifyToken?: TokenVerifier;
  skipInitialSeed?: boolean;
}

function asyncRoute(fn: (req: PgReq, res: Response, next: NextFunction) => Promise<unknown>) {
  return (req: PgReq, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

function normalizeWorkflow(rawWf: unknown, printingFallback = true): ProductWorkflow {
  const obj = rawWf && typeof rawWf === 'object' ? (rawWf as Partial<Record<ProductionStage, unknown>>) : {};
  return {
    CUTTING: true,
    PRINTING: obj.PRINTING !== undefined ? Boolean(obj.PRINTING) : printingFallback,
    STITCHING: true,
    PACKING: true,
  };
}

function serializeCompanySettings(c: typeof companies.$inferSelect) {
  return {
    base_currency: c.baseCurrency,
    decimal_precision: c.decimalPrecision,
    date_format: c.dateFormat,
    lot_prefix: c.lotPrefix,
    next_lot_seq: c.nextLotSeq,
    cutter_range_mode: c.cutterRangeMode,
    require_stage_confirmation: c.requireStageConfirmation,
    packing_split_strict: c.packingSplitStrict,
    partial_return_enabled: c.partialReturnEnabled,
    reinspection_required: c.reinspectionRequired,
    per_piece_hold_enabled: c.perPieceHoldEnabled,
    per_lot_hold_enabled: c.perLotHoldEnabled,
    hold_effective_date: c.holdEffectiveDate,
    default_per_piece_hold: Number(c.defaultPerPieceHold),
    default_per_lot_hold_pct: Number(c.defaultPerLotHoldPct),
    allow_partial_payments: c.allowPartialPayments,
    auto_advance_recovery: c.autoAdvanceRecovery,
    max_advance_recovery_pct: Number(c.maxAdvanceRecoveryPct),
    payment_modes: c.paymentModes,
  };
}

function hasSupervisorPrivilege(
  req: PgReq,
  specificFlag?: 'overrideAdvanceRecoveryCap' | 'overrideWorkflowWarnings' | 'reverseEntries'
): boolean {
  const memberRole = String(req.activeMembership?.role ?? '').toUpperCase();
  const isOwner = req.activeCompanyRow?.ownerUserId === req.dbUser?.id || Boolean(req.dbUser?.isInstallationOwner);
  const permsRecord = req.permissions as Record<string, boolean> | undefined;
  return (
    isOwner ||
    memberRole === 'OWNER' ||
    memberRole === 'ADMIN' ||
    Boolean(req.permissions?.manualReleaseHolds) ||
    (specificFlag ? Boolean(permsRecord?.[specificFlag]) : false)
  );
}

function readIdempotencyKey(req: PgReq): string {
  const headerKey = req.headers['idempotency-key'];
  const raw = typeof headerKey === 'string' ? headerKey : typeof req.body?.idempotency_key === 'string' ? req.body.idempotency_key : '';
  return raw.trim().slice(0, 128);
}

async function lookupIdempotency(cid: string, endpoint: string, key: string) {
  if (!key) return null;
  const [hit] = await db
    .select()
    .from(idempotencyKeys)
    .where(and(eq(idempotencyKeys.companyId, cid), eq(idempotencyKeys.endpoint, endpoint), eq(idempotencyKeys.key, key)));
  return hit ?? null;
}

async function storeIdempotency(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  cid: string,
  endpoint: string,
  key: string,
  status: number,
  body: Record<string, unknown>
) {
  if (!key) return;
  await tx
    .insert(idempotencyKeys)
    .values({
      id: genId('idp'),
      companyId: cid,
      endpoint,
      key,
      responseStatus: status,
      responseBody: body,
    })
    .onConflictDoNothing();
}

async function logAudit(
  companyId: string,
  actorUserId: number | null,
  action: string,
  entityType: string,
  entityId: string,
  details: Record<string, unknown> = {}
) {
  await db.insert(companyAuditLogs).values({
    id: genId('aud'),
    companyId,
    actorUserId,
    action,
    entityType,
    entityId,
    details,
  });
}

async function logSecurityEvent(
  eventType: string,
  outcome: 'ALLOWED' | 'DENIED' | 'INFO' | 'WARNING',
  message: string,
  actorUserId: number | null = null,
  companyId: string | null = null
) {
  await db.insert(securityEvents).values({
    id: genId('sec'),
    eventType,
    actorUserId,
    companyId,
    outcome,
    message,
  });
}

export function createPgApiRouter(options: PgRouterOptions = {}): express.Router {
  const router = express.Router();
  const requireAuth = createRequireAuth(options.verifyToken);

  router.get('/health', (_req, res) => {
    const offline = isOfflineMode();
    res.json({
      ok: true,
      offline,
      engine: offline ? 'Nexus WLO Offline (PGlite + Local Operator)' : 'Nexus WLO Cloud SQL + Firebase',
      timestamp: new Date().toISOString(),
    });
  });

  // Strict scope lock: reject stripped legacy ERP modules with 404
  router.use(
    ['/parties', '/customers', '/suppliers', '/raw-materials', '/inventory', '/invoices', '/journals', '/gst'],
    (_req, res) => {
      res.status(404).json({
        error: 'Endpoint permanently removed under Lot Management + Worker Pay scope lock',
        code: 'OUT_OF_SCOPE',
      });
    }
  );

  // Attach DB user from Firebase ID token on all authenticated routes
  const attachDbUser = asyncRoute(async (req, _res, next) => {
    const fb = req.firebaseUser!;
    const dbUser = await getOrCreateUser(
      fb.uid,
      fb.email || `${fb.uid}@nexus.local`,
      typeof fb.name === 'string' ? fb.name : undefined
    );
    req.dbUser = dbUser;
    if (!options.skipInitialSeed) {
      await seedInitialCloudSqlIfEmpty(dbUser.id);
    }
    next();
  });

  const requireCompany = asyncRoute(async (req, res, next) => {
    const dbUser = req.dbUser!;
    const headerCompanyId = req.header('x-company-id') || (typeof req.query.company_id === 'string' ? req.query.company_id : undefined);
    const [pref] = await db.select().from(userPreferences).where(eq(userPreferences.userId, dbUser.id));
    let targetCompanyId = headerCompanyId || pref?.activeCompanyId || null;

    if (!targetCompanyId) {
      const firstActive = await db
        .select({ comp: companies })
        .from(companyMemberships)
        .innerJoin(companies, eq(companyMemberships.companyId, companies.id))
        .where(
          and(
            eq(companyMemberships.userId, dbUser.id),
            eq(companyMemberships.status, 'ACTIVE'),
            eq(companies.status, 'ACTIVE')
          )
        )
        .orderBy(asc(companies.createdAt));
      targetCompanyId = firstActive[0]?.comp.id ?? null;
    }

    if (!targetCompanyId) {
      return res.status(403).json({
        error: 'No active authorized company selected for user',
        code: 'NO_ACTIVE_COMPANY',
      });
    }

    const [row] = await db
      .select({ membership: companyMemberships, company: companies })
      .from(companyMemberships)
      .innerJoin(companies, eq(companyMemberships.companyId, companies.id))
      .where(
        and(
          eq(companyMemberships.userId, dbUser.id),
          eq(companyMemberships.companyId, targetCompanyId),
          eq(companyMemberships.status, 'ACTIVE')
        )
      );

    if (!row || row.company.status !== 'ACTIVE') {
      await logSecurityEvent(
        'CROSS_TENANT_ACCESS_BLOCKED',
        'DENIED',
        `User ${dbUser.email} denied access to company ${targetCompanyId}`,
        dbUser.id,
        targetCompanyId
      );
      return res.status(403).json({
        error: 'Unauthorized company access or company is archived',
        code: 'FORBIDDEN_COMPANY',
      });
    }

    req.activeCompanyId = row.company.id;
    req.activeCompanyRow = row.company;
    req.activeMembership = row.membership;
    const role = (row.membership.role === 'ADMIN' ? 'ADMIN' : 'STAFF') as CompanyRole;
    req.permissions = {
      ...defaultPermissionsForRole(role),
      ...(row.membership.permissions as Partial<CompanyPermissions>),
    };
    next();
  });

  const requirePerm = (perm: keyof CompanyPermissions) => (req: PgReq, res: Response, next: NextFunction) => {
    if (!req.permissions?.[perm]) {
      return res.status(403).json({
        error: `Permission denied: requires ${perm}`,
        code: 'PERMISSION_DENIED',
      });
    }
    next();
  };

  // =========================================================================
  // 1. AUTHENTICATION & SESSION
  // =========================================================================
  router.post(
    '/session/connect',
    requireAuth,
    attachDbUser,
    asyncRoute(async (req, res) => {
      const requestedCompanyId = typeof req.body?.company_id === 'string' ? req.body.company_id : null;
      const session = await buildSessionContextForUser(req.dbUser!.id, requestedCompanyId);
      const authHeader = req.headers.authorization || '';
      const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      res.json({ token, session });
    })
  );

  router.get(
    '/session',
    requireAuth,
    attachDbUser,
    asyncRoute(async (req, res) => {
      const session = await buildSessionContextForUser(req.dbUser!.id);
      res.json({ session });
    })
  );

  router.post(
    '/session/switch-company',
    requireAuth,
    attachDbUser,
    asyncRoute(async (req, res) => {
      const companyId = String(req.body?.company_id || '').trim();
      if (!companyId) return res.status(400).json({ error: 'company_id is required' });

      const [row] = await db
        .select({ membership: companyMemberships, company: companies })
        .from(companyMemberships)
        .innerJoin(companies, eq(companyMemberships.companyId, companies.id))
        .where(
          and(
            eq(companyMemberships.userId, req.dbUser!.id),
            eq(companyMemberships.companyId, companyId),
            eq(companyMemberships.status, 'ACTIVE'),
            eq(companies.status, 'ACTIVE')
          )
        );

      if (!row) {
        return res.status(403).json({ error: 'Access denied to target company', code: 'FORBIDDEN_COMPANY' });
      }

      await db
        .update(companyMemberships)
        .set({ lastAccessedAt: new Date() })
        .where(eq(companyMemberships.id, row.membership.id));

      const session = await buildSessionContextForUser(req.dbUser!.id, companyId);
      res.json({ active_company: session.active_company, session });
    })
  );

  router.get(
    '/installation/users',
    requireAuth,
    attachDbUser,
    asyncRoute(async (_req, res) => {
      const rows = await db.select().from(users).orderBy(asc(users.createdAt));
      res.json({
        users: rows.map((u) => ({
          global_user_id: String(u.id),
          username: u.email.split('@')[0] || u.uid.slice(0, 12),
          full_name: u.fullName,
          email: u.email,
          account_status: 'ACTIVE',
          is_installation_owner: u.isInstallationOwner ? 1 : 0,
          created_at: u.createdAt.toISOString(),
          last_active_at: u.lastActiveAt ? u.lastActiveAt.toISOString() : null,
        })),
      });
    })
  );

  // =========================================================================
  // 2. COMPANIES & MEMBERSHIPS
  // =========================================================================
  router.get(
    '/companies',
    requireAuth,
    attachDbUser,
    asyncRoute(async (req, res) => {
      const session = await buildSessionContextForUser(req.dbUser!.id);
      res.json({ companies: session.authorized_companies, archived: session.archived_companies });
    })
  );

  router.post(
    '/companies',
    requireAuth,
    attachDbUser,
    asyncRoute(async (req, res) => {
      const parsed = z
        .object({
          display_name: z.string().min(2),
          legal_name: z.string().min(2).optional(),
          short_code: z.string().min(2).max(12).optional(),
          business_type: z.string().optional(),
          city: z.string().optional(),
          state: z.string().optional(),
          country: z.string().optional(),
          phone: z.string().optional(),
          email: z.string().optional(),
          address: z.string().optional(),
          lot_prefix: z.string().optional(),
          cutter_range_mode: z.enum(['STRICT', 'WARN']).optional(),
          per_piece_hold_enabled: z.boolean().optional(),
          per_lot_hold_enabled: z.boolean().optional(),
          max_advance_recovery_pct: z.number().min(0).max(100).optional(),
          switch_immediately: z.boolean().optional(),
        })
        .parse(req.body);

      const companyId = genId('comp');
      const shortCode = (parsed.short_code || parsed.display_name.slice(0, 4)).toUpperCase().replace(/[^A-Z0-9]/g, '') || 'CO';
      await db.transaction(async (tx) => {
        await tx.insert(companies).values({
          id: companyId,
          name: parsed.display_name.trim(),
          legalName: (parsed.legal_name || parsed.display_name).trim(),
          shortCode,
          businessType: parsed.business_type || 'Garment Manufacturing',
          city: parsed.city || 'Surat',
          state: parsed.state || 'Gujarat',
          country: parsed.country || 'India',
          phone: parsed.phone || '',
          email: parsed.email || '',
          address: parsed.address || '',
          ownerUserId: req.dbUser!.id,
          lotPrefix: parsed.lot_prefix || shortCode,
          cutterRangeMode: parsed.cutter_range_mode ?? 'WARN',
          perPieceHoldEnabled: parsed.per_piece_hold_enabled ?? true,
          perLotHoldEnabled: parsed.per_lot_hold_enabled ?? false,
          maxAdvanceRecoveryPct: str2(parsed.max_advance_recovery_pct ?? 50),
          status: 'ACTIVE',
        });
        await tx.insert(companyMemberships).values({
          id: genId('mem'),
          userId: req.dbUser!.id,
          companyId,
          role: 'ADMIN',
          status: 'ACTIVE',
          permissions: defaultPermissionsForRole('ADMIN'),
          lastAccessedAt: new Date(),
        });
      });

      const session = await buildSessionContextForUser(
        req.dbUser!.id,
        parsed.switch_immediately !== false ? companyId : undefined
      );
      res.status(201).json({ company_id: companyId, session });
    })
  );

  router.post(
    '/companies/:companyId/archive',
    requireAuth,
    attachDbUser,
    asyncRoute(async (req, res) => {
      const { companyId } = req.params;
      const [mem] = await db
        .select()
        .from(companyMemberships)
        .where(and(eq(companyMemberships.userId, req.dbUser!.id), eq(companyMemberships.companyId, companyId)));
      if (!mem || mem.role !== 'ADMIN') return res.status(403).json({ error: 'Only company Admin can archive' });

      await db.update(companies).set({ status: 'ARCHIVED', archivedAt: new Date() }).where(eq(companies.id, companyId));
      const session = await buildSessionContextForUser(req.dbUser!.id);
      res.json({ session });
    })
  );

  router.post(
    '/companies/:companyId/restore',
    requireAuth,
    attachDbUser,
    asyncRoute(async (req, res) => {
      const { companyId } = req.params;
      const [mem] = await db
        .select()
        .from(companyMemberships)
        .where(and(eq(companyMemberships.userId, req.dbUser!.id), eq(companyMemberships.companyId, companyId)));
      if (!mem || mem.role !== 'ADMIN') return res.status(403).json({ error: 'Only company Admin can restore' });

      await db.update(companies).set({ status: 'ACTIVE', archivedAt: null }).where(eq(companies.id, companyId));
      const session = await buildSessionContextForUser(req.dbUser!.id, companyId);
      res.json({ session });
    })
  );

  router.delete(
    '/companies/:companyId',
    requireAuth,
    attachDbUser,
    asyncRoute(async (req, res) => {
      const { companyId } = req.params;
      const [comp] = await db.select().from(companies).where(eq(companies.id, companyId));
      if (!comp) return res.status(404).json({ error: 'Company not found' });
      if (comp.ownerUserId !== req.dbUser!.id && !req.dbUser!.isInstallationOwner) {
        return res.status(403).json({ error: 'Only owner can delete company' });
      }
      await db.delete(companies).where(eq(companies.id, companyId));
      const session = await buildSessionContextForUser(req.dbUser!.id);
      res.json({ deleted: true, session });
    })
  );

  router.get(
    '/company/profile',
    requireAuth,
    attachDbUser,
    requireCompany,
    asyncRoute(async (req, res) => {
      const c = req.activeCompanyRow!;
      res.json({
        profile: {
          legal_name: c.legalName,
          display_name: c.name,
          short_code: c.shortCode,
          phone: c.phone,
          email: c.email,
          city: c.city,
          state: c.state,
          address: c.address,
        },
      });
    })
  );

  router.put(
    '/company/profile',
    requireAuth,
    attachDbUser,
    requireCompany,
    requirePerm('manageCompanyProfile'),
    asyncRoute(async (req, res) => {
      const c = req.activeCompanyRow!;
      const body = req.body || {};
      await db
        .update(companies)
        .set({
          legalName: typeof body.legal_name === 'string' && body.legal_name.trim() ? body.legal_name.trim() : c.legalName,
          name: typeof body.display_name === 'string' && body.display_name.trim() ? body.display_name.trim() : c.name,
          phone: typeof body.phone === 'string' ? body.phone : c.phone,
          email: typeof body.email === 'string' ? body.email : c.email,
          city: typeof body.city === 'string' ? body.city : c.city,
          state: typeof body.state === 'string' ? body.state : c.state,
          address: typeof body.address === 'string' ? body.address : c.address,
          updatedAt: new Date(),
        })
        .where(eq(companies.id, c.id));
      await logAudit(c.id, req.dbUser!.id, 'UPDATE_PROFILE', 'COMPANY', c.id, body);
      const session = await buildSessionContextForUser(req.dbUser!.id, c.id);
      res.json({ updated: true, session });
    })
  );

  router.get(
    '/company/members',
    requireAuth,
    attachDbUser,
    requireCompany,
    asyncRoute(async (req, res) => {
      const rows = await db
        .select({ mem: companyMemberships, usr: users })
        .from(companyMemberships)
        .innerJoin(users, eq(companyMemberships.userId, users.id))
        .where(eq(companyMemberships.companyId, req.activeCompanyId!))
        .orderBy(asc(companyMemberships.createdAt));

      res.json({
        members: rows.map((r) => ({
          membership_id: r.mem.id,
          global_user_id: String(r.usr.id),
          username: r.usr.email.split('@')[0],
          full_name: r.usr.fullName,
          email: r.usr.email,
          role: r.mem.role,
          membership_status: r.mem.status,
          is_owner: r.usr.id === req.activeCompanyRow!.ownerUserId,
          last_accessed_at: r.mem.lastAccessedAt ? r.mem.lastAccessedAt.toISOString() : null,
          created_at: r.mem.createdAt.toISOString(),
        })),
      });
    })
  );

  router.post(
    '/company/members/add-existing',
    requireAuth,
    attachDbUser,
    requireCompany,
    requirePerm('manageUsers'),
    asyncRoute(async (req, res) => {
      const userId = Number(req.body?.global_user_id);
      const role = (req.body?.role === 'ADMIN' ? 'ADMIN' : 'STAFF') as CompanyRole;
      if (!Number.isFinite(userId)) return res.status(400).json({ error: 'Valid global_user_id required' });
      await db
        .insert(companyMemberships)
        .values({
          id: genId('mem'),
          userId,
          companyId: req.activeCompanyId!,
          role,
          status: 'ACTIVE',
          permissions: defaultPermissionsForRole(role),
        })
        .onConflictDoUpdate({
          target: [companyMemberships.userId, companyMemberships.companyId],
          set: { role, status: 'ACTIVE', permissions: defaultPermissionsForRole(role) },
        });
      res.status(201).json({ added: true });
    })
  );

  router.post(
    '/company/members/create-user',
    requireAuth,
    attachDbUser,
    requireCompany,
    requirePerm('manageUsers'),
    asyncRoute(async (req, res) => {
      const fullName = String(req.body?.full_name || '').trim();
      const email = String(req.body?.email || '').trim();
      const role = (req.body?.role === 'ADMIN' ? 'ADMIN' : 'STAFF') as CompanyRole;
      if (!email) return res.status(400).json({ error: 'Email is required for Firebase workspace user invite' });

      const [existing] = await db.select().from(users).where(eq(users.email, email));
      const userRow =
        existing ??
        (
          await db
            .insert(users)
            .values({ uid: `invited_${crypto.randomUUID().slice(0, 12)}`, email, fullName: fullName || email.split('@')[0] })
            .returning()
        )[0];

      await db
        .insert(companyMemberships)
        .values({
          id: genId('mem'),
          userId: userRow.id,
          companyId: req.activeCompanyId!,
          role,
          status: 'ACTIVE',
          permissions: defaultPermissionsForRole(role),
        })
        .onConflictDoNothing();
      res.status(201).json({ created: true, global_user_id: String(userRow.id) });
    })
  );

  router.patch(
    '/company/members/:globalUserId',
    requireAuth,
    attachDbUser,
    requireCompany,
    requirePerm('manageUsers'),
    asyncRoute(async (req, res) => {
      const targetId = Number(req.params.globalUserId);
      const role = (req.body?.role === 'ADMIN' ? 'ADMIN' : 'STAFF') as CompanyRole;
      const status = req.body?.membership_status === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE';
      await db
        .update(companyMemberships)
        .set({ role, status, permissions: defaultPermissionsForRole(role) })
        .where(and(eq(companyMemberships.companyId, req.activeCompanyId!), eq(companyMemberships.userId, targetId)));
      res.json({ updated: true });
    })
  );

  router.delete(
    '/company/members/:globalUserId',
    requireAuth,
    attachDbUser,
    requireCompany,
    requirePerm('manageUsers'),
    asyncRoute(async (req, res) => {
      const targetId = Number(req.params.globalUserId);
      if (targetId === req.activeCompanyRow!.ownerUserId) {
        return res.status(400).json({ error: 'Cannot remove company owner' });
      }
      await db
        .delete(companyMemberships)
        .where(and(eq(companyMemberships.companyId, req.activeCompanyId!), eq(companyMemberships.userId, targetId)));
      res.json({ removed: true });
    })
  );

  // =========================================================================
  // 3. DASHBOARD & GLOBAL SEARCH
  // =========================================================================
  router.get(
    '/dashboard',
    requireAuth,
    attachDbUser,
    requireCompany,
    asyncRoute(async (req, res) => {
      const cid = req.activeCompanyId!;
      const [recon, lotRows, prodRows, workerRows, altRows, balRows, ledgerRows] = await Promise.all([
        getReconciliationMetrics(cid),
        db.select().from(lots).where(eq(lots.companyId, cid)).orderBy(desc(lots.createdAt)),
        db.select().from(products).where(eq(products.companyId, cid)),
        db.select().from(workers).where(eq(workers.companyId, cid)),
        db.select().from(alterations).where(eq(alterations.companyId, cid)),
        db.select().from(packerPieceBalances).where(and(eq(packerPieceBalances.companyId, cid), ne(packerPieceBalances.status, 'RECONCILED'))),
        db.select().from(workerEarningsLedger).where(and(eq(workerEarningsLedger.companyId, cid), ne(workerEarningsLedger.status, 'REVERSED'))),
      ]);

      const prodMap = new Map(prodRows.map((p) => [p.id, p]));
      const workerMap = new Map(workerRows.map((w) => [w.id, w]));

      const activeLots = lotRows.filter((l) => l.status === 'PLANNED' || l.status === 'IN_PROGRESS').length;
      const pendingAlt = altRows
        .filter((a) => a.status !== 'CORRECTED_RETURNED')
        .reduce((acc, a) => acc + Math.max(0, a.qty - a.returnedQty), 0);

      const recentLots = lotRows.slice(0, 8).map((l) => ({
        lot_id: l.id,
        lot_number: l.lotNumber,
        product_name: prodMap.get(l.productId)?.name || '',
        cutter_name: l.cutterId ? workerMap.get(l.cutterId)?.name || null : null,
        status: l.status,
        planned_qty: l.plannedQty,
        total_pieces: l.totalPieces,
        total_dozens: Number(l.totalDozens),
        created_at: l.createdAt.toISOString(),
        packer_outstanding: balRows.filter((b) => b.lotId === l.id).reduce((a, b) => a + b.outstandingQty, 0),
        held_amount: round2(
          ledgerRows.filter((e) => e.lotId === l.id).reduce((a, e) => a.plus(dec(e.heldAmount)), new Decimal(0))
        ),
      }));

      const notifications: Array<{
        id: string;
        level: 'critical' | 'warning' | 'info';
        title: string;
        detail: string;
        target_view?: string;
        target_sub_tab?: string;
        count?: number;
      }> = [];
      if (recon.invariants.non_packer_piece_balances > 0 || recon.invariants.non_stitcher_alterations > 0) {
        notifications.push({
          id: 'notif_invariant',
          level: 'critical',
          title: 'Ledger invariant check required',
          detail: `${recon.invariants.non_packer_piece_balances} non-packer balance(s) · ${recon.invariants.non_stitcher_alterations} alteration mismatch(es).`,
          target_view: 'reports',
          count: recon.invariants.non_packer_piece_balances + recon.invariants.non_stitcher_alterations,
        });
      }
      if (pendingAlt > 0) {
        notifications.push({
          id: 'notif_alt',
          level: 'warning',
          title: `${pendingAlt} piece(s) pending alteration`,
          detail: 'Assign an eligible Stitching worker in the Alteration queue.',
          target_view: 'alteration',
          count: pendingAlt,
        });
      }
      if (recon.total_held > 0) {
        notifications.push({
          id: 'notif_holds',
          level: 'warning',
          title: `₹${round2(recon.total_held).toLocaleString('en-IN')} held across ${recon.workers_with_holds} worker(s)`,
          detail: 'Clear linked alterations or reconcile packer balances to release holds.',
          target_view: 'worker-pay',
          target_sub_tab: 'holds',
          count: recon.workers_with_holds,
        });
      }
      if (recon.packer_outstanding_pieces > 0) {
        notifications.push({
          id: 'notif_packer',
          level: 'info',
          title: `${recon.packer_outstanding_pieces} piece(s) held by Packers`,
          detail: 'Reconcile via FIFO to release linked per-piece financial holds.',
          target_view: 'packer-balance',
          count: recon.packer_outstanding_pieces,
        });
      }
      if (recon.total_payable > 0) {
        notifications.push({
          id: 'notif_payable',
          level: 'info',
          title: `₹${round2(recon.total_payable).toLocaleString('en-IN')} ready for payroll settlement`,
          detail: 'Review payable worker balances and settle via Payroll.',
          target_view: 'payroll',
        });
      }
      if (recon.total_advances_outstanding > recon.total_payable && recon.total_advances_outstanding > 0) {
        notifications.push({
          id: 'notif_advances',
          level: 'warning',
          title: 'Open advances exceed payable earnings',
          detail: `₹${round2(recon.total_advances_outstanding).toLocaleString('en-IN')} unrecovered vs ₹${round2(recon.total_payable).toLocaleString('en-IN')} payable.`,
          target_view: 'payroll',
        });
      }

      const c = req.activeCompanyRow!;
      res.json({
        company: (await buildSessionContextForUser(req.dbUser!.id, cid)).active_company,
        metrics: {
          ...recon,
          active_lots: activeLots,
          total_lots: lotRows.length,
          products_count: prodRows.filter((p) => p.active).length,
          workers_count: workerRows.filter((w) => w.active).length,
          pending_alteration_pieces: pendingAlt,
        },
        hold_settings: {
          per_piece_hold_enabled: c.perPieceHoldEnabled ? 1 : 0,
          per_lot_hold_enabled: c.perLotHoldEnabled ? 1 : 0,
          hold_effective_date: c.holdEffectiveDate,
        },
        recent_lots: recentLots,
        notifications,
      });
    })
  );

  router.get(
    '/search',
    requireAuth,
    attachDbUser,
    requireCompany,
    asyncRoute(async (req, res) => {
      const cid = req.activeCompanyId!;
      const raw = String(req.query.q ?? '').trim();
      const q = `%${raw}%`;
      const [prods, wrks, lts] = await Promise.all([
        db
          .select({ product_id: products.id, sku: products.sku, product_code: products.productCode, name: products.name })
          .from(products)
          .where(and(eq(products.companyId, cid), or(ilike(products.name, q), ilike(products.sku, q), ilike(products.productCode, q))))
          .limit(6),
        db
          .select({ worker_id: workers.id, code: workers.code, name: workers.name, primary_category: workers.primaryCategory })
          .from(workers)
          .where(and(eq(workers.companyId, cid), or(ilike(workers.name, q), ilike(workers.code, q))))
          .limit(6),
        db
          .select({ lot_id: lots.id, lot_number: lots.lotNumber, status: lots.status })
          .from(lots)
          .where(and(eq(lots.companyId, cid), ilike(lots.lotNumber, q)))
          .limit(6),
      ]);
      res.json({ products: prods, workers: wrks, lots: lts });
    })
  );

  // =========================================================================
  // 4. MASTERS: PRODUCT GROUPS, TYPES, BRANDS, SIZE GROUPS, REASONS, DEFECT RULES
  // =========================================================================
  async function serializeProductGroups(cid: string) {
    const [grpRows, rateRows, prodRows, sgRows] = await Promise.all([
      db.select().from(productGroups).where(eq(productGroups.companyId, cid)).orderBy(asc(productGroups.name)),
      db.select().from(productGroupStageRates).where(and(eq(productGroupStageRates.companyId, cid), eq(productGroupStageRates.active, true))),
      db.select().from(products).where(eq(products.companyId, cid)),
      db.select().from(sizeGroups).where(eq(sizeGroups.companyId, cid)),
    ]);
    const sgMap = new Map(sgRows.map((s) => [s.id, s]));
    return grpRows.map((g) => ({
      product_group_id: g.id,
      code: g.code,
      name: g.name,
      description: g.description,
      default_size_group_id: g.defaultSizeGroupId,
      default_size_group_name: g.defaultSizeGroupId ? sgMap.get(g.defaultSizeGroupId)?.name || null : null,
      default_workflow: g.defaultWorkflow,
      default_alteration_hold_enabled: g.defaultAltHoldEnabled ? 1 : 0,
      default_alteration_hold_qty_cap: g.defaultAltHoldQtyCap,
      active: g.active ? 1 : 0,
      product_count: prodRows.filter((p) => p.productGroupId === g.id).length,
      rates: rateRows
        .filter((r) => r.productGroupId === g.id)
        .map((r) => ({
          group_rate_id: r.id,
          product_group_id: r.productGroupId,
          stage: r.stage,
          worker_category: r.workerCategory,
          rate_basis: r.rateBasis,
          rate: Number(r.rate),
          alteration_rate: Number(r.alterationRate),
          effective_from: r.effectiveFrom,
          version: r.version,
        })),
    }));
  }

  router.get(
    '/product-groups',
    requireAuth,
    attachDbUser,
    requireCompany,
    asyncRoute(async (req, res) => {
      const list = await serializeProductGroups(req.activeCompanyId!);
      res.json({ product_groups: list, groups: list });
    })
  );

  router.get(
    '/product-groups/:id',
    requireAuth,
    attachDbUser,
    requireCompany,
    asyncRoute(async (req, res) => {
      const groups = await serializeProductGroups(req.activeCompanyId!);
      const found = groups.find((g) => g.product_group_id === req.params.id);
      if (!found) return res.status(404).json({ error: 'Product group not found' });
      res.json({ group: found, product_group: found });
    })
  );

  router.post(
    '/product-groups/:id/rate-impact-preview',
    requireAuth,
    attachDbUser,
    requireCompany,
    requirePerm('manageProducts'),
    asyncRoute(async (req, res) => {
      const cid = req.activeCompanyId!;
      const groupId = req.params.id;
      const incomingRates: Array<{ stage: ProductionStage; rate: number; rate_basis: RateBasis; alteration_rate?: number }> = Array.isArray(req.body?.rates)
        ? req.body.rates
        : req.body?.stage
          ? [{ stage: req.body.stage, rate: Number(req.body.rate || 0), rate_basis: req.body.rate_basis || 'PER_DOZEN' }]
          : [];

      const [grp] = await db.select().from(productGroups).where(and(eq(productGroups.companyId, cid), eq(productGroups.id, groupId)));
      if (!grp) return res.status(404).json({ error: 'Product group not found' });

      const groupProds = await db.select().from(products).where(and(eq(products.companyId, cid), eq(products.productGroupId, groupId)));
      const allProdRates = await db.select().from(productRates).where(and(eq(productRates.companyId, cid), eq(productRates.active, true)));
      const activeGroupRates = await db
        .select()
        .from(productGroupStageRates)
        .where(and(eq(productGroupStageRates.companyId, cid), eq(productGroupStageRates.productGroupId, groupId), eq(productGroupStageRates.active, true)));
      const groupLotRows = await db.select().from(lots).where(eq(lots.companyId, cid));
      const prodIdSet = new Set(groupProds.map((p) => p.id));
      const existingLotsAffected = groupLotRows.filter((l) => prodIdSet.has(l.productId)).length;

      const currentGroupRates = activeGroupRates.map((r) => ({
        id: r.id,
        stage: r.stage as ProductionStage,
        workerCategory: r.workerCategory as WorkerCategory,
        rateBasis: r.rateBasis as RateBasis,
        rate: r.rate,
        alterationRate: r.alterationRate,
      }));

      const simulatedMap = new Map(currentGroupRates.map((r) => [r.stage, r]));
      for (const inc of incomingRates) {
        if (Number(inc.rate) > 0) {
          simulatedMap.set(inc.stage, {
            id: `sim_${inc.stage}`,
            stage: inc.stage,
            workerCategory: STAGE_CATEGORY_MAP[inc.stage],
            rateBasis: inc.rate_basis || 'PER_DOZEN',
            rate: str4(inc.rate),
            alterationRate: str4(inc.alteration_rate || 0),
          });
        }
      }
      const simulatedGroupRates = Array.from(simulatedMap.values());

      const inherited_products: Array<{
        product_id: string;
        sku: string;
        name: string;
        stage: ProductionStage;
        before_rate: number;
        before_basis: RateBasis;
        after_rate: number;
        after_basis: RateBasis;
      }> = [];
      const delta_products: Array<{
        product_id: string;
        sku: string;
        name: string;
        stage: ProductionStage;
        delta_amount: number;
        before_rate: number;
        after_rate: number;
        basis: RateBasis;
      }> = [];
      const fixed_override_products: Array<{
        product_id: string;
        sku: string;
        name: string;
        stage: ProductionStage;
        fixed_rate: number;
        basis: RateBasis;
      }> = [];

      const stagesToCheck = incomingRates.length > 0 ? incomingRates.map((r) => r.stage) : (['CUTTING', 'PRINTING', 'STITCHING', 'PACKING'] as ProductionStage[]);

      for (const p of groupProds) {
        const pr = allProdRates
          .filter((r) => r.productId === p.id)
          .map((r) => ({
            id: r.id,
            stage: r.stage as ProductionStage,
            workerCategory: r.workerCategory as WorkerCategory,
            workerId: r.workerId,
            sizeCode: r.sizeCode,
            pricingMode: r.pricingMode as RatePricingMode,
            rateBasis: r.rateBasis as RateBasis,
            rate: r.rate,
            deltaAmount: r.deltaAmount,
            deltaBasis: (r.deltaBasis as RateBasis | null) ?? null,
            overrideReason: r.overrideReason,
            alterationRate: r.alterationRate,
          }));

        for (const st of stagesToCheck) {
          if (st === 'PRINTING' && !p.workflow.PRINTING) continue;
          try {
            const beforeRes = resolveEffectiveStageRate({ stage: st, groupName: grp.name, groupRates: currentGroupRates, productRates: pr });
            const afterRes = resolveEffectiveStageRate({ stage: st, groupName: grp.name, groupRates: simulatedGroupRates, productRates: pr });
            if (afterRes.pricing_mode === 'INHERIT_GROUP' && (beforeRes.rate !== afterRes.rate || beforeRes.rate_basis !== afterRes.rate_basis)) {
              inherited_products.push({
                product_id: p.id,
                sku: p.sku,
                name: p.name,
                stage: st,
                before_rate: beforeRes.rate,
                before_basis: beforeRes.rate_basis,
                after_rate: afterRes.rate,
                after_basis: afterRes.rate_basis,
              });
            } else if (afterRes.pricing_mode === 'GROUP_DELTA' && beforeRes.rate !== afterRes.rate) {
              delta_products.push({
                product_id: p.id,
                sku: p.sku,
                name: p.name,
                stage: st,
                delta_amount: afterRes.delta_amount,
                before_rate: beforeRes.rate,
                after_rate: afterRes.rate,
                basis: afterRes.rate_basis,
              });
            } else if (afterRes.pricing_mode === 'FIXED_OVERRIDE') {
              fixed_override_products.push({
                product_id: p.id,
                sku: p.sku,
                name: p.name,
                stage: st,
                fixed_rate: afterRes.rate,
                basis: afterRes.rate_basis,
              });
            }
          } catch {
            // Skip stages without baseline rates yet
          }
        }
      }

      res.json({
        product_group_id: grp.id,
        group_name: grp.name,
        total_linked_products: groupProds.length,
        inherited_products,
        delta_products,
        fixed_override_products,
        existing_lots_affected: existingLotsAffected,
      });
    })
  );

  router.post(
    '/product-groups/:id/rates',
    requireAuth,
    attachDbUser,
    requireCompany,
    requirePerm('manageProducts'),
    asyncRoute(async (req, res) => {
      const cid = req.activeCompanyId!;
      const groupId = req.params.id;
      const incoming = Array.isArray(req.body?.rates)
        ? req.body.rates
        : [
            {
              stage: String(req.body?.stage || 'STITCHING'),
              rate_basis: req.body?.rate_basis || 'PER_DOZEN',
              rate: Number(req.body?.rate || 0),
              alteration_rate: Number(req.body?.alteration_rate || 0),
            },
          ];

      const validRates = incoming.filter((r: { rate?: number }) => Number(r.rate || 0) > 0);
      if (validRates.length === 0) return res.status(400).json({ error: 'At least one stage rate > 0 is required' });

      await db.transaction(async (tx) => {
        for (const r of validRates) {
          const stage = String(r.stage || 'STITCHING') as ProductionStage;
          const rateBasis = (r.rate_basis || 'PER_DOZEN') as RateBasis;
          const rate = Number(r.rate || 0);
          const alterationRate = Number(r.alteration_rate || 0);

          const existing = await tx
            .select()
            .from(productGroupStageRates)
            .where(and(eq(productGroupStageRates.companyId, cid), eq(productGroupStageRates.productGroupId, groupId), eq(productGroupStageRates.stage, stage)));
          const maxVer = existing.reduce((m, row) => Math.max(m, row.version), 0);
          await tx
            .update(productGroupStageRates)
            .set({ active: false })
            .where(and(eq(productGroupStageRates.companyId, cid), eq(productGroupStageRates.productGroupId, groupId), eq(productGroupStageRates.stage, stage)));

          await tx.insert(productGroupStageRates).values({
            id: genId('pgr'),
            companyId: cid,
            productGroupId: groupId,
            stage,
            workerCategory: STAGE_CATEGORY_MAP[stage],
            rateBasis,
            rate: str4(rate),
            alterationRate: str4(alterationRate),
            version: maxVer + 1,
            active: true,
          });
        }
      });

      const list = await serializeProductGroups(cid);
      res.json({ updated: true, product_groups: list, groups: list });
    })
  );

  router.post(
    '/product-groups',
    requireAuth,
    attachDbUser,
    requireCompany,
    requirePerm('manageProducts'),
    asyncRoute(async (req, res) => {
      const cid = req.activeCompanyId!;
      const name = String(req.body?.name || '').trim();
      if (!name) return res.status(400).json({ error: 'Group name is required' });
      const id = genId('pg');

      await db.transaction(async (tx) => {
        await tx.insert(productGroups).values({
          id,
          companyId: cid,
          code: req.body?.code ? String(req.body.code).trim().toUpperCase() : null,
          name,
          description: String(req.body?.description || ''),
          defaultSizeGroupId: req.body?.default_size_group_id || null,
          defaultWorkflow: normalizeWorkflow(req.body?.default_workflow, true),
          defaultAltHoldEnabled: req.body?.default_alteration_hold_enabled !== 0 && req.body?.default_alteration_hold_enabled !== false,
          defaultAltHoldQtyCap: req.body?.default_alteration_hold_qty_cap ?? null,
        });

        const rates = Array.isArray(req.body?.rates) ? req.body.rates : [];
        for (const r of rates) {
          if (Number(r.rate) > 0) {
            const st = String(r.stage) as ProductionStage;
            await tx.insert(productGroupStageRates).values({
              id: genId('pgr'),
              companyId: cid,
              productGroupId: id,
              stage: st,
              workerCategory: STAGE_CATEGORY_MAP[st],
              rateBasis: r.rate_basis || 'PER_DOZEN',
              rate: str4(r.rate),
              alterationRate: str4(r.alteration_rate || 0),
            });
          }
        }
      });
      const list = await serializeProductGroups(cid);
      res.status(201).json({ product_group_id: id, product_groups: list, groups: list });
    })
  );

  router.patch(
    '/product-groups/:id',
    requireAuth,
    attachDbUser,
    requireCompany,
    requirePerm('manageProducts'),
    asyncRoute(async (req, res) => {
      const cid = req.activeCompanyId!;
      const id = req.params.id;
      const [existing] = await db.select().from(productGroups).where(and(eq(productGroups.companyId, cid), eq(productGroups.id, id)));
      if (!existing) return res.status(404).json({ error: 'Product group not found' });

      await db.transaction(async (tx) => {
        await tx
          .update(productGroups)
          .set({
            name: typeof req.body?.name === 'string' ? req.body.name.trim() : existing.name,
            code: req.body?.code !== undefined ? req.body.code : existing.code,
            description: typeof req.body?.description === 'string' ? req.body.description : existing.description,
            defaultSizeGroupId:
              req.body?.default_size_group_id !== undefined ? req.body.default_size_group_id : existing.defaultSizeGroupId,
            defaultWorkflow:
              req.body?.default_workflow !== undefined ? normalizeWorkflow(req.body.default_workflow, true) : existing.defaultWorkflow,
            defaultAltHoldEnabled:
              req.body?.default_alteration_hold_enabled !== undefined
                ? Boolean(req.body.default_alteration_hold_enabled)
                : existing.defaultAltHoldEnabled,
            defaultAltHoldQtyCap:
              req.body?.default_alteration_hold_qty_cap !== undefined
                ? req.body.default_alteration_hold_qty_cap
                : existing.defaultAltHoldQtyCap,
            updatedAt: new Date(),
          })
          .where(eq(productGroups.id, id));

        if (Array.isArray(req.body?.rates)) {
          await tx
            .update(productGroupStageRates)
            .set({ active: false })
            .where(and(eq(productGroupStageRates.companyId, cid), eq(productGroupStageRates.productGroupId, id)));
          for (const r of req.body.rates) {
            if (Number(r.rate) > 0) {
              const st = String(r.stage) as ProductionStage;
              await tx.insert(productGroupStageRates).values({
                id: genId('pgr'),
                companyId: cid,
                productGroupId: id,
                stage: st,
                workerCategory: STAGE_CATEGORY_MAP[st],
                rateBasis: r.rate_basis || 'PER_DOZEN',
                rate: str4(r.rate),
                alterationRate: str4(r.alteration_rate || 0),
                active: true,
              });
            }
          }
        }
      });

      const list = await serializeProductGroups(cid);
      res.json({ updated: true, product_groups: list, groups: list });
    })
  );

  router.post(
    '/product-groups/:id/toggle-active',
    requireAuth,
    attachDbUser,
    requireCompany,
    requirePerm('manageProducts'),
    asyncRoute(async (req, res) => {
      const [g] = await db
        .select()
        .from(productGroups)
        .where(and(eq(productGroups.companyId, req.activeCompanyId!), eq(productGroups.id, req.params.id)));
      if (!g) return res.status(404).json({ error: 'Not found' });
      await db.update(productGroups).set({ active: !g.active }).where(eq(productGroups.id, g.id));
      res.json({ active: g.active ? 0 : 1 });
    })
  );

  router.delete(
    '/product-groups/:id',
    requireAuth,
    attachDbUser,
    requireCompany,
    requirePerm('manageProducts'),
    asyncRoute(async (req, res) => {
      const cid = req.activeCompanyId!;
      const used = await db
        .select()
        .from(products)
        .where(and(eq(products.companyId, cid), eq(products.productGroupId, req.params.id)));
      if (used.length > 0) {
        return res.status(409).json({ error: `Cannot delete Product Group assigned to ${used.length} product(s). Deactivate instead.` });
      }
      await db.delete(productGroups).where(and(eq(productGroups.companyId, cid), eq(productGroups.id, req.params.id)));
      res.json({ deleted: true });
    })
  );

  // Product Types & Brands
  router.get('/product-types', requireAuth, attachDbUser, requireCompany, asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const [rows, prods] = await Promise.all([
      db.select().from(productTypes).where(eq(productTypes.companyId, cid)).orderBy(asc(productTypes.name)),
      db.select().from(products).where(eq(products.companyId, cid)),
    ]);
    const mapped = rows.map((t) => ({
      product_type_id: t.id,
      name: t.name,
      active: t.active ? 1 : 0,
      product_count: prods.filter((p) => p.productTypeId === t.id).length,
    }));
    res.json({ product_types: mapped, types: mapped });
  }));
  router.post('/product-types', requireAuth, attachDbUser, requireCompany, requirePerm('manageProducts'), asyncRoute(async (req, res) => {
    const name = String(req.body?.name || '').trim();
    if (!name) return res.status(400).json({ error: 'Name required' });
    const id = genId('pt');
    await db.insert(productTypes).values({ id, companyId: req.activeCompanyId!, name });
    res.status(201).json({ product_type_id: id, name, active: 1 });
  }));
  router.patch('/product-types/:id', requireAuth, attachDbUser, requireCompany, requirePerm('manageProducts'), asyncRoute(async (req, res) => {
    const name = String(req.body?.name || '').trim();
    await db.update(productTypes).set({ name }).where(and(eq(productTypes.companyId, req.activeCompanyId!), eq(productTypes.id, req.params.id)));
    res.json({ updated: true });
  }));
  router.post('/product-types/:id/toggle-active', requireAuth, attachDbUser, requireCompany, requirePerm('manageProducts'), asyncRoute(async (req, res) => {
    const [row] = await db.select().from(productTypes).where(and(eq(productTypes.companyId, req.activeCompanyId!), eq(productTypes.id, req.params.id)));
    if (!row) return res.status(404).json({ error: 'Not found' });
    await db.update(productTypes).set({ active: !row.active }).where(eq(productTypes.id, row.id));
    res.json({ active: row.active ? 0 : 1 });
  }));

  router.get('/brands', requireAuth, attachDbUser, requireCompany, asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const [rows, prods] = await Promise.all([
      db.select().from(brands).where(eq(brands.companyId, cid)).orderBy(asc(brands.name)),
      db.select().from(products).where(eq(products.companyId, cid)),
    ]);
    res.json({
      brands: rows.map((b) => ({
        brand_id: b.id,
        name: b.name,
        active: b.active ? 1 : 0,
        product_count: prods.filter((p) => p.brandId === b.id).length,
      })),
    });
  }));
  router.post('/brands', requireAuth, attachDbUser, requireCompany, requirePerm('manageProducts'), asyncRoute(async (req, res) => {
    const name = String(req.body?.name || '').trim();
    if (!name) return res.status(400).json({ error: 'Name required' });
    const id = genId('br');
    await db.insert(brands).values({ id, companyId: req.activeCompanyId!, name });
    res.status(201).json({ brand_id: id, name, active: 1 });
  }));
  router.patch('/brands/:id', requireAuth, attachDbUser, requireCompany, requirePerm('manageProducts'), asyncRoute(async (req, res) => {
    const name = String(req.body?.name || '').trim();
    await db.update(brands).set({ name }).where(and(eq(brands.companyId, req.activeCompanyId!), eq(brands.id, req.params.id)));
    res.json({ updated: true });
  }));
  router.post('/brands/:id/toggle-active', requireAuth, attachDbUser, requireCompany, requirePerm('manageProducts'), asyncRoute(async (req, res) => {
    const [row] = await db.select().from(brands).where(and(eq(brands.companyId, req.activeCompanyId!), eq(brands.id, req.params.id)));
    if (!row) return res.status(404).json({ error: 'Not found' });
    await db.update(brands).set({ active: !row.active }).where(eq(brands.id, row.id));
    res.json({ active: row.active ? 0 : 1 });
  }));

  // Size Groups
  router.get('/size-groups', requireAuth, attachDbUser, requireCompany, asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const [sgRows, prods] = await Promise.all([
      db.select().from(sizeGroups).where(eq(sizeGroups.companyId, cid)).orderBy(asc(sizeGroups.displayOrder)),
      db.select().from(products).where(eq(products.companyId, cid)),
    ]);
    res.json({
      size_groups: sgRows.map((sg) => {
        const mapped = sg.sizes.map((s) => ({
          size_id: s.size_id,
          size_group_id: sg.id,
          name: s.name,
          display_order: s.display_order,
          active: s.active ? 1 : 0,
        }));
        return {
          size_group_id: sg.id,
          name: sg.name,
          description: sg.description,
          display_order: sg.displayOrder,
          active: sg.active ? 1 : 0,
          product_count: prods.filter((p) => p.sizeGroupId === sg.id).length,
          sizes: mapped.filter((s) => s.active === 1),
          all_sizes: mapped,
        };
      }),
    });
  }));
  router.get('/size-groups/:id/usage', requireAuth, attachDbUser, requireCompany, asyncRoute(async (req, res) => {
    const used = await db.select().from(products).where(and(eq(products.companyId, req.activeCompanyId!), eq(products.sizeGroupId, req.params.id)));
    res.json({ product_count: used.length, products: used.map((p) => ({ product_id: p.id, name: p.name, sku: p.sku })) });
  }));
  router.post('/size-groups', requireAuth, attachDbUser, requireCompany, requirePerm('manageProducts'), asyncRoute(async (req, res) => {
    const name = String(req.body?.name || '').trim();
    if (!name) return res.status(400).json({ error: 'Size group name is required' });
    const rawSizes = Array.isArray(req.body?.sizes) ? req.body.sizes : [];
    const normalizedSizes = rawSizes
      .map((s: string | { name: string }, i: number) => ({
        size_id: genId('sz'),
        name: typeof s === 'string' ? s.trim() : String(s?.name || '').trim(),
        display_order: i + 1,
        active: true,
      }))
      .filter((s: { name: string }) => s.name.length > 0);
    if (normalizedSizes.length === 0) return res.status(400).json({ error: 'At least one size is required' });
    const id = genId('sg');
    await db.insert(sizeGroups).values({
      id,
      companyId: req.activeCompanyId!,
      name,
      description: String(req.body?.description || ''),
      displayOrder: Number(req.body?.display_order || 10),
      sizes: normalizedSizes,
    });
    res.status(201).json({ size_group_id: id, sizes: normalizedSizes.map((s: { name: string }) => s.name) });
  }));
  router.patch('/size-groups/:id', requireAuth, attachDbUser, requireCompany, requirePerm('manageProducts'), asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const [sg] = await db.select().from(sizeGroups).where(and(eq(sizeGroups.companyId, cid), eq(sizeGroups.id, req.params.id)));
    if (!sg) return res.status(404).json({ error: 'Size group not found' });
    const nextSizes = Array.isArray(req.body?.sizes)
      ? req.body.sizes
          .map((s: string | { size_id?: string; name: string; active?: boolean | number }, i: number) => ({
            size_id: typeof s === 'object' && s.size_id ? s.size_id : genId('sz'),
            name: typeof s === 'string' ? s.trim() : String(s?.name || '').trim(),
            display_order: i + 1,
            active: typeof s === 'object' && s.active !== undefined ? Boolean(s.active) : true,
          }))
          .filter((s: { name: string }) => s.name.length > 0)
      : sg.sizes;
    await db
      .update(sizeGroups)
      .set({
        name: typeof req.body?.name === 'string' ? req.body.name.trim() : sg.name,
        description: typeof req.body?.description === 'string' ? req.body.description : sg.description,
        sizes: nextSizes,
        updatedAt: new Date(),
      })
      .where(eq(sizeGroups.id, sg.id));
    res.json({ updated: true });
  }));
  router.post('/size-groups/:id/toggle-active', requireAuth, attachDbUser, requireCompany, requirePerm('manageProducts'), asyncRoute(async (req, res) => {
    const [sg] = await db.select().from(sizeGroups).where(and(eq(sizeGroups.companyId, req.activeCompanyId!), eq(sizeGroups.id, req.params.id)));
    if (!sg) return res.status(404).json({ error: 'Not found' });
    await db.update(sizeGroups).set({ active: !sg.active }).where(eq(sizeGroups.id, sg.id));
    res.json({ active: sg.active ? 0 : 1 });
  }));
  router.delete('/size-groups/:id', requireAuth, attachDbUser, requireCompany, requirePerm('manageProducts'), asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const used = await db.select().from(products).where(and(eq(products.companyId, cid), eq(products.sizeGroupId, req.params.id)));
    if (used.length > 0) return res.status(409).json({ error: 'Size group in use by existing products' });
    await db.delete(sizeGroups).where(and(eq(sizeGroups.companyId, cid), eq(sizeGroups.id, req.params.id)));
    res.json({ deleted: true });
  }));

  // Reasons & Defect Penalty Rules
  router.get('/reasons', requireAuth, attachDbUser, requireCompany, asyncRoute(async (req, res) => {
    const rows = await db.select().from(reasonMasters).where(eq(reasonMasters.companyId, req.activeCompanyId!)).orderBy(asc(reasonMasters.name));
    res.json({
      reasons: rows.map((r) => ({
        reason_id: r.id,
        reason_type: r.reasonType,
        code: r.code,
        name: r.name,
        penalty_mode: r.penaltyMode,
        penalty_amount: Number(r.penaltyAmount),
        default_penalty_rule_id: r.defaultPenaltyRuleId,
        active: r.active ? 1 : 0,
      })),
    });
  }));
  router.post('/reasons', requireAuth, attachDbUser, requireCompany, requirePerm('manageProducts'), asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const defaultPenaltyRuleId = req.body?.default_penalty_rule_id ? String(req.body.default_penalty_rule_id) : null;
    if (defaultPenaltyRuleId) {
      const [rule] = await db.select({ id: defectPenaltyRules.id }).from(defectPenaltyRules).where(and(eq(defectPenaltyRules.companyId, cid), eq(defectPenaltyRules.id, defaultPenaltyRuleId)));
      if (!rule) return res.status(400).json({ error: 'Default penalty rule not found in active company' });
    }
    const id = genId('rsn');
    await db.insert(reasonMasters).values({
      id,
      companyId: cid,
      reasonType: String(req.body?.reason_type || 'ALTERATION'),
      code: String(req.body?.code || 'RSN').toUpperCase(),
      name: String(req.body?.name || '').trim(),
      penaltyMode: String(req.body?.penalty_mode || 'NONE'),
      penaltyAmount: str2(req.body?.penalty_amount || 0),
      defaultPenaltyRuleId,
    });
    res.status(201).json({ reason_id: id });
  }));
  router.patch('/reasons/:id', requireAuth, attachDbUser, requireCompany, requirePerm('manageProducts'), asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    let defaultPenaltyRuleId: string | null | undefined = undefined;
    if (req.body && 'default_penalty_rule_id' in req.body) {
      defaultPenaltyRuleId = req.body.default_penalty_rule_id ? String(req.body.default_penalty_rule_id) : null;
      if (defaultPenaltyRuleId) {
        const [rule] = await db.select({ id: defectPenaltyRules.id }).from(defectPenaltyRules).where(and(eq(defectPenaltyRules.companyId, cid), eq(defectPenaltyRules.id, defaultPenaltyRuleId)));
        if (!rule) return res.status(400).json({ error: 'Default penalty rule not found in active company' });
      }
    }
    await db
      .update(reasonMasters)
      .set({
        name: req.body?.name ? String(req.body.name).trim() : undefined,
        code: req.body?.code ? String(req.body.code).toUpperCase() : undefined,
        penaltyMode: req.body?.penalty_mode,
        penaltyAmount: req.body?.penalty_amount !== undefined ? str2(req.body.penalty_amount) : undefined,
        defaultPenaltyRuleId,
      })
      .where(and(eq(reasonMasters.companyId, cid), eq(reasonMasters.id, req.params.id)));
    res.json({ updated: true });
  }));
  router.post('/reasons/:id/toggle-active', requireAuth, attachDbUser, requireCompany, requirePerm('manageProducts'), asyncRoute(async (req, res) => {
    const [r] = await db.select().from(reasonMasters).where(and(eq(reasonMasters.companyId, req.activeCompanyId!), eq(reasonMasters.id, req.params.id)));
    if (!r) return res.status(404).json({ error: 'Not found' });
    await db.update(reasonMasters).set({ active: !r.active }).where(eq(reasonMasters.id, r.id));
    res.json({ active: r.active ? 0 : 1 });
  }));

  router.get('/defect-penalty-rules', requireAuth, attachDbUser, requireCompany, asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const [rules, prods] = await Promise.all([
      db.select().from(defectPenaltyRules).where(eq(defectPenaltyRules.companyId, cid)).orderBy(asc(defectPenaltyRules.defectCategory)),
      db.select().from(products).where(eq(products.companyId, cid)),
    ]);
    const pMap = new Map(prods.map((p) => [p.id, p]));
    res.json({
      rules: rules.map((r) => ({
        penalty_rule_id: r.id,
        product_id: r.productId,
        product_name: r.productId ? pMap.get(r.productId)?.name || null : null,
        product_sku: r.productId ? pMap.get(r.productId)?.sku || null : null,
        stage: r.stage,
        defect_category: r.defectCategory,
        penalty_basis: r.penaltyBasis,
        penalty_amount: Number(r.penaltyAmount),
        active: r.active ? 1 : 0,
      })),
    });
  }));
  router.post('/defect-penalty-rules', requireAuth, attachDbUser, requireCompany, requirePerm('manageProducts'), asyncRoute(async (req, res) => {
    const id = genId('dpr');
    await db.insert(defectPenaltyRules).values({
      id,
      companyId: req.activeCompanyId!,
      productId: req.body?.product_id || null,
      stage: req.body?.stage || null,
      defectCategory: String(req.body?.defect_category || 'Fabric Damage').trim(),
      penaltyBasis: String(req.body?.penalty_basis || 'PER_PIECE'),
      penaltyAmount: str2(req.body?.penalty_amount || 0),
    });
    res.status(201).json({ penalty_rule_id: id });
  }));
  router.patch('/defect-penalty-rules/:ruleId', requireAuth, attachDbUser, requireCompany, requirePerm('manageProducts'), asyncRoute(async (req, res) => {
    await db
      .update(defectPenaltyRules)
      .set({
        productId: req.body?.product_id !== undefined ? req.body.product_id || null : undefined,
        stage: req.body?.stage !== undefined ? req.body.stage || null : undefined,
        defectCategory: req.body?.defect_category,
        penaltyBasis: req.body?.penalty_basis,
        penaltyAmount: req.body?.penalty_amount !== undefined ? str2(req.body.penalty_amount) : undefined,
      })
      .where(and(eq(defectPenaltyRules.companyId, req.activeCompanyId!), eq(defectPenaltyRules.id, req.params.ruleId)));
    res.json({ updated: true });
  }));
  router.post('/defect-penalty-rules/:ruleId/toggle-active', requireAuth, attachDbUser, requireCompany, requirePerm('manageProducts'), asyncRoute(async (req, res) => {
    const [r] = await db.select().from(defectPenaltyRules).where(and(eq(defectPenaltyRules.companyId, req.activeCompanyId!), eq(defectPenaltyRules.id, req.params.ruleId)));
    if (!r) return res.status(404).json({ error: 'Not found' });
    await db.update(defectPenaltyRules).set({ active: !r.active }).where(eq(defectPenaltyRules.id, r.id));
    res.json({ active: r.active ? 0 : 1 });
  }));
  router.delete('/defect-penalty-rules/:ruleId', requireAuth, attachDbUser, requireCompany, requirePerm('manageProducts'), asyncRoute(async (req, res) => {
    await db.delete(defectPenaltyRules).where(and(eq(defectPenaltyRules.companyId, req.activeCompanyId!), eq(defectPenaltyRules.id, req.params.ruleId)));
    res.json({ deleted: true });
  }));

  // =========================================================================
  // 5. PRODUCTS & EFFECTIVE RATE RESOLUTION
  // =========================================================================
  async function serializeProducts(cid: string) {
    const [prodRows, grpRows, grpRates, ptRows, brRows, sgRows, prRows, wrkRows, lotRows, ledgerRows] = await Promise.all([
      db.select().from(products).where(eq(products.companyId, cid)).orderBy(asc(products.name)),
      db.select().from(productGroups).where(eq(productGroups.companyId, cid)),
      db.select().from(productGroupStageRates).where(and(eq(productGroupStageRates.companyId, cid), eq(productGroupStageRates.active, true))),
      db.select().from(productTypes).where(eq(productTypes.companyId, cid)),
      db.select().from(brands).where(eq(brands.companyId, cid)),
      db.select().from(sizeGroups).where(eq(sizeGroups.companyId, cid)),
      db.select().from(productRates).where(eq(productRates.companyId, cid)),
      db.select().from(workers).where(eq(workers.companyId, cid)),
      db.select().from(lots).where(eq(lots.companyId, cid)),
      db.select().from(workerEarningsLedger).where(eq(workerEarningsLedger.companyId, cid)),
    ]);

    const grpMap = new Map(grpRows.map((g) => [g.id, g]));
    const ptMap = new Map(ptRows.map((t) => [t.id, t]));
    const brMap = new Map(brRows.map((b) => [b.id, b]));
    const sgMap = new Map(sgRows.map((s) => [s.id, s]));
    const wrkMap = new Map(wrkRows.map((w) => [w.id, w]));

    return prodRows.map((p) => {
      const grp = p.productGroupId ? grpMap.get(p.productGroupId) : undefined;
      const gRates = grp
        ? grpRates
            .filter((r) => r.productGroupId === grp.id)
            .map((r) => ({
              id: r.id,
              stage: r.stage as ProductionStage,
              workerCategory: r.workerCategory as WorkerCategory,
              rateBasis: r.rateBasis as RateBasis,
              rate: r.rate,
              alterationRate: r.alterationRate,
            }))
        : [];

      const activePr = prRows
        .filter((r) => r.productId === p.id && r.active)
        .map((r) => ({
          id: r.id,
          stage: r.stage as ProductionStage,
          workerCategory: r.workerCategory as WorkerCategory,
          workerId: r.workerId,
          sizeCode: r.sizeCode,
          pricingMode: r.pricingMode as RatePricingMode,
          rateBasis: r.rateBasis as RateBasis,
          rate: r.rate,
          deltaAmount: r.deltaAmount,
          deltaBasis: (r.deltaBasis as RateBasis | null) ?? null,
          overrideReason: r.overrideReason,
          alterationRate: r.alterationRate,
        }));

      const reqStages: ProductionStage[] = p.workflow.PRINTING
        ? ['CUTTING', 'PRINTING', 'STITCHING', 'PACKING']
        : ['CUTTING', 'STITCHING', 'PACKING'];

      const effectiveRates: Record<string, unknown> = {};
      const missingStages: ProductionStage[] = [];
      let stdPerPiece = new Decimal(0);
      let stdPerDozen = new Decimal(0);

      for (const st of reqStages) {
        try {
          const res = resolveEffectiveStageRate({
            stage: st,
            groupName: grp?.name,
            groupRates: gRates,
            productRates: activePr,
            workerCategory: STAGE_CATEGORY_MAP[st],
          });
          effectiveRates[st] = res;
          stdPerPiece = stdPerPiece.plus(res.rate_per_piece);
          stdPerDozen = stdPerDozen.plus(res.rate_per_dozen);
        } catch {
          missingStages.push(st);
        }
      }

      const orderedSizes = getProductOrderedSizes(p);

      return {
        product_id: p.id,
        sku: p.sku,
        product_code: p.productCode,
        name: p.name,
        category: p.category,
        unit: p.unit,
        product_group_id: p.productGroupId,
        product_group_name: grp?.name || null,
        product_type_id: p.productTypeId,
        product_type_name: p.productTypeId ? ptMap.get(p.productTypeId)?.name || null : null,
        brand_id: p.brandId,
        brand_name: p.brandId ? brMap.get(p.brandId)?.name || null : null,
        size_group_id: p.sizeGroupId,
        size_group_name: p.sizeGroupId ? sgMap.get(p.sizeGroupId)?.name || p.sizeGroupName : p.sizeGroupName,
        size_mode: p.sizeMode,
        custom_sizes: p.customSizes,
        sizes: orderedSizes,
        selling_price: Number(p.sellingPrice),
        status: p.status,
        printing_applicable: p.workflow.PRINTING ? 1 : 0,
        workflow: p.workflow,
        workflow_inherited: p.workflowInherited ? 1 : 0,
        alteration_hold_enabled: p.altHoldEnabled ? 1 : 0,
        alteration_hold_qty_cap: p.altHoldQtyCap,
        default_cutter_id: p.defaultCutterId,
        default_cutter_name: p.defaultCutterId ? wrkMap.get(p.defaultCutterId)?.name || null : null,
        default_defect_rule_id: p.defaultDefectRuleId,
        notes: p.notes,
        active: p.active ? 1 : 0,
        rates: prRows
          .filter((r) => r.productId === p.id && r.active)
          .map((r) => ({
            rate_id: r.id,
            product_id: r.productId,
            stage: r.stage,
            worker_category: r.workerCategory,
            worker_id: r.workerId,
            worker_name: r.workerId ? wrkMap.get(r.workerId)?.name || null : null,
            size_code: r.sizeCode,
            pricing_mode: r.pricingMode,
            rate_basis: r.rateBasis,
            rate: Number(r.rate),
            delta_amount: Number(r.deltaAmount),
            delta_basis: r.deltaBasis,
            override_reason: r.overrideReason,
            alteration_rate: Number(r.alterationRate),
            effective_from: r.effectiveFrom,
            version: r.version,
          })),
        rate_history: prRows
          .filter((r) => r.productId === p.id)
          .map((r) => ({
            rate_id: r.id,
            stage: r.stage,
            pricing_mode: r.pricingMode,
            rate_basis: r.rateBasis,
            rate: Number(r.rate),
            delta_amount: Number(r.deltaAmount),
            version: r.version,
            active: r.active ? 1 : 0,
            effective_from: r.effectiveFrom,
          })),
        effective_rates: effectiveRates,
        missing_stages: missingStages,
        standard_cost_per_piece: round2(stdPerPiece),
        standard_cost_per_dozen: round2(stdPerDozen),
        lot_count: lotRows.filter((l) => l.productId === p.id).length,
        earning_count: ledgerRows.filter((e) => e.productId === p.id).length,
      };
    });
  }

  router.get('/products', requireAuth, attachDbUser, requireCompany, asyncRoute(async (req, res) => {
    res.json({ products: await serializeProducts(req.activeCompanyId!) });
  }));

  router.get('/products/:productId', requireAuth, attachDbUser, requireCompany, asyncRoute(async (req, res) => {
    const prods = await serializeProducts(req.activeCompanyId!);
    const found = prods.find((p) => p.product_id === req.params.productId);
    if (!found) return res.status(404).json({ error: 'Product not found' });
    res.json({ product: found });
  }));

  router.get('/products/:productId/usage', requireAuth, attachDbUser, requireCompany, asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const pid = req.params.productId;
    const [lt, ld] = await Promise.all([
      db.select().from(lots).where(and(eq(lots.companyId, cid), eq(lots.productId, pid))),
      db.select().from(workerEarningsLedger).where(and(eq(workerEarningsLedger.companyId, cid), eq(workerEarningsLedger.productId, pid))),
    ]);
    res.json({ lot_count: lt.length, earning_count: ld.length });
  }));

  router.post('/products', requireAuth, attachDbUser, requireCompany, requirePerm('manageProducts'), asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const b = req.body || {};
    const name = String(b.name || '').trim();
    const sku = String(b.sku || '').trim();
    if (!name || !sku) return res.status(400).json({ error: 'Product name and SKU are required' });

    const sizeMode = b.size_mode === 'CUSTOM' ? 'CUSTOM' : 'SIZE_GROUP';
    let sizeGroupName = '';
    let sizes: string[] = Array.isArray(b.sizes) ? b.sizes.map(String) : [];
    const customSizes: string[] = Array.isArray(b.custom_sizes) ? b.custom_sizes.map((s: string) => s.trim()).filter(Boolean) : [];

    if (sizeMode === 'SIZE_GROUP' && b.size_group_id) {
      const [sg] = await db.select().from(sizeGroups).where(and(eq(sizeGroups.companyId, cid), eq(sizeGroups.id, b.size_group_id)));
      if (sg) {
        sizeGroupName = sg.name;
        sizes = sg.sizes.filter((s) => s.active).map((s) => s.name);
      }
    } else if (sizeMode === 'CUSTOM') {
      sizeGroupName = 'Custom Sizes';
      sizes = customSizes;
    }

    const wf = normalizeWorkflow(b.workflow, b.printing_applicable !== 0 && b.printing_applicable !== false);
    const defaultCutterId = b.default_cutter_id ? String(b.default_cutter_id) : null;
    const defaultDefectRuleId = b.default_defect_rule_id ? String(b.default_defect_rule_id) : null;
    if (defaultCutterId) {
      const [c] = await db.select({ id: workers.id }).from(workers).where(and(eq(workers.companyId, cid), eq(workers.id, defaultCutterId)));
      if (!c) return res.status(400).json({ error: 'Default cutter not found in active company' });
    }
    if (defaultDefectRuleId) {
      const [r] = await db.select({ id: defectPenaltyRules.id }).from(defectPenaltyRules).where(and(eq(defectPenaltyRules.companyId, cid), eq(defectPenaltyRules.id, defaultDefectRuleId)));
      if (!r) return res.status(400).json({ error: 'Default defect penalty rule not found in active company' });
    }
    const id = genId('prd');

    await db.transaction(async (tx) => {
      await tx.insert(products).values({
        id,
        companyId: cid,
        sku,
        productCode: b.product_code || null,
        name,
        category: String(b.category || 'Finished Goods'),
        unit: String(b.unit || 'PCS'),
        productGroupId: b.product_group_id || null,
        productTypeId: b.product_type_id || null,
        brandId: b.brand_id || null,
        sizeGroupId: sizeMode === 'SIZE_GROUP' ? b.size_group_id || null : null,
        sizeGroupName,
        sizeMode,
        customSizes,
        sizes,
        sellingPrice: str2(b.selling_price || 0),
        status: b.status || 'ACTIVE',
        printingApplicable: wf.PRINTING,
        workflow: wf,
        workflowInherited: b.workflow_inherited !== 0 && b.workflow_inherited !== false,
        altHoldEnabled: b.alteration_hold_enabled !== 0 && b.alteration_hold_enabled !== false,
        altHoldQtyCap: b.alteration_hold_qty_cap ?? null,
        defaultCutterId,
        defaultDefectRuleId,
        notes: String(b.notes || ''),
      });

      const rates = Array.isArray(b.rates) ? b.rates : [];
      for (const r of rates) {
        const st = String(r.stage) as ProductionStage;
        await tx.insert(productRates).values({
          id: genId('pr'),
          companyId: cid,
          productId: id,
          stage: st,
          workerCategory: r.worker_category || STAGE_CATEGORY_MAP[st],
          workerId: r.worker_id || null,
          sizeCode: r.size_code || null,
          pricingMode: r.pricing_mode || 'INHERIT_GROUP',
          rateBasis: r.rate_basis || 'PER_DOZEN',
          rate: str4(r.rate || 0),
          deltaAmount: str4(r.delta_amount || 0),
          deltaBasis: r.delta_basis || null,
          overrideReason: String(r.override_reason || ''),
          alterationRate: str4(r.alteration_rate || 0),
          active: true,
        });
      }
    });

    await logAudit(cid, req.dbUser!.id, 'CREATE_PRODUCT', 'PRODUCT', id, { sku, name });
    const prods = await serializeProducts(cid);
    res.status(201).json({ product_id: id, product: prods.find((p) => p.product_id === id) });
  }));

  router.patch('/products/:productId', requireAuth, attachDbUser, requireCompany, requirePerm('manageProducts'), asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const pid = req.params.productId;
    const [existing] = await db.select().from(products).where(and(eq(products.companyId, cid), eq(products.id, pid)));
    if (!existing) return res.status(404).json({ error: 'Product not found' });

    const b = req.body || {};
    const sizeMode = b.size_mode ? (b.size_mode === 'CUSTOM' ? 'CUSTOM' : 'SIZE_GROUP') : existing.sizeMode;
    let sizeGroupId = b.size_group_id !== undefined ? b.size_group_id || null : existing.sizeGroupId;
    let sizeGroupName = existing.sizeGroupName;
    let customSizes = Array.isArray(b.custom_sizes)
      ? b.custom_sizes.map((s: string) => s.trim()).filter(Boolean)
      : existing.customSizes;
    let sizes = Array.isArray(b.sizes) ? b.sizes.map(String) : existing.sizes;

    if (sizeMode === 'SIZE_GROUP' && sizeGroupId) {
      const [sg] = await db.select().from(sizeGroups).where(and(eq(sizeGroups.companyId, cid), eq(sizeGroups.id, sizeGroupId)));
      if (sg) {
        sizeGroupName = sg.name;
        sizes = sg.sizes.filter((s) => s.active).map((s) => s.name);
      }
    } else if (sizeMode === 'CUSTOM') {
      sizeGroupId = null;
      sizeGroupName = 'Custom Sizes';
      sizes = customSizes;
    }

    const wf = b.workflow ? normalizeWorkflow(b.workflow, b.printing_applicable !== 0) : existing.workflow;
    const defaultCutterId = 'default_cutter_id' in b ? (b.default_cutter_id ? String(b.default_cutter_id) : null) : existing.defaultCutterId;
    const defaultDefectRuleId = 'default_defect_rule_id' in b ? (b.default_defect_rule_id ? String(b.default_defect_rule_id) : null) : existing.defaultDefectRuleId;
    if (defaultCutterId) {
      const [c] = await db.select({ id: workers.id }).from(workers).where(and(eq(workers.companyId, cid), eq(workers.id, defaultCutterId)));
      if (!c) return res.status(400).json({ error: 'Default cutter not found in active company' });
    }
    if (defaultDefectRuleId) {
      const [r] = await db.select({ id: defectPenaltyRules.id }).from(defectPenaltyRules).where(and(eq(defectPenaltyRules.companyId, cid), eq(defectPenaltyRules.id, defaultDefectRuleId)));
      if (!r) return res.status(400).json({ error: 'Default defect penalty rule not found in active company' });
    }

    await db.transaction(async (tx) => {
      await tx
        .update(products)
        .set({
          sku: b.sku ? String(b.sku).trim() : existing.sku,
          productCode: b.product_code !== undefined ? b.product_code || null : existing.productCode,
          name: b.name ? String(b.name).trim() : existing.name,
          productGroupId: b.product_group_id !== undefined ? b.product_group_id || null : existing.productGroupId,
          productTypeId: b.product_type_id !== undefined ? b.product_type_id || null : existing.productTypeId,
          brandId: b.brand_id !== undefined ? b.brand_id || null : existing.brandId,
          sizeGroupId,
          sizeGroupName,
          sizeMode,
          customSizes,
          sizes,
          sellingPrice: b.selling_price !== undefined ? str2(b.selling_price) : existing.sellingPrice,
          status: b.status || existing.status,
          printingApplicable: wf.PRINTING,
          workflow: wf,
          workflowInherited: b.workflow_inherited !== undefined ? Boolean(b.workflow_inherited) : existing.workflowInherited,
          altHoldEnabled: b.alteration_hold_enabled !== undefined ? Boolean(b.alteration_hold_enabled) : existing.altHoldEnabled,
          altHoldQtyCap: b.alteration_hold_qty_cap !== undefined ? b.alteration_hold_qty_cap : existing.altHoldQtyCap,
          defaultCutterId,
          defaultDefectRuleId,
          notes: b.notes !== undefined ? String(b.notes) : existing.notes,
          updatedAt: new Date(),
        })
        .where(eq(products.id, pid));

      if (Array.isArray(b.rates)) {
        await tx.update(productRates).set({ active: false }).where(and(eq(productRates.companyId, cid), eq(productRates.productId, pid)));
        for (const r of b.rates) {
          const st = String(r.stage) as ProductionStage;
          await tx.insert(productRates).values({
            id: genId('pr'),
            companyId: cid,
            productId: pid,
            stage: st,
            workerCategory: r.worker_category || STAGE_CATEGORY_MAP[st],
            workerId: r.worker_id || null,
            sizeCode: r.size_code || null,
            pricingMode: r.pricing_mode || 'INHERIT_GROUP',
            rateBasis: r.rate_basis || 'PER_DOZEN',
            rate: str4(r.rate || 0),
            deltaAmount: str4(r.delta_amount || 0),
            deltaBasis: r.delta_basis || null,
            overrideReason: String(r.override_reason || ''),
            alterationRate: str4(r.alteration_rate || 0),
            active: true,
          });
        }
      }
    });

    await logAudit(cid, req.dbUser!.id, 'UPDATE_PRODUCT', 'PRODUCT', pid, { name: b.name || existing.name });
    res.json({ updated: true });
  }));

  router.post('/products/:productId/clone', requireAuth, attachDbUser, requireCompany, requirePerm('manageProducts'), asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const [src] = await db.select().from(products).where(and(eq(products.companyId, cid), eq(products.id, req.params.productId)));
    if (!src) return res.status(404).json({ error: 'Source product not found' });

    const srcRates = await db.select().from(productRates).where(and(eq(productRates.companyId, cid), eq(productRates.productId, src.id), eq(productRates.active, true)));
    const newId = genId('prd');
    const newSku = String(req.body?.sku || `${src.sku}-COPY`).trim();
    const newName = String(req.body?.name || `${src.name} (Copy)`).trim();

    await db.transaction(async (tx) => {
      await tx.insert(products).values({
        ...src,
        id: newId,
        sku: newSku,
        productCode: req.body?.product_code || null,
        name: newName,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      for (const r of srcRates) {
        await tx.insert(productRates).values({
          ...r,
          id: genId('pr'),
          productId: newId,
          createdAt: new Date(),
          updatedAt: new Date(),
        });
      }
    });
    const prods = await serializeProducts(cid);
    res.status(201).json({ product_id: newId, product: prods.find((p) => p.product_id === newId) });
  }));

  router.post('/products/:productId/rates', requireAuth, attachDbUser, requireCompany, requirePerm('manageProducts'), asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const pid = req.params.productId;
    const [prod] = await db.select().from(products).where(and(eq(products.companyId, cid), eq(products.id, pid)));
    if (!prod) return res.status(404).json({ error: 'Product not found' });

    const b = req.body || {};
    const stage = String(b.stage || 'STITCHING') as ProductionStage;
    const workerId = b.worker_id || null;
    const sizeCode = b.size_code || null;
    const pricingMode = (b.pricing_mode || 'FIXED_OVERRIDE') as RatePricingMode;
    const rateBasis = (b.rate_basis || 'PER_DOZEN') as RateBasis;
    const rate = Number(b.rate || 0);
    const alterationRate = Number(b.alteration_rate || 0);
    if (pricingMode === 'FIXED_OVERRIDE' && !(rate > 0)) {
      return res.status(400).json({ error: 'Rate must exceed 0' });
    }

    const rateId = genId('pr');
    await db.transaction(async (tx) => {
      const existing = await tx
        .select()
        .from(productRates)
        .where(and(eq(productRates.companyId, cid), eq(productRates.productId, pid), eq(productRates.stage, stage)));

      const matching = existing.filter((r) => (r.workerId ?? null) === workerId && (r.sizeCode ?? null) === sizeCode);
      const maxVer = matching.reduce((m, r) => Math.max(m, r.version), 0);

      for (const m of matching.filter((r) => r.active)) {
        await tx.update(productRates).set({ active: false }).where(eq(productRates.id, m.id));
      }

      await tx.insert(productRates).values({
        id: rateId,
        companyId: cid,
        productId: pid,
        stage,
        workerCategory: b.worker_category || STAGE_CATEGORY_MAP[stage],
        workerId,
        sizeCode,
        pricingMode,
        rateBasis,
        rate: str4(rate),
        deltaAmount: str4(b.delta_amount || 0),
        deltaBasis: b.delta_basis || null,
        overrideReason: String(b.override_reason || ''),
        alterationRate: str4(alterationRate),
        version: maxVer + 1,
        active: true,
      });
    });

    res.status(201).json({ rate_id: rateId });
  }));

  router.post('/products/:productId/toggle-active', requireAuth, attachDbUser, requireCompany, requirePerm('manageProducts'), asyncRoute(async (req, res) => {
    const [p] = await db.select().from(products).where(and(eq(products.companyId, req.activeCompanyId!), eq(products.id, req.params.productId)));
    if (!p) return res.status(404).json({ error: 'Not found' });
    const nextActive = !p.active;
    const nextStatus = nextActive ? 'ACTIVE' : 'INACTIVE';
    await db.update(products).set({ active: nextActive, status: nextStatus }).where(eq(products.id, p.id));
    res.json({ active: nextActive ? 1 : 0, status: nextStatus });
  }));

  router.delete('/products/:productId', requireAuth, attachDbUser, requireCompany, requirePerm('manageProducts'), asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const pid = req.params.productId;
    const used = await db.select().from(lots).where(and(eq(lots.companyId, cid), eq(lots.productId, pid)));
    if (used.length > 0) return res.status(409).json({ error: 'Cannot delete product with existing lots. Deactivate instead.' });
    await db.delete(products).where(and(eq(products.companyId, cid), eq(products.id, pid)));
    res.json({ deleted: true });
  }));

  // =========================================================================
  // 6. WORKERS & CUTTERS
  // =========================================================================
  async function serializeWorkers(cid: string) {
    const [wRows, ledgerRows, advRows, balRows, lotRows, peRows] = await Promise.all([
      db.select().from(workers).where(eq(workers.companyId, cid)).orderBy(asc(workers.name)),
      db.select().from(workerEarningsLedger).where(and(eq(workerEarningsLedger.companyId, cid), ne(workerEarningsLedger.status, 'REVERSED'))),
      db.select().from(workerAdvances).where(and(eq(workerAdvances.companyId, cid), ne(workerAdvances.status, 'RECOVERED'))),
      db.select().from(packerPieceBalances).where(and(eq(packerPieceBalances.companyId, cid), ne(packerPieceBalances.status, 'RECONCILED'))),
      db.select().from(lots).where(eq(lots.companyId, cid)),
      db.select().from(productionEntries).where(eq(productionEntries.companyId, cid)),
    ]);

    return wRows.map((w) => {
      const wLedger = ledgerRows.filter((e) => e.workerId === w.id);
      const earned = wLedger.reduce((a, e) => a.plus(dec(e.netAmount)), new Decimal(0));
      const held = wLedger.reduce((a, e) => a.plus(dec(e.heldAmount)), new Decimal(0));
      const payable = wLedger.reduce((a, e) => a.plus(dec(e.payableAmount)), new Decimal(0));
      const paid = wLedger.reduce((a, e) => a.plus(dec(e.paidAmount)), new Decimal(0));
      const advBal = advRows.filter((a) => a.workerId === w.id).reduce((a, r) => a.plus(dec(r.remainingAmount)), new Decimal(0));
      const pieceBal = balRows.filter((b) => b.packerId === w.id).reduce((a, b) => a + b.outstandingQty, 0);

      return {
        worker_id: w.id,
        code: w.code,
        name: w.name,
        primary_category: w.primaryCategory,
        eligible_stages: w.eligibleStages,
        phone: w.phone,
        preferred_payment_mode: w.preferredPaymentMode,
        cutter_lot_range_start: w.cutterLotRangeStart,
        cutter_lot_range_end: w.cutterLotRangeEnd,
        advance_balance: round2(advBal),
        total_earned: round2(earned),
        total_held: round2(held),
        total_payable: round2(payable),
        total_paid: round2(paid),
        piece_balance: pieceBal,
        active: w.active ? 1 : 0,
        usage_count: lotRows.filter((l) => l.cutterId === w.id).length + peRows.filter((p) => p.workerId === w.id).length,
      };
    });
  }

  router.get('/workers', requireAuth, attachDbUser, requireCompany, asyncRoute(async (req, res) => {
    res.json({ workers: await serializeWorkers(req.activeCompanyId!) });
  }));

  router.get('/workers/:workerId/usage', requireAuth, attachDbUser, requireCompany, asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const wid = req.params.workerId;
    const [lt, pe] = await Promise.all([
      db.select().from(lots).where(and(eq(lots.companyId, cid), eq(lots.cutterId, wid))),
      db.select().from(productionEntries).where(and(eq(productionEntries.companyId, cid), eq(productionEntries.workerId, wid))),
    ]);
    res.json({ lot_count: lt.length, entry_count: pe.length });
  }));

  router.post('/workers', requireAuth, attachDbUser, requireCompany, requirePerm('manageWorkers'), asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const b = req.body || {};
    const primaryCat = String(b.primary_category || 'STITCHER') as WorkerCategory;
    const stages = Array.isArray(b.eligible_stages) && b.eligible_stages.length > 0
      ? b.eligible_stages
      : [Object.entries(STAGE_CATEGORY_MAP).find(([, cat]) => cat === primaryCat)?.[0] || 'STITCHING'];
    const id = genId('wrk');
    await db.insert(workers).values({
      id,
      companyId: cid,
      code: String(b.code || `W-${Date.now().toString().slice(-4)}`).trim(),
      name: String(b.name || '').trim(),
      primaryCategory: primaryCat,
      eligibleStages: stages,
      phone: String(b.phone || ''),
      preferredPaymentMode: b.preferred_payment_mode ? String(b.preferred_payment_mode) : null,
      cutterLotRangeStart: b.cutter_lot_range_start ?? null,
      cutterLotRangeEnd: b.cutter_lot_range_end ?? null,
    });
    res.status(201).json({ worker_id: id });
  }));

  router.patch('/workers/:workerId', requireAuth, attachDbUser, requireCompany, requirePerm('manageWorkers'), asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const b = req.body || {};
    await db
      .update(workers)
      .set({
        code: b.code,
        name: b.name,
        primaryCategory: b.primary_category,
        eligibleStages: Array.isArray(b.eligible_stages) ? b.eligible_stages : undefined,
        phone: b.phone,
        preferredPaymentMode: 'preferred_payment_mode' in b ? (b.preferred_payment_mode ? String(b.preferred_payment_mode) : null) : undefined,
        cutterLotRangeStart: b.cutter_lot_range_start !== undefined ? b.cutter_lot_range_start : undefined,
        cutterLotRangeEnd: b.cutter_lot_range_end !== undefined ? b.cutter_lot_range_end : undefined,
        updatedAt: new Date(),
      })
      .where(and(eq(workers.companyId, cid), eq(workers.id, req.params.workerId)));
    res.json({ updated: true });
  }));

  router.post('/workers/:workerId/toggle-active', requireAuth, attachDbUser, requireCompany, requirePerm('manageWorkers'), asyncRoute(async (req, res) => {
    const [w] = await db.select().from(workers).where(and(eq(workers.companyId, req.activeCompanyId!), eq(workers.id, req.params.workerId)));
    if (!w) return res.status(404).json({ error: 'Not found' });
    await db.update(workers).set({ active: !w.active }).where(eq(workers.id, w.id));
    res.json({ active: w.active ? 0 : 1 });
  }));

  router.delete('/workers/:workerId', requireAuth, attachDbUser, requireCompany, requirePerm('manageWorkers'), asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const wid = req.params.workerId;
    const entries = await db.select().from(productionEntries).where(and(eq(productionEntries.companyId, cid), eq(productionEntries.workerId, wid)));
    if (entries.length > 0) return res.status(409).json({ error: 'Cannot delete worker with production history. Deactivate instead.' });
    await db.delete(workers).where(and(eq(workers.companyId, cid), eq(workers.id, wid)));
    res.json({ deleted: true });
  }));

  router.get('/workers/:workerId/ledger', requireAuth, attachDbUser, requireCompany, asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const wid = req.params.workerId;
    const allWorkers = await serializeWorkers(cid);
    const worker = allWorkers.find((w) => w.worker_id === wid);
    if (!worker) return res.status(404).json({ error: 'Worker not found' });

    const [earnings, holds, advances, payments, lotRows, prodRows] = await Promise.all([
      db.select().from(workerEarningsLedger).where(and(eq(workerEarningsLedger.companyId, cid), eq(workerEarningsLedger.workerId, wid))).orderBy(desc(workerEarningsLedger.createdAt)),
      db.select().from(workerLotHolds).where(and(eq(workerLotHolds.companyId, cid), eq(workerLotHolds.workerId, wid))).orderBy(desc(workerLotHolds.createdAt)),
      db.select().from(workerAdvances).where(and(eq(workerAdvances.companyId, cid), eq(workerAdvances.workerId, wid))).orderBy(desc(workerAdvances.advanceDate)),
      db.select().from(workerPayments).where(and(eq(workerPayments.companyId, cid), eq(workerPayments.workerId, wid))).orderBy(desc(workerPayments.paymentDate)),
      db.select().from(lots).where(eq(lots.companyId, cid)),
      db.select().from(products).where(eq(products.companyId, cid)),
    ]);
    const lotMap = new Map(lotRows.map((l) => [l.id, l]));
    const prodMap = new Map(prodRows.map((p) => [p.id, p]));

    res.json({
      worker,
      earnings: earnings.map((e) => ({
        earning_id: e.id,
        worker_name: worker.name,
        primary_category: worker.primary_category,
        product_name: prodMap.get(e.productId)?.name || '',
        lot_number: lotMap.get(e.lotId)?.lotNumber || '',
        lot_status: lotMap.get(e.lotId)?.status || '',
        stage: e.stage,
        source_type: e.sourceType,
        qty: e.qty,
        rate_basis: e.rateBasis,
        rate_snapshot: Number(e.rateSnapshot),
        rate_explain: e.rateExplain,
        gross_amount: Number(e.grossAmount),
        net_amount: Number(e.netAmount),
        held_amount: Number(e.heldAmount),
        per_piece_held_amount: Number(e.perPieceHeldAmount),
        per_lot_held_amount: Number(e.perLotHeldAmount),
        payable_amount: Number(e.payableAmount),
        paid_amount: Number(e.paidAmount),
        status: e.status,
        created_at: e.createdAt.toISOString(),
      })),
      holds: holds.map((h) => ({
        hold_id: h.id,
        worker_name: worker.name,
        product_name: prodMap.get(h.productId)?.name || '',
        lot_number: lotMap.get(h.lotId)?.lotNumber || '',
        stage: h.stage,
        original_qty: h.originalQty,
        unresolved_qty: h.unresolvedQty,
        gross_amount: Number(h.grossAmount),
        held_amount: Number(h.heldAmount),
        per_piece_hold_amount: Number(h.perPieceHoldAmount),
        per_lot_hold_amount: Number(h.perLotHoldAmount),
        per_piece_reason: h.perPieceReason,
        per_lot_reason: h.perLotReason,
        other_reason: h.otherReason,
        release_condition: h.releaseCondition,
        status: h.status,
      })),
      advances: advances.map((a) => ({
        advance_id: a.id,
        amount: Number(a.amount),
        recovered_amount: Number(a.recoveredAmount),
        remaining_amount: Number(a.remainingAmount),
        payment_mode: a.paymentMode,
        reference: a.reference,
        advance_date: a.advanceDate.toISOString(),
        status: a.status,
      })),
      payments: payments.map((p) => ({
        payment_id: p.id,
        total_paid: Number(p.totalPaid),
        advance_recovered: Number(p.advanceRecovered),
        payment_mode: p.paymentMode,
        reference: p.reference,
        payment_date: p.paymentDate.toISOString(),
        sync_status: p.syncStatus,
      })),
    });
  }));

  // =========================================================================
  // 7. LOTS, STAGE WORK & PACKING 3-WAY INSPECTION SPLIT
  // =========================================================================
  async function checkCompletionGates(cid: string, lotRow: typeof lots.$inferSelect) {
    const wf = lotRow.snapshotMeta?.workflow ?? { CUTTING: true, PRINTING: true, STITCHING: true, PACKING: true };
    const reqStages: ProductionStage[] = (['CUTTING', 'PRINTING', 'STITCHING', 'PACKING'] as ProductionStage[]).filter(
      (s) => wf[s] !== false
    );
    const entries = await db
      .select()
      .from(productionEntries)
      .where(and(eq(productionEntries.lotId, lotRow.id), ne(productionEntries.status, 'REVERSED')));
    const recorded = new Set(entries.map((e) => e.stage));
    const blockers: string[] = [];
    const missing = reqStages.filter((s) => !recorded.has(s));
    if (missing.length > 0) blockers.push(`Missing stage output: ${missing.join(', ')}`);

    const openBal = await db
      .select()
      .from(packerPieceBalances)
      .where(and(eq(packerPieceBalances.companyId, cid), eq(packerPieceBalances.lotId, lotRow.id), ne(packerPieceBalances.status, 'RECONCILED')));
    const openPackerQty = openBal.reduce((a, b) => a + b.outstandingQty, 0);
    if (openPackerQty > 0) blockers.push(`${openPackerQty} physical piece(s) outstanding with Packer`);

    const openAlts = await db
      .select()
      .from(alterations)
      .where(and(eq(alterations.companyId, cid), eq(alterations.lotId, lotRow.id), ne(alterations.status, 'CORRECTED_RETURNED')));
    const openAltQty = openAlts.reduce((a, al) => a + Math.max(0, al.qty - al.returnedQty), 0);
    if (openAltQty > 0) blockers.push(`${openAltQty} piece(s) pending alteration through Stitching`);

    return { eligible: blockers.length === 0, blockers };
  }

  router.get('/lots', requireAuth, attachDbUser, requireCompany, asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const [lotRows, prodRows, workerRows, entryRows, balRows, altRows, defRows, ledgerRows] = await Promise.all([
      db.select().from(lots).where(eq(lots.companyId, cid)).orderBy(desc(lots.createdAt)),
      db.select().from(products).where(eq(products.companyId, cid)),
      db.select().from(workers).where(eq(workers.companyId, cid)),
      db.select().from(productionEntries).where(eq(productionEntries.companyId, cid)).orderBy(asc(productionEntries.createdAt)),
      db.select().from(packerPieceBalances).where(and(eq(packerPieceBalances.companyId, cid), ne(packerPieceBalances.status, 'RECONCILED'))),
      db.select().from(alterations).where(and(eq(alterations.companyId, cid), ne(alterations.status, 'CORRECTED_RETURNED'))),
      db.select().from(defects).where(eq(defects.companyId, cid)),
      db.select().from(workerEarningsLedger).where(and(eq(workerEarningsLedger.companyId, cid), ne(workerEarningsLedger.status, 'REVERSED'))),
    ]);

    const prodMap = new Map(prodRows.map((p) => [p.id, p]));
    const workerMap = new Map(workerRows.map((w) => [w.id, w]));

    const result = lotRows.map((l) => {
      const prod = prodMap.get(l.productId);
      const cutter = l.cutterId ? workerMap.get(l.cutterId) : undefined;
      const lotActiveEntries = entryRows.filter((e) => e.lotId === l.id && e.status !== 'REVERSED');
      const lotOpenBalances = balRows.filter((b) => b.lotId === l.id);
      const lotOpenAlts = altRows.filter((a) => a.lotId === l.id);

      // Compute completion gate in memory (eliminates N+1 queries per lot)
      const wf = l.snapshotMeta?.workflow ?? { CUTTING: true, PRINTING: true, STITCHING: true, PACKING: true };
      const reqStages: ProductionStage[] = (['CUTTING', 'PRINTING', 'STITCHING', 'PACKING'] as ProductionStage[]).filter(
        (s) => wf[s] !== false
      );
      const recordedStages = new Set(lotActiveEntries.map((e) => e.stage));
      const blockers: string[] = [];
      const missing = reqStages.filter((s) => !recordedStages.has(s));
      if (missing.length > 0) blockers.push(`Missing stage output: ${missing.join(', ')}`);
      const packerOutstanding = lotOpenBalances.reduce((a, b) => a + b.outstandingQty, 0);
      if (packerOutstanding > 0) blockers.push(`${packerOutstanding} physical piece(s) outstanding with Packer`);
      const pendingAlteration = lotOpenAlts.reduce((a, r) => a + Math.max(0, r.qty - r.returnedQty), 0);
      if (pendingAlteration > 0) blockers.push(`${pendingAlteration} piece(s) pending alteration through Stitching`);
      const gate = { eligible: blockers.length === 0, blockers };

      const stageProgress: Record<ProductionStage, number> = {
        CUTTING: 0,
        PRINTING: 0,
        STITCHING: 0,
        PACKING: 0,
      };
      for (const e of lotActiveEntries) {
        const st = e.stage as ProductionStage;
        if (st in stageProgress) {
          stageProgress[st] += Number(e.assignedQty || e.acceptedQty || 0);
        }
      }
      const lotTotalEntries = entryRows.filter((e) => e.lotId === l.id).length;
      const lotTotalLedger = ledgerRows.filter((e) => e.lotId === l.id).length;
      const lotDefects = defRows.filter((d) => d.lotId === l.id).reduce((a, d) => a + d.qty, 0);
      const canDelete =
        lotTotalEntries === 0 &&
        lotOpenBalances.length === 0 &&
        lotOpenAlts.length === 0 &&
        lotTotalLedger === 0 &&
        lotDefects === 0 &&
        l.status !== 'COMPLETED' &&
        l.status !== 'CLOSED';

      return {
        lot_id: l.id,
        lot_number: l.lotNumber,
        product_id: l.productId,
        product_name: prod?.name || '',
        product_sku: prod?.sku || '',
        product_group_id: l.productGroupId ?? prod?.productGroupId ?? null,
        size_group_id: l.sizeGroupId ?? prod?.sizeGroupId ?? null,
        default_defect_rule_id: prod?.defaultDefectRuleId ?? null,
        cutter_id: l.cutterId,
        cutter_name: cutter?.name || null,
        cutter_code: cutter?.code || null,
        cutter_lot_range_start: cutter?.cutterLotRangeStart ?? null,
        cutter_lot_range_end: cutter?.cutterLotRangeEnd ?? null,
        printing_applicable: l.snapshotMeta?.printing_applicable ? 1 : 0,
        workflow: wf,
        size_group_name: l.snapshotMeta?.size_group_name || prod?.sizeGroupName || '',
        status: l.status,
        planned_qty: l.plannedQty,
        total_pieces: l.totalPieces,
        total_dozens: Number(l.totalDozens),
        sizes: l.sizesQty,
        rate_snapshot: l.snapshotRates,
        snapshot_meta: {
          printing_applicable: l.snapshotMeta?.printing_applicable ? 1 : 0,
          workflow_json: l.snapshotMeta?.workflow,
          size_mode: l.snapshotMeta?.size_mode,
          ordered_sizes: l.snapshotMeta?.ordered_sizes,
          alteration_hold_enabled: l.snapshotMeta?.alteration_hold_enabled ? 1 : 0,
          alteration_hold_qty_cap: l.snapshotMeta?.alteration_hold_qty_cap ?? null,
          size_group_name: l.snapshotMeta?.size_group_name,
        },
        stage_progress: stageProgress,
        active_entries_count: lotActiveEntries.length,
        can_delete: canDelete,
        assignments: entryRows
          .filter((e) => e.lotId === l.id)
          .map((e) => ({
            assignment_id: e.id,
            stage: e.stage,
            worker_id: e.workerId,
            worker_name: workerMap.get(e.workerId)?.name || '',
            size_code: e.sizeCode,
            assigned_qty: e.assignedQty,
            accepted_qty: e.acceptedQty,
            alteration_qty: e.alterationQty,
            defective_qty: e.defectiveQty,
            eligible_qty: e.eligibleQty,
            rate_snapshot: Number(e.rateApplied),
            rate_basis_snapshot: e.rateBasis,
            gross_wage: Number(e.grossWage),
            status: e.status,
            reversal_reason: e.reversalReason,
          })),
        packer_outstanding: packerOutstanding,
        pending_alteration: pendingAlteration,
        defective_pieces: lotDefects,
        held_amount: round2(ledgerRows.filter((e) => e.lotId === l.id).reduce((a, e) => a.plus(dec(e.heldAmount)), new Decimal(0))),
        total_labour_cost: round2(ledgerRows.filter((e) => e.lotId === l.id).reduce((a, e) => a.plus(dec(e.netAmount)), new Decimal(0))),
        completion_gate: gate,
        notes: l.notes,
        created_at: l.createdAt.toISOString(),
        updated_at: l.updatedAt ? l.updatedAt.toISOString() : l.createdAt.toISOString(),
      };
    });

    res.json({ lots: result });
  }));

  router.post('/lots', requireAuth, attachDbUser, requireCompany, requirePerm('manageLots'), asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const comp = req.activeCompanyRow!;
    const idempKey = readIdempotencyKey(req);
    const idempHit = await lookupIdempotency(cid, 'CREATE_LOT', idempKey);
    if (idempHit) {
      return res.status(idempHit.responseStatus).json(idempHit.responseBody);
    }

    const b = req.body || {};
    const productId = String(b.product_id || '');
    const [prod] = await db.select().from(products).where(and(eq(products.companyId, cid), eq(products.id, productId)));
    if (!prod) return res.status(404).json({ error: 'Selected product not found in active company' });
    if (!prod.active || prod.status !== 'ACTIVE') {
      return res.status(422).json({ error: `Product "${prod.name}" is ${prod.status}. Only ACTIVE products can be used for new lots.`, code: 'PRODUCT_NOT_ACTIVE' });
    }

    const sizesObj: Record<string, number> = {};
    if (b.sizes && typeof b.sizes === 'object') {
      for (const [k, v] of Object.entries(b.sizes)) {
        const q = Math.floor(Number(v || 0));
        if (q > 0) sizesObj[k] = q;
      }
    }
    const plannedQty = Object.values(sizesObj).reduce((a, q) => a + q, 0) || Math.floor(Number(b.planned_qty || 0));
    if (plannedQty <= 0) return res.status(400).json({ error: 'Total planned pieces must exceed zero' });

    const customLotRaw = String(b.lot_number || '').trim().toUpperCase();
    let cutterRow: typeof workers.$inferSelect | null = null;
    if (b.cutter_id) {
      const [found] = await db.select().from(workers).where(and(eq(workers.companyId, cid), eq(workers.id, String(b.cutter_id))));
      if (!found) return res.status(404).json({ error: 'Selected Cutter not found' });
      if (!found.active) {
        return res.status(422).json({ error: `Worker "${found.name}" is inactive and cannot be assigned to a new lot.`, code: 'CUTTER_INACTIVE' });
      }
      if (found.primaryCategory !== 'CUTTER') {
        return res.status(422).json({ error: `Worker "${found.name}" is a ${found.primaryCategory}, not a CUTTER.`, code: 'INVALID_CUTTER_ROLE' });
      }
      cutterRow = found;
    }

    const grp = prod.productGroupId
      ? (await db.select().from(productGroups).where(eq(productGroups.id, prod.productGroupId)))[0]
      : undefined;
    const grpRates = grp
      ? await db.select().from(productGroupStageRates).where(and(eq(productGroupStageRates.companyId, cid), eq(productGroupStageRates.productGroupId, grp.id), eq(productGroupStageRates.active, true)))
      : [];
    const prRates = await db.select().from(productRates).where(and(eq(productRates.companyId, cid), eq(productRates.productId, prod.id), eq(productRates.active, true)));

    let snapshot: ReturnType<typeof buildLotSnapshot>;
    try {
      snapshot = buildLotSnapshot({
        product: prod,
        groupName: grp?.name ?? null,
        groupRates: grpRates.map((r) => ({
          id: r.id,
          stage: r.stage as ProductionStage,
          workerCategory: r.workerCategory as WorkerCategory,
          rateBasis: r.rateBasis as RateBasis,
          rate: r.rate,
          alterationRate: r.alterationRate,
        })),
        productRates: prRates.map((r) => ({
          id: r.id,
          stage: r.stage as ProductionStage,
          workerCategory: r.workerCategory as WorkerCategory,
          workerId: r.workerId,
          sizeCode: r.sizeCode,
          pricingMode: r.pricingMode as RatePricingMode,
          rateBasis: r.rateBasis as RateBasis,
          rate: r.rate,
          deltaAmount: r.deltaAmount,
          deltaBasis: (r.deltaBasis as RateBasis | null) ?? null,
          overrideReason: r.overrideReason,
          alterationRate: r.alterationRate,
        })),
      });
    } catch (err) {
      return res.status(422).json({
        error: err instanceof Error ? err.message : 'Product rates are incomplete for lot creation',
        code: 'RATE_NOT_CONFIGURED',
      });
    }

    const id = genId('lot');
    const totalDozensDec = new Decimal(plannedQty).div(12);
    const cutterOverrideReason = String(b.override_reason || '').trim();

    const txResult = await db.transaction(async (tx) => {
      let lotNumber = customLotRaw;
      if (!lotNumber) {
        const existingRows = await tx
          .select({ lotNumber: lots.lotNumber })
          .from(lots)
          .where(eq(lots.companyId, cid));
        const existingSet = new Set(existingRows.map((r) => r.lotNumber.toLowerCase()));
        // Lock the company row atomically so parallel requests serialize cleanly
        const [compRow] = await tx
          .select({ lotPrefix: companies.lotPrefix, nextLotSeq: companies.nextLotSeq })
          .from(companies)
          .where(eq(companies.id, cid))
          .for('update');
        const prefix = compRow?.lotPrefix || comp.lotPrefix || 'LOT';
        let seq = Number(compRow?.nextLotSeq ?? comp.nextLotSeq ?? 1);
        while (existingSet.has(`${prefix}-${String(seq).padStart(3, '0')}`.toLowerCase())) {
          seq += 1;
        }
        lotNumber = `${prefix}-${String(seq).padStart(3, '0')}`;
        // Save sequence increment only after cutter range checks pass below
        (tx as unknown as { __nextLotSeq?: number }).__nextLotSeq = seq + 1;
      }

      const [dup] = await tx
        .select({ id: lots.id })
        .from(lots)
        .where(and(eq(lots.companyId, cid), sql`lower(${lots.lotNumber}) = lower(${lotNumber})`))
        .limit(1);
      if (dup) {
        return {
          status: 409 as const,
          body: { error: `Lot number "${lotNumber}" already exists in this company.`, code: 'DUPLICATE_LOT_NUMBER' },
        };
      }

      let cutterOverrideUsed = false;
      let cutterWarning: string | null = null;
      if (cutterRow) {
        const numericMatch = lotNumber.match(/(\d+)$/);
        const lotNumVal = numericMatch ? Number(numericMatch[1]) : null;
        const isOutOfRange =
          lotNumVal !== null &&
          cutterRow.cutterLotRangeStart !== null &&
          cutterRow.cutterLotRangeEnd !== null &&
          (lotNumVal < cutterRow.cutterLotRangeStart || lotNumVal > cutterRow.cutterLotRangeEnd);

        if (isOutOfRange) {
          if (comp.cutterRangeMode === 'STRICT') {
            if (!Boolean(b.allow_override)) {
              return {
                status: 422 as const,
                body: {
                  error: `Lot #${lotNumVal} is outside ${cutterRow.name}'s assigned Cutter range (${cutterRow.cutterLotRangeStart}-${cutterRow.cutterLotRangeEnd})`,
                  code: 'CUTTER_RANGE_VIOLATION',
                  can_override: hasSupervisorPrivilege(req, 'overrideWorkflowWarnings'),
                },
              };
            }
            if (!hasSupervisorPrivilege(req, 'overrideWorkflowWarnings')) {
              return {
                status: 403 as const,
                body: { error: 'Supervisor permission required to override Cutter range', code: 'OVERRIDE_FORBIDDEN' },
              };
            }
            if (cutterOverrideReason.length < 5) {
              return {
                status: 400 as const,
                body: { error: 'A written override reason (at least 5 characters) is required for Cutter range override' },
              };
            }
            cutterOverrideUsed = true;
          } else {
            cutterWarning = `Lot #${lotNumVal} is outside ${cutterRow.name}'s assigned range (${cutterRow.cutterLotRangeStart}-${cutterRow.cutterLotRangeEnd}).`;
          }
        }
      }

      await tx.insert(lots).values({
        id,
        companyId: cid,
        lotNumber,
        productId: prod.id,
        productGroupId: prod.productGroupId ?? null,
        sizeGroupId: prod.sizeGroupId ?? null,
        cutterId: cutterRow?.id || null,
        plannedQty,
        totalPieces: plannedQty,
        totalDozens: str4(totalDozensDec),
        orderedSizes: getProductOrderedSizes(prod),
        sizesQty: sizesObj,
        status: 'IN_PROGRESS',
        snapshotRates: snapshot.snapshotRates,
        snapshotMeta: snapshot.snapshotMeta,
        notes: String(b.notes || ''),
      });
      const nextSeqToSave = (tx as unknown as { __nextLotSeq?: number }).__nextLotSeq;
      if (nextSeqToSave) {
        await tx.update(companies).set({ nextLotSeq: nextSeqToSave }).where(eq(companies.id, cid));
      }

      const respBody = {
        lot_id: id,
        lot_number: lotNumber,
        total_pieces: plannedQty,
        total_dozens: round2(totalDozensDec),
        ...(cutterWarning ? { cutter_warning: cutterWarning } : {}),
      };
      await storeIdempotency(tx, cid, 'CREATE_LOT', idempKey, 201, respBody);
      return { status: 201 as const, body: respBody, lotNumber, cutterOverrideUsed };
    });

    if (txResult.status !== 201) {
      return res.status(txResult.status).json(txResult.body);
    }

    await logAudit(cid, req.dbUser!.id, txResult.cutterOverrideUsed ? 'CUTTER_RANGE_OVERRIDE' : 'CREATE_LOT', 'LOT', id, {
      lot_number: txResult.lotNumber,
      planned_qty: plannedQty,
      ...(txResult.cutterOverrideUsed
        ? { override_used: true, override_type: 'CUTTER_RANGE', override_reason: cutterOverrideReason }
        : {}),
    });
    res.status(201).json(txResult.body);
  }));

  router.patch('/lots/:lotId', requireAuth, attachDbUser, requireCompany, requirePerm('manageLots'), asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const comp = req.activeCompanyRow!;
    const lotId = req.params.lotId;
    const b = req.body || {};

    const outcome = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM lots WHERE id = ${lotId} AND company_id = ${cid} FOR UPDATE`);
      const [lot] = await tx.select().from(lots).where(and(eq(lots.companyId, cid), eq(lots.id, lotId)));
      if (!lot) return { status: 404 as const, body: { error: 'Lot not found' } };

      const isLocked = lot.status === 'COMPLETED' || lot.status === 'CLOSED';
      const updates: Partial<typeof lots.$inferInsert> = { updatedAt: new Date() };
      const changed: Record<string, unknown> = {};

      if (b.notes !== undefined) {
        updates.notes = String(b.notes || '').slice(0, 500);
        changed.notes = updates.notes;
      }

      if (b.sizes !== undefined) {
        if (isLocked) {
          return {
            status: 422 as const,
            body: { error: `Lot ${lot.lotNumber} is ${lot.status}; sizes cannot be changed.`, code: 'LOT_LOCKED' },
          };
        }
        const [entries, bals, alts, defs, ledger] = await Promise.all([
          tx.select({ id: productionEntries.id }).from(productionEntries).where(eq(productionEntries.lotId, lotId)).limit(1),
          tx.select({ id: packerPieceBalances.id }).from(packerPieceBalances).where(eq(packerPieceBalances.lotId, lotId)).limit(1),
          tx.select({ id: alterations.id }).from(alterations).where(eq(alterations.lotId, lotId)).limit(1),
          tx.select({ id: defects.id }).from(defects).where(eq(defects.lotId, lotId)).limit(1),
          tx.select({ id: workerEarningsLedger.id }).from(workerEarningsLedger).where(eq(workerEarningsLedger.lotId, lotId)).limit(1),
        ]);
        if (entries.length > 0 || bals.length > 0 || alts.length > 0 || defs.length > 0 || ledger.length > 0) {
          return {
            status: 422 as const,
            body: {
              error: 'Cannot edit sizes or planned quantities after production activity has started on this lot.',
              code: 'LOT_IN_USE',
            },
          };
        }
        const nextSizes: Record<string, number> = {};
        if (b.sizes && typeof b.sizes === 'object') {
          for (const [k, v] of Object.entries(b.sizes)) {
            const q = Math.floor(Number(v || 0));
            if (q > 0) nextSizes[k] = q;
          }
        }
        const nextPlanned = Object.values(nextSizes).reduce((sum, q) => sum + q, 0);
        if (nextPlanned <= 0) {
          return { status: 400 as const, body: { error: 'Total planned pieces must exceed zero.' } };
        }
        updates.sizesQty = nextSizes;
        updates.plannedQty = nextPlanned;
        updates.totalPieces = nextPlanned;
        updates.totalDozens = str4(new Decimal(nextPlanned).div(12));
        changed.previous_planned_qty = lot.plannedQty;
        changed.planned_qty = nextPlanned;
        changed.sizes = nextSizes;
      }

      if (b.cutter_id !== undefined) {
        const nextCutterId = String(b.cutter_id || '').trim();
        if (!nextCutterId) {
          return { status: 400 as const, body: { error: 'Assigned Cutter cannot be empty.' } };
        }
        if (isLocked && nextCutterId !== lot.cutterId) {
          return {
            status: 422 as const,
            body: { error: `Lot ${lot.lotNumber} is ${lot.status}; assigned Cutter cannot be changed.`, code: 'LOT_LOCKED' },
          };
        }
        const [cutter] = await tx.select().from(workers).where(and(eq(workers.companyId, cid), eq(workers.id, nextCutterId)));
        if (!cutter) return { status: 404 as const, body: { error: 'Selected Cutter not found' } };
        if (!cutter.active) return { status: 422 as const, body: { error: `Worker "${cutter.name}" is inactive.`, code: 'CUTTER_INACTIVE' } };
        if (cutter.primaryCategory !== 'CUTTER') {
          return { status: 422 as const, body: { error: `Worker "${cutter.name}" is a ${cutter.primaryCategory}, not a CUTTER.`, code: 'INVALID_CUTTER_ROLE' } };
        }

        const numericMatch = lot.lotNumber.match(/(\d+)$/);
        const lotNumVal = numericMatch ? Number(numericMatch[1]) : null;
        const isOutOfRange =
          lotNumVal !== null &&
          cutter.cutterLotRangeStart !== null &&
          cutter.cutterLotRangeEnd !== null &&
          (lotNumVal < cutter.cutterLotRangeStart || lotNumVal > cutter.cutterLotRangeEnd);

        if (comp.cutterRangeMode === 'STRICT' && isOutOfRange && nextCutterId !== lot.cutterId) {
          const overrideReason = String(b.override_reason || '').trim();
          if (!Boolean(b.allow_override)) {
            return {
              status: 422 as const,
              body: {
                error: `Lot #${lotNumVal} is outside ${cutter.name}'s assigned Cutter range (${cutter.cutterLotRangeStart}-${cutter.cutterLotRangeEnd})`,
                code: 'CUTTER_RANGE_VIOLATION',
                can_override: hasSupervisorPrivilege(req, 'overrideWorkflowWarnings'),
              },
            };
          }
          if (!hasSupervisorPrivilege(req, 'overrideWorkflowWarnings')) {
            return { status: 403 as const, body: { error: 'Supervisor permission required to override Cutter range' } };
          }
          if (overrideReason.length < 5) {
            return { status: 400 as const, body: { error: 'Enter a written override reason (at least 5 characters).' } };
          }
          changed.cutter_override_reason = overrideReason;
        }

        updates.cutterId = cutter.id;
        changed.previous_cutter_id = lot.cutterId;
        changed.cutter_id = cutter.id;
        changed.cutter_name = cutter.name;
      }

      await tx.update(lots).set(updates).where(and(eq(lots.companyId, cid), eq(lots.id, lotId)));
      await tx.insert(companyAuditLogs).values({
        id: genId('aud'),
        companyId: cid,
        actorUserId: req.dbUser!.id,
        action: 'UPDATE_LOT',
        entityType: 'LOT',
        entityId: lotId,
        details: { lot_number: lot.lotNumber, ...changed },
      });
      return { status: 200 as const, body: { updated: true, lot_id: lotId } };
    });

    res.status(outcome.status).json(outcome.body);
  }));

  router.delete('/lots/:lotId', requireAuth, attachDbUser, requireCompany, requirePerm('manageLots'), asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const lotId = req.params.lotId;

    const outcome = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM lots WHERE id = ${lotId} AND company_id = ${cid} FOR UPDATE`);
      const [lot] = await tx.select().from(lots).where(and(eq(lots.companyId, cid), eq(lots.id, lotId)));
      if (!lot) return { status: 404 as const, body: { error: 'Lot not found' } };
      if (lot.status === 'COMPLETED' || lot.status === 'CLOSED') {
        return { status: 422 as const, body: { error: 'Completed lots cannot be deleted.', code: 'LOT_LOCKED' } };
      }

      const [entries, bals, alts, defs, ledger] = await Promise.all([
        tx.select({ id: productionEntries.id }).from(productionEntries).where(eq(productionEntries.lotId, lotId)).limit(1),
        tx.select({ id: packerPieceBalances.id }).from(packerPieceBalances).where(eq(packerPieceBalances.lotId, lotId)).limit(1),
        tx.select({ id: alterations.id }).from(alterations).where(eq(alterations.lotId, lotId)).limit(1),
        tx.select({ id: defects.id }).from(defects).where(eq(defects.lotId, lotId)).limit(1),
        tx.select({ id: workerEarningsLedger.id }).from(workerEarningsLedger).where(eq(workerEarningsLedger.lotId, lotId)).limit(1),
      ]);

      if (entries.length > 0 || bals.length > 0 || alts.length > 0 || defs.length > 0 || ledger.length > 0) {
        return {
          status: 422 as const,
          body: {
            error: 'Cannot delete a lot that already has production entries, packer balances, alterations, defects, or worker earnings.',
            code: 'LOT_IN_USE',
          },
        };
      }

      await tx.delete(lots).where(and(eq(lots.companyId, cid), eq(lots.id, lotId)));
      await tx.insert(companyAuditLogs).values({
        id: genId('aud'),
        companyId: cid,
        actorUserId: req.dbUser!.id,
        action: 'DELETE_LOT',
        entityType: 'LOT',
        entityId: lotId,
        details: { lot_number: lot.lotNumber, planned_qty: lot.plannedQty },
      });
      return { status: 200 as const, body: { deleted: true, lot_id: lotId } };
    });

    res.status(outcome.status).json(outcome.body);
  }));

  router.post('/lots/:lotId/stage-work/preview', requireAuth, attachDbUser, requireCompany, asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const [lot] = await db.select().from(lots).where(and(eq(lots.companyId, cid), eq(lots.id, req.params.lotId)));
    if (!lot) return res.status(404).json({ error: 'Lot not found' });

    const stage = String(req.body?.stage || 'STITCHING') as ProductionStage;
    const workerId = String(req.body?.worker_id || '');
    const sizeCode = String(req.body?.size_code || 'ALL');
    const eligibleQty = Math.max(0, Number(req.body?.eligible_qty || 0));
    const altQty = Math.max(0, Number(req.body?.alteration_qty || 0));

    const [worker] = await db.select().from(workers).where(and(eq(workers.companyId, cid), eq(workers.id, workerId)));
    const [prod] = await db.select().from(products).where(eq(products.id, lot.productId));
    const overrides = await db.select().from(holdRuleOverrides).where(and(eq(holdRuleOverrides.companyId, cid), eq(holdRuleOverrides.active, true)));

    let snapRate;
    try {
      snapRate = resolveRateFromLotSnapshot(lot.snapshotRates, { stage, workerId, sizeCode });
    } catch (err) {
      return res.status(422).json({ error: err instanceof Error ? err.message : 'Rate missing', code: 'RATE_NOT_CONFIGURED' });
    }

    const gross = calculateStageWage(eligibleQty, snapRate.rate, snapRate.rate_basis);
    const policy = resolveEffectiveHoldPolicy({
      companyDefaults: {
        perPieceHoldEnabled: req.activeCompanyRow!.perPieceHoldEnabled,
        perLotHoldEnabled: req.activeCompanyRow!.perLotHoldEnabled,
        defaultPerPieceHold: req.activeCompanyRow!.defaultPerPieceHold,
        defaultPerLotHoldPct: req.activeCompanyRow!.defaultPerLotHoldPct,
      },
      overrides,
      productGroupId: prod?.productGroupId ?? lot.snapshotMeta?.product_group_id,
      workerCategory: worker?.primaryCategory ?? STAGE_CATEGORY_MAP[stage],
      stage,
      productId: lot.productId,
      workerId,
    });

    const hold = computeHoldBreakdown({
      policy,
      netAmount: gross,
      grossAmount: gross,
      paidAmount: 0,
      qtyEligible: eligibleQty,
      qtyUnresolved: stage === 'STITCHING' ? altQty : 0,
      rateSnapshot: snapRate.rate,
      rateBasis: snapRate.rate_basis,
      lotCompleted: lot.status === 'COMPLETED' || lot.status === 'CLOSED',
    });

    res.json({
      rate: snapRate,
      gross_amount: gross,
      estimated_held: hold.held_amount,
      estimated_payable: hold.payable_amount,
      release_condition: hold.release_condition,
    });
  }));

  router.get('/lots/:lotId/stitchers', requireAuth, attachDbUser, requireCompany, asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const entries = await db
      .select({ pe: productionEntries, w: workers })
      .from(productionEntries)
      .innerJoin(workers, eq(productionEntries.workerId, workers.id))
      .where(
        and(
          eq(productionEntries.companyId, cid),
          eq(productionEntries.lotId, req.params.lotId),
          eq(productionEntries.stage, 'STITCHING'),
          ne(productionEntries.status, 'REVERSED')
        )
      );

    // Aggregate total stitched quantity per worker instead of overwriting duplicate rows
    const aggregated = new Map<string, { worker_id: string; worker_name: string; worker_code: string; qty: number }>();
    for (const r of entries) {
      const existing = aggregated.get(r.w.id);
      if (existing) {
        existing.qty += Number(r.pe.assignedQty || 0);
      } else {
        aggregated.set(r.w.id, {
          worker_id: r.w.id,
          worker_name: r.w.name,
          worker_code: r.w.code,
          qty: Number(r.pe.assignedQty || 0),
        });
      }
    }

    res.json({
      stitchers: Array.from(aggregated.values()).sort((a, b) => b.qty - a.qty || a.worker_name.localeCompare(b.worker_name)),
    });
  }));

  // Shared transactional stage work handler (CUTTING, PRINTING, STITCHING)
  const recordStageWorkHandler = asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const lotId = req.params.lotId || String(req.body?.lot_id || '');
    const stage = String(req.body?.stage || '') as ProductionStage;
    const workerId = String(req.body?.worker_id || '');
    const sizeCode = String(req.body?.size_code || 'ALL');
    const qty = Math.floor(Number(req.body?.eligible_qty ?? req.body?.qty ?? 0));

    if (!lotId || !workerId || qty <= 0) {
      return res.status(400).json({ error: 'lot_id, worker_id, and positive quantity are required' });
    }
    if (!['CUTTING', 'PRINTING', 'STITCHING'].includes(stage)) {
      return res.status(400).json({ error: 'Stage work route supports CUTTING, PRINTING, STITCHING. Use packing-inspection for PACKING.' });
    }

    const idempKey = readIdempotencyKey(req);
    const idempHit = await lookupIdempotency(cid, 'STAGE_WORK', idempKey);
    if (idempHit) return res.status(idempHit.responseStatus).json(idempHit.responseBody);

    const allowWarningOverride = Boolean(req.body?.allow_warning_override);
    const overrideReason = String(req.body?.override_reason || '').trim();
    const canOverrideWarnings = hasSupervisorPrivilege(req, 'overrideWorkflowWarnings');

    const result = await db.transaction(async (tx) => {
      // Lock Lot row for concurrent overrun safety
      await tx.execute(sql`SELECT id FROM lots WHERE id = ${lotId} AND company_id = ${cid} FOR UPDATE`);
      const [lot] = await tx.select().from(lots).where(and(eq(lots.companyId, cid), eq(lots.id, lotId)));
      if (!lot) return { status: 404, body: { error: 'Lot not found' } };
      if (lot.status === 'COMPLETED' || lot.status === 'CLOSED') {
        return { status: 422, body: { error: `Lot ${lot.lotNumber} is ${lot.status} and locked for new production entries.`, code: 'LOT_LOCKED' } };
      }
      if (stage === 'PRINTING' && !lot.snapshotMeta?.workflow?.PRINTING) {
        return { status: 422, body: { error: 'Printing stage is skipped for this product', code: 'STAGE_SKIPPED' } };
      }

      const [worker] = await tx.select().from(workers).where(and(eq(workers.companyId, cid), eq(workers.id, workerId)));
      if (!worker || !worker.active) return { status: 404, body: { error: 'Active worker not found' } };
      if (!worker.eligibleStages.includes(stage)) {
        return { status: 422, body: { error: `${worker.name} is not eligible for ${stage}`, code: 'INELIGIBLE_WORKER_STAGE' } };
      }

      const existingEntries = await tx
        .select()
        .from(productionEntries)
        .where(and(eq(productionEntries.companyId, cid), eq(productionEntries.lotId, lotId), ne(productionEntries.status, 'REVERSED')));
      const stageTotals: Partial<Record<ProductionStage, number>> = {};
      for (const e of existingEntries) {
        stageTotals[e.stage as ProductionStage] = (stageTotals[e.stage as ProductionStage] ?? 0) + e.assignedQty;
      }
      const cumStageQty = stageTotals[stage] ?? 0;
      if (cumStageQty + qty > lot.plannedQty) {
        return {
          status: 422,
          body: {
            error: `${stage} quantity (${cumStageQty + qty}) exceeds Lot planned capacity (${lot.plannedQty} pcs)`,
            code: 'STAGE_QTY_EXCEEDED',
          },
        };
      }

      const existingSizeStageQty = existingEntries
        .filter((e) => e.stage === stage && e.sizeCode === sizeCode)
        .reduce((a, e) => a + e.assignedQty, 0);
      const warnings = evaluateStageFlowWarnings({
        stage,
        qty,
        sizeCode,
        workflow: lot.snapshotMeta?.workflow,
        lotSizes: lot.sizesQty,
        existingStageTotals: stageTotals,
        existingSizeStageQty,
      });

      if (warnings.length > 0) {
        if (!allowWarningOverride) {
          return {
            status: 409,
            body: {
              error: warnings.map((w) => w.message).join(' '),
              code: 'WORKFLOW_WARNING_OVERRIDE_REQUIRED',
              warnings,
              can_override: canOverrideWarnings,
            },
          };
        }
        if (!canOverrideWarnings) {
          return {
            status: 403,
            body: { error: 'Supervisor permission required to override stage-order or size warnings', code: 'OVERRIDE_FORBIDDEN' },
          };
        }
        if (!overrideReason) {
          return {
            status: 400,
            body: { error: 'Written supervisor override reason is required when bypassing workflow warnings' },
          };
        }
      }

      let snapRate;
      try {
        snapRate = resolveRateFromLotSnapshot(lot.snapshotRates, { stage, workerId, sizeCode });
      } catch (err) {
        return { status: 422, body: { error: err instanceof Error ? err.message : 'Rate missing', code: 'RATE_NOT_CONFIGURED' } };
      }

      const grossWage = calculateStageWage(qty, snapRate.rate, snapRate.rate_basis);
      const peId = genId('pe');
      const ledgerId = genId('wel');

      await tx.insert(productionEntries).values({
        id: peId,
        companyId: cid,
        lotId,
        stage,
        workerId,
        sizeCode,
        assignedQty: qty,
        acceptedQty: qty,
        eligibleQty: qty,
        rateApplied: str4(snapRate.rate),
        rateBasis: snapRate.rate_basis,
        rateSource: 'LOT_SNAPSHOT',
        rateExplain: snapRate.explain,
        grossWage: str2(grossWage),
      });

      await tx.insert(workerEarningsLedger).values({
        id: ledgerId,
        companyId: cid,
        lotId,
        productId: lot.productId,
        workerId,
        assignmentId: peId,
        productionEntryId: peId,
        stage,
        sourceType: 'STAGE_OUTPUT',
        sizeCode,
        qty,
        rateBasis: snapRate.rate_basis,
        rateSnapshot: str4(snapRate.rate),
        rateSource: 'LOT_SNAPSHOT',
        rateExplain: snapRate.explain,
        grossAmount: str2(grossWage),
        netAmount: str2(grossWage),
        payableAmount: str2(grossWage),
      });

      if (warnings.length > 0 && allowWarningOverride) {
        await tx.insert(companyAuditLogs).values({
          id: genId('aud'),
          companyId: cid,
          actorUserId: req.dbUser!.id,
          action: 'WORKFLOW_WARNING_OVERRIDE',
          entityType: 'PRODUCTION_ENTRY',
          entityId: peId,
          details: {
            lot_id: lotId,
            stage,
            size_code: sizeCode,
            qty,
            override_used: true,
            override_by_user_id: req.dbUser!.id,
            override_reason: overrideReason,
            warnings: warnings.map((w) => ({ code: w.code, message: w.message })),
          },
        });
      }

      await recalculateWorkerHolds(tx, cid, lotId);
      const respBody = { assignment_id: peId, earning_id: ledgerId, gross_amount: grossWage, warnings_overridden: warnings.length };
      await storeIdempotency(tx, cid, 'STAGE_WORK', idempKey, 201, respBody);
      return { status: 201, body: respBody };
    });

    res.status(result.status).json(result.body);
  });

  router.post('/lots/:lotId/stage-work', requireAuth, attachDbUser, requireCompany, requirePerm('manageProduction'), recordStageWorkHandler);
  router.post('/production/entries', requireAuth, attachDbUser, requireCompany, requirePerm('manageProduction'), recordStageWorkHandler);

  // Packing 3-Way Inspection Split handler
  const recordPackingHandler = asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const lotId = req.params.lotId || String(req.body?.lot_id || '');
    const b = req.body || {};
    const workerId = String(b.worker_id || '');
    const sizeCode = String(b.size_code || 'ALL');
    const assignedQty = Math.floor(Number(b.assigned_qty ?? b.input_qty ?? 0));
    const acceptedQty = Math.floor(Number(b.accepted_qty ?? 0));
    const alterationQty = Math.floor(Number(b.alteration_qty ?? 0));
    const defectiveQty = Math.floor(Number(b.defective_qty ?? 0));

    if (!lotId || !workerId || assignedQty <= 0) {
      return res.status(400).json({ error: 'lot_id, packer worker_id, and positive assigned_qty are required' });
    }
    if (acceptedQty < 0 || alterationQty < 0 || defectiveQty < 0 || acceptedQty + alterationQty + defectiveQty !== assignedQty) {
      return res.status(422).json({
        error: `Invalid Packing 3-way split: Input (${assignedQty}) must equal Accepted (${acceptedQty}) + Alteration (${alterationQty}) + Defective (${defectiveQty})`,
        code: 'INVALID_PACKING_SPLIT',
      });
    }

    const idempKey = readIdempotencyKey(req);
    const idempHit = await lookupIdempotency(cid, 'PACKING_INSPECTION', idempKey);
    if (idempHit) return res.status(idempHit.responseStatus).json(idempHit.responseBody);

    const allowWarningOverride = Boolean(b.allow_warning_override);
    const overrideReason = String(b.override_reason || '').trim();
    const canOverrideWarnings = hasSupervisorPrivilege(req, 'overrideWorkflowWarnings');

    const result = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM lots WHERE id = ${lotId} AND company_id = ${cid} FOR UPDATE`);
      const [lot] = await tx.select().from(lots).where(and(eq(lots.companyId, cid), eq(lots.id, lotId)));
      if (!lot) return { status: 404, body: { error: 'Lot not found' } };
      if (lot.status === 'COMPLETED' || lot.status === 'CLOSED') {
        return { status: 422, body: { error: `Lot ${lot.lotNumber} is ${lot.status} and locked for Packing inspection.`, code: 'LOT_LOCKED' } };
      }

      const [packer] = await tx.select().from(workers).where(and(eq(workers.companyId, cid), eq(workers.id, workerId)));
      if (!packer || !packer.active) {
        return { status: 422, body: { error: 'Packing 3-way inspection split requires an active PACKER worker', code: 'PACKER_INACTIVE' } };
      }
      if (packer.primaryCategory !== 'PACKER' || !packer.eligibleStages.includes('PACKING')) {
        return { status: 422, body: { error: 'Packing 3-way inspection split requires an active PACKING-eligible PACKER worker', code: 'PACKER_ONLY' } };
      }

      const existingEntries = await tx
        .select()
        .from(productionEntries)
        .where(and(eq(productionEntries.companyId, cid), eq(productionEntries.lotId, lotId), ne(productionEntries.status, 'REVERSED')));
      const stageTotals: Partial<Record<ProductionStage, number>> = {};
      for (const e of existingEntries) {
        stageTotals[e.stage as ProductionStage] = (stageTotals[e.stage as ProductionStage] ?? 0) + e.assignedQty;
      }
      const cumPackingInput = stageTotals.PACKING ?? 0;
      if (cumPackingInput + assignedQty > lot.plannedQty) {
        return {
          status: 422,
          body: {
            error: `Cumulative Packing input (${cumPackingInput + assignedQty}) exceeds Lot planned quantity (${lot.plannedQty})`,
            code: 'STAGE_QTY_EXCEEDED',
          },
        };
      }

      const existingSizePackingQty = existingEntries
        .filter((e) => e.stage === 'PACKING' && e.sizeCode === sizeCode)
        .reduce((a, e) => a + e.assignedQty, 0);
      const warnings = evaluateStageFlowWarnings({
        stage: 'PACKING',
        qty: assignedQty,
        sizeCode,
        workflow: lot.snapshotMeta?.workflow,
        lotSizes: lot.sizesQty,
        existingStageTotals: stageTotals,
        existingSizeStageQty: existingSizePackingQty,
      });

      if (warnings.length > 0) {
        if (!allowWarningOverride) {
          return {
            status: 409,
            body: {
              error: warnings.map((w) => w.message).join(' '),
              code: 'WORKFLOW_WARNING_OVERRIDE_REQUIRED',
              warnings,
              can_override: canOverrideWarnings,
            },
          };
        }
        if (!canOverrideWarnings) {
          return {
            status: 403,
            body: { error: 'Supervisor permission required to override Packing stage-order or size warnings', code: 'OVERRIDE_FORBIDDEN' },
          };
        }
        if (!overrideReason) {
          return {
            status: 400,
            body: { error: 'Written supervisor override reason is required when bypassing workflow warnings' },
          };
        }
      }

      let snapRate;
      try {
        snapRate = resolveRateFromLotSnapshot(lot.snapshotRates, { stage: 'PACKING', workerId, sizeCode });
      } catch (err) {
        return { status: 422, body: { error: err instanceof Error ? err.message : 'Packing rate missing', code: 'RATE_NOT_CONFIGURED' } };
      }

      const packerWage = calculateStageWage(acceptedQty, snapRate.rate, snapRate.rate_basis);
      const peId = genId('pe');
      const splitId = genId('pse');
      const ledgerId = genId('wel');

      let penaltyAmount = 0;
      const ruleId = typeof b.penalty_rule_id === 'string' && b.penalty_rule_id ? b.penalty_rule_id : null;
      if (defectiveQty > 0 && ruleId) {
        const [rule] = await tx.select().from(defectPenaltyRules).where(and(eq(defectPenaltyRules.companyId, cid), eq(defectPenaltyRules.id, ruleId)));
        if (!rule || !rule.active) {
          return { status: 422, body: { error: 'Selected defect penalty rule is missing or inactive.', code: 'INVALID_PENALTY_RULE' } };
        }
        penaltyAmount = rule.penaltyBasis === 'PER_PIECE' ? round2(dec(rule.penaltyAmount).mul(defectiveQty)) : round2(rule.penaltyAmount);
      }

      const defaultStitcherId = typeof b.original_stitcher_id === 'string' && b.original_stitcher_id ? b.original_stitcher_id : null;
      if (defaultStitcherId) {
        const [defStc] = await tx.select().from(workers).where(and(eq(workers.companyId, cid), eq(workers.id, defaultStitcherId)));
        if (!defStc || !defStc.eligibleStages.includes('STITCHING')) {
          return { status: 422, body: { error: 'Original stitcher must be a Stitching-eligible worker in this company.', code: 'INVALID_STITCHER' } };
        }
      }

      let validatedAllocs: Array<{ stitcher_id: string; qty: number }> | null = null;
      if (Array.isArray(b.stitcher_allocations) && b.stitcher_allocations.length > 0 && (alterationQty > 0 || defectiveQty > 0)) {
        const expectedAllocQty = alterationQty > 0 ? alterationQty : defectiveQty;
        const parsedAllocs: Array<{ stitcher_id: string; qty: number }> = [];
        let allocSum = 0;
        for (const rawAl of b.stitcher_allocations as Array<{ stitcher_id?: unknown; qty?: unknown }>) {
          const stcId = String(rawAl?.stitcher_id || '').trim();
          const q = Number(rawAl?.qty);
          if (!stcId || !Number.isInteger(q) || q < 0) {
            return { status: 422, body: { error: 'Stitcher allocations must specify valid stitchers and non-negative whole quantities.', code: 'INVALID_STITCHER_ALLOCATIONS' } };
          }
          if (q === 0) continue;
          const [stcWorker] = await tx.select().from(workers).where(and(eq(workers.companyId, cid), eq(workers.id, stcId)));
          if (!stcWorker || !stcWorker.eligibleStages.includes('STITCHING')) {
            return { status: 422, body: { error: 'Every stitcher allocation must reference a Stitching-eligible worker in this company.', code: 'INVALID_STITCHER' } };
          }
          parsedAllocs.push({ stitcher_id: stcId, qty: q });
          allocSum += q;
        }
        if (allocSum !== expectedAllocQty) {
          return {
            status: 422,
            body: {
              error: `Stitcher allocations total (${allocSum} pcs) must equal ${alterationQty > 0 ? 'Alteration' : 'Defective'} quantity (${expectedAllocQty} pcs).`,
              code: 'INVALID_STITCHER_ALLOCATIONS',
            },
          };
        }
        validatedAllocs = parsedAllocs;
      }

      await tx.insert(productionEntries).values({
        id: peId,
        companyId: cid,
        lotId,
        stage: 'PACKING',
        workerId,
        sizeCode,
        assignedQty,
        acceptedQty,
        alterationQty,
        defectiveQty,
        eligibleQty: acceptedQty,
        rateApplied: str4(snapRate.rate),
        rateBasis: snapRate.rate_basis,
        rateSource: 'LOT_SNAPSHOT',
        rateExplain: snapRate.explain,
        grossWage: str2(packerWage),
      });

      await tx.insert(packingSplitEntries).values({
        id: splitId,
        companyId: cid,
        lotId,
        productionEntryId: peId,
        packerId: workerId,
        stitcherId: defaultStitcherId,
        sizeCode,
        inputQty: assignedQty,
        acceptedQty,
        alterationQty,
        defectiveQty,
        alterationReason: String(b.alteration_reason || ''),
        defectReason: String(b.defect_reason || ''),
        defectPenaltyRuleId: ruleId,
        defectPenaltyAmount: str2(penaltyAmount),
        packerWage: str2(packerWage),
        rateApplied: str4(snapRate.rate),
        rateSource: 'LOT_SNAPSHOT',
      });

      if (packerWage > 0) {
        await tx.insert(workerEarningsLedger).values({
          id: ledgerId,
          companyId: cid,
          lotId,
          productId: lot.productId,
          workerId,
          assignmentId: peId,
          productionEntryId: peId,
          stage: 'PACKING',
          sourceType: 'STAGE_OUTPUT',
          sizeCode,
          qty: acceptedQty,
          rateBasis: snapRate.rate_basis,
          rateSnapshot: str4(snapRate.rate),
          rateSource: 'LOT_SNAPSHOT',
          rateExplain: snapRate.explain,
          grossAmount: str2(packerWage),
          netAmount: str2(packerWage),
          payableAmount: str2(packerWage),
        });
      }

      if (alterationQty > 0) {
        const stcBaseSnap = resolveBaseStageRateFromSnapshot(lot.snapshotRates, 'STITCHING');
        const altRateSnap = stcBaseSnap?.alteration_rate ?? 0;
        const altBasisSnap = stcBaseSnap?.rate_basis === 'PER_PIECE' ? 'PER_PIECE' : stcBaseSnap?.rate_basis === 'PER_LOT' ? 'PER_LOT' : 'PER_DOZEN';

        const allocs: Array<{ stitcher_id: string | null; qty: number }> =
          validatedAllocs && validatedAllocs.length > 0
            ? validatedAllocs
            : [{ stitcher_id: defaultStitcherId, qty: alterationQty }];

        for (const al of allocs) {
          if (al.qty <= 0) continue;
          const balId = genId('ppb');
          await tx.insert(packerPieceBalances).values({
            id: balId,
            companyId: cid,
            packerId: workerId,
            lotId,
            productId: lot.productId,
            packingSplitEntryId: splitId,
            originalStitcherId: al.stitcher_id,
            sizeCode,
            initialQty: al.qty,
            outstandingQty: al.qty,
            status: 'OPEN',
          });
          await tx.insert(alterations).values({
            id: genId('alt'),
            companyId: cid,
            lotId,
            productId: lot.productId,
            sourceBalanceId: balId,
            packingSplitEntryId: splitId,
            packerId: workerId,
            originalStitcherId: al.stitcher_id,
            sizeCode,
            qty: al.qty,
            reason: String(b.alteration_reason || 'Flagged at Packing 3-way split'),
            alterationRateSnapshot: str4(altRateSnap),
            alterationRateBasisSnapshot: altBasisSnap,
            status: 'PENDING',
          });
        }
      }

      if (defectiveQty > 0) {
        // Determine stitcher penalty targets (respecting multi-stitcher allocations when present)
        const allocsForPenalty: Array<{ stitcher_id: string | null; qty: number }> =
          validatedAllocs && validatedAllocs.length > 0
            ? validatedAllocs
            : [{ stitcher_id: defaultStitcherId, qty: defectiveQty }];

        let totalActualDeducted = new Decimal(0);
        let attributionStatus: 'NO_PENALTY' | 'APPLIED' | 'CAPPED_AT_UNPAID' | 'UNATTRIBUTED' = penaltyAmount > 0 ? 'UNATTRIBUTED' : 'NO_PENALTY';

        if (penaltyAmount > 0) {
          const totalAllocQty = allocsForPenalty.reduce((a, al) => a + Math.max(0, al.qty), 0) || defectiveQty;
          let remPen = dec(penaltyAmount);
          let anyApplied = false;
          let anyCapped = false;
          let anyUnattributed = false;

          for (let i = 0; i < allocsForPenalty.length; i++) {
            const al = allocsForPenalty[i];
            const isLast = i === allocsForPenalty.length - 1;
            const sharePen = isLast
              ? Decimal.max(0, remPen)
              : dec(penaltyAmount).mul(Math.max(0, al.qty)).div(totalAllocQty).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
            remPen = remPen.minus(sharePen);

            if (sharePen.lte(0)) continue;
            if (!al.stitcher_id) {
              anyUnattributed = true;
              continue;
            }

            const stcRows = await tx
              .select()
              .from(workerEarningsLedger)
              .where(
                and(
                  eq(workerEarningsLedger.companyId, cid),
                  eq(workerEarningsLedger.lotId, lotId),
                  eq(workerEarningsLedger.workerId, al.stitcher_id),
                  eq(workerEarningsLedger.stage, 'STITCHING'),
                  ne(workerEarningsLedger.status, 'REVERSED')
                )
              )
              .orderBy(asc(workerEarningsLedger.createdAt));

            if (stcRows.length === 0) {
              anyUnattributed = true;
              continue;
            }

            let leftToDeduct = sharePen;
            for (const stcRow of stcRows) {
              if (leftToDeduct.lte(0)) break;
              const dedRes = computeCappedPenaltyDeduction({
                requestedPenalty: leftToDeduct,
                hasTargetLedgerRow: true,
                grossAmount: stcRow.grossAmount,
                currentPenalty: stcRow.penaltyAmount,
                paidAmount: stcRow.paidAmount,
              });
              if (dedRes.actualDeducted > 0) {
                await tx
                  .update(workerEarningsLedger)
                  .set({
                    penaltyAmount: str2(dedRes.nextPenaltyTotal),
                    netAmount: str2(dedRes.nextNetAmount),
                    updatedAt: new Date(),
                  })
                  .where(eq(workerEarningsLedger.id, stcRow.id));
                totalActualDeducted = totalActualDeducted.plus(dedRes.actualDeducted);
                leftToDeduct = Decimal.max(0, leftToDeduct.minus(dedRes.actualDeducted));
                anyApplied = true;
              }
            }
            if (leftToDeduct.gt(0.01)) {
              anyCapped = true;
            }
          }

          if (anyCapped) attributionStatus = 'CAPPED_AT_UNPAID';
          else if (anyApplied && anyUnattributed) attributionStatus = 'CAPPED_AT_UNPAID';
          else if (anyApplied) attributionStatus = 'APPLIED';
          else attributionStatus = 'UNATTRIBUTED';
        }

        await tx.insert(defects).values({
          id: genId('def'),
          companyId: cid,
          lotId,
          productId: lot.productId,
          productionEntryId: peId,
          packingSplitEntryId: splitId,
          stage: 'PACKING',
          workerId: defaultStitcherId || workerId,
          sizeCode,
          qty: defectiveQty,
          defectType: String(b.defect_reason || 'Damaged / Defective Piece'),
          penaltyRuleId: ruleId,
          penaltyAmount: str2(penaltyAmount),
          actualDeductedAmount: str2(totalActualDeducted),
          attributionStatus,
        });
      }

      if (warnings.length > 0 && allowWarningOverride) {
        await tx.insert(companyAuditLogs).values({
          id: genId('aud'),
          companyId: cid,
          actorUserId: req.dbUser!.id,
          action: 'WORKFLOW_WARNING_OVERRIDE',
          entityType: 'PACKING_SPLIT',
          entityId: splitId,
          details: {
            lot_id: lotId,
            stage: 'PACKING',
            size_code: sizeCode,
            assigned_qty: assignedQty,
            override_used: true,
            override_by_user_id: req.dbUser!.id,
            override_reason: overrideReason,
            warnings: warnings.map((w) => ({ code: w.code, message: w.message })),
          },
        });
      }

      await recalculateWorkerHolds(tx, cid, lotId);
      const respBody = { split_id: splitId, assignment_id: peId, gross_amount: packerWage, warnings_overridden: warnings.length };
      await storeIdempotency(tx, cid, 'PACKING_INSPECTION', idempKey, 201, respBody);
      return { status: 201, body: respBody };
    });

    res.status(result.status).json(result.body);
  });

  router.post('/lots/:lotId/packing-inspection', requireAuth, attachDbUser, requireCompany, requirePerm('manageProduction'), recordPackingHandler);
  router.post('/production/packing', requireAuth, attachDbUser, requireCompany, requirePerm('manageProduction'), recordPackingHandler);

  router.post('/lots/:lotId/complete', requireAuth, attachDbUser, requireCompany, requirePerm('manageLots'), asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const lotId = req.params.lotId;
    const idempKey = readIdempotencyKey(req);
    const idempHit = await lookupIdempotency(cid, 'COMPLETE_LOT', idempKey);
    if (idempHit) {
      return res.status(idempHit.responseStatus).json(idempHit.responseBody);
    }

    const outcome = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM lots WHERE id = ${lotId} AND company_id = ${cid} FOR UPDATE`);
      const [lot] = await tx.select().from(lots).where(and(eq(lots.companyId, cid), eq(lots.id, lotId)));
      if (!lot) return { status: 404 as const, body: { error: 'Lot not found' } };
      if (lot.status === 'COMPLETED' || lot.status === 'CLOSED') {
        return { status: 409 as const, body: { error: `Lot ${lot.lotNumber} is already ${lot.status}.`, code: 'LOT_ALREADY_COMPLETED' } };
      }

      const wf = lot.snapshotMeta?.workflow ?? { CUTTING: true, PRINTING: true, STITCHING: true, PACKING: true };
      const reqStages: ProductionStage[] = (['CUTTING', 'PRINTING', 'STITCHING', 'PACKING'] as ProductionStage[]).filter(
        (s) => wf[s] !== false
      );
      const entries = await tx
        .select()
        .from(productionEntries)
        .where(and(eq(productionEntries.lotId, lot.id), ne(productionEntries.status, 'REVERSED')));
      const recorded = new Set(entries.map((e) => e.stage));
      const blockers: string[] = [];
      const missing = reqStages.filter((s) => !recorded.has(s));
      if (missing.length > 0) blockers.push(`Missing stage output: ${missing.join(', ')}`);

      const openBal = await tx
        .select()
        .from(packerPieceBalances)
        .where(and(eq(packerPieceBalances.companyId, cid), eq(packerPieceBalances.lotId, lot.id), ne(packerPieceBalances.status, 'RECONCILED')));
      const openPackerQty = openBal.reduce((a, b) => a + b.outstandingQty, 0);
      if (openPackerQty > 0) blockers.push(`${openPackerQty} physical piece(s) outstanding with Packer`);

      const openAlts = await tx
        .select()
        .from(alterations)
        .where(and(eq(alterations.companyId, cid), eq(alterations.lotId, lot.id), ne(alterations.status, 'CORRECTED_RETURNED')));
      const openAltQty = openAlts.reduce((a, al) => a + Math.max(0, al.qty - al.returnedQty), 0);
      if (openAltQty > 0) blockers.push(`${openAltQty} piece(s) pending alteration through Stitching`);

      if (blockers.length > 0) {
        return {
          status: 422 as const,
          body: { error: `Completion blocked: ${blockers.join('; ')}`, blockers, code: 'LOT_COMPLETION_BLOCKED' },
        };
      }

      const respBody = { completed: true, lot_id: lotId, lot_number: lot.lotNumber };
      await tx.update(lots).set({ status: 'COMPLETED', completedAt: new Date(), updatedAt: new Date() }).where(eq(lots.id, lotId));
      await recalculateWorkerHolds(tx, cid, lotId, `lot_completed_${lot.lotNumber}`);
      await tx.insert(companyAuditLogs).values({
        id: genId('aud'),
        companyId: cid,
        actorUserId: req.dbUser!.id,
        action: 'COMPLETE_LOT',
        entityType: 'LOT',
        entityId: lotId,
        details: { lot_number: lot.lotNumber, total_pieces: lot.totalPieces },
      });
      await storeIdempotency(tx, cid, 'COMPLETE_LOT', idempKey, 200, respBody);
      return { status: 200 as const, body: respBody };
    });

    res.status(outcome.status).json(outcome.body);
  }));

  // =========================================================================
  // 8. PACKER PIECE BALANCES & FIFO RECONCILIATION
  // =========================================================================
  router.get('/packer-balances', requireAuth, attachDbUser, requireCompany, asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const [balRows, reconRows, wrkRows, lotRows, prodRows] = await Promise.all([
      db.select().from(packerPieceBalances).where(eq(packerPieceBalances.companyId, cid)).orderBy(asc(packerPieceBalances.createdAt)),
      db.select().from(packerReconciliations).where(eq(packerReconciliations.companyId, cid)).orderBy(desc(packerReconciliations.createdAt)).limit(40),
      db.select().from(workers).where(eq(workers.companyId, cid)),
      db.select().from(lots).where(eq(lots.companyId, cid)),
      db.select().from(products).where(eq(products.companyId, cid)),
    ]);
    const wMap = new Map(wrkRows.map((w) => [w.id, w]));
    const lMap = new Map(lotRows.map((l) => [l.id, l]));
    const pMap = new Map(prodRows.map((p) => [p.id, p]));

    res.json({
      balances: balRows.map((b) => ({
        balance_id: b.id,
        packer_id: b.packerId,
        packer_name: wMap.get(b.packerId)?.name || '',
        original_stitcher_id: b.originalStitcherId,
        original_stitcher_name: b.originalStitcherId ? wMap.get(b.originalStitcherId)?.name || null : null,
        lot_id: b.lotId,
        lot_number: lMap.get(b.lotId)?.lotNumber || '',
        product_id: b.productId,
        product_name: pMap.get(b.productId)?.name || '',
        size_code: b.sizeCode,
        initial_qty: b.initialQty,
        reconciled_qty: b.reconciledQty,
        outstanding_qty: b.outstandingQty,
        status: b.status,
        created_at: b.createdAt.toISOString(),
      })),
      logs: reconRows.map((r) => ({
        recon_id: r.id,
        packer_name: wMap.get(r.packerId)?.name || '',
        lot_number: lMap.get(r.lotId)?.lotNumber || '',
        size_code: r.sizeCode,
        qty_reconciled: r.qtyReconciled,
        notes: r.notes,
        created_at: r.createdAt.toISOString(),
      })),
    });
  }));

  router.post('/packer-balances', requireAuth, attachDbUser, requireCompany, requirePerm('manageProduction'), asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const idempKey = readIdempotencyKey(req);
    const idempHit = await lookupIdempotency(cid, 'CREATE_PACKER_BALANCE', idempKey);
    if (idempHit) return res.status(idempHit.responseStatus).json(idempHit.responseBody);

    const b = req.body || {};
    const [packer] = await db.select().from(workers).where(and(eq(workers.companyId, cid), eq(workers.id, String(b.packer_id))));
    if (!packer || !packer.active) {
      return res.status(422).json({ error: 'Only active PACKER workers may hold Packer Physical Piece Balances', code: 'PACKER_INACTIVE' });
    }
    if (packer.primaryCategory !== 'PACKER') {
      return res.status(422).json({ error: 'Only PACKER workers may hold Packer Physical Piece Balances', code: 'PACKER_ONLY' });
    }
    const qty = Math.floor(Number(b.qty || 0));
    if (qty <= 0) return res.status(400).json({ error: 'Quantity must exceed zero' });

    const id = genId('ppb');
    const outcome = await db.transaction(async (tx) => {
      const lotId = String(b.lot_id || '');
      const productId = String(b.product_id || '');
      await tx.execute(sql`SELECT id FROM lots WHERE id = ${lotId} AND company_id = ${cid} FOR UPDATE`);
      const [lot] = await tx.select().from(lots).where(and(eq(lots.companyId, cid), eq(lots.id, lotId)));
      if (!lot) return { status: 404, body: { error: 'Lot not found in active company', code: 'LOT_NOT_FOUND' } };
      if (lot.status === 'COMPLETED' || lot.status === 'CLOSED') {
        return { status: 422, body: { error: `Lot ${lot.lotNumber} is ${lot.status}; new packer balances cannot be issued.`, code: 'LOT_LOCKED' } };
      }
      const [prod] = await tx.select().from(products).where(and(eq(products.companyId, cid), eq(products.id, productId)));
      if (!prod || lot.productId !== prod.id) {
        return { status: 422, body: { error: 'Product does not belong to selected Lot in active company', code: 'LOT_PRODUCT_MISMATCH' } };
      }
      if (b.original_stitcher_id) {
        const [st] = await tx.select().from(workers).where(and(eq(workers.companyId, cid), eq(workers.id, String(b.original_stitcher_id))));
        if (!st || !st.eligibleStages.includes('STITCHING')) {
          return { status: 422, body: { error: 'Original stitcher must be a Stitching-eligible worker in active company', code: 'INVALID_STITCHER' } };
        }
      }

      await tx.insert(packerPieceBalances).values({
        id,
        companyId: cid,
        packerId: packer.id,
        lotId: lot.id,
        productId: prod.id,
        originalStitcherId: b.original_stitcher_id || null,
        sizeCode: String(b.size_code || 'ALL'),
        initialQty: qty,
        outstandingQty: qty,
        status: 'OPEN',
      });
      await recalculateWorkerHolds(tx, cid, lot.id);
      await tx.insert(companyAuditLogs).values({
        id: genId('aud'),
        companyId: cid,
        actorUserId: req.dbUser!.id,
        action: 'ISSUE_PACKER_BALANCE',
        entityType: 'PACKER_BALANCE',
        entityId: id,
        details: { lot_id: lot.id, lot_number: lot.lotNumber, packer_id: packer.id, qty, size_code: String(b.size_code || 'ALL') },
      });
      const respBody = { balance_id: id };
      await storeIdempotency(tx, cid, 'CREATE_PACKER_BALANCE', idempKey, 201, respBody);
      return { status: 201, body: respBody };
    });
    res.status(outcome.status).json(outcome.body);
  }));

  router.post('/packer-balances/reconcile-fifo', requireAuth, attachDbUser, requireCompany, requirePerm('manageProduction'), asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const idempKey = readIdempotencyKey(req);
    const idempHit = await lookupIdempotency(cid, 'RECONCILE_PACKER_FIFO', idempKey);
    if (idempHit) return res.status(idempHit.responseStatus).json(idempHit.responseBody);

    const packerId = String(req.body?.packer_id || '');
    const qtyToReconcile = Math.floor(Number(req.body?.qty || 0));
    const notes = String(req.body?.notes || 'FIFO Reconciled');
    if (!packerId || qtyToReconcile <= 0) return res.status(400).json({ error: 'packer_id and positive qty required' });

    const [packer] = await db.select().from(workers).where(and(eq(workers.companyId, cid), eq(workers.id, packerId)));
    if (!packer) return res.status(404).json({ error: 'Packer not found in active company' });

    const result = await db.transaction(async (tx) => {
      // Lock open packer piece balances atomically to prevent concurrent over-reconciliation
      await tx.execute(
        sql`SELECT id FROM packer_piece_balances WHERE company_id = ${cid} AND packer_id = ${packerId} AND status <> 'RECONCILED' FOR UPDATE`
      );
      const openRows = await tx
        .select()
        .from(packerPieceBalances)
        .where(and(eq(packerPieceBalances.companyId, cid), eq(packerPieceBalances.packerId, packerId), ne(packerPieceBalances.status, 'RECONCILED')))
        .orderBy(asc(packerPieceBalances.createdAt), asc(packerPieceBalances.id));

      const totalAvail = openRows.reduce((a, r) => a + r.outstandingQty, 0);
      if (qtyToReconcile > totalAvail) {
        return { status: 422, body: { error: `Requested ${qtyToReconcile} pcs exceeds packer's open FIFO balance (${totalAvail} pcs)` } };
      }

      let rem = qtyToReconcile;
      const allocations: Array<{ balance_id: string; lot_id: string; size_code: string; allocated: number }> = [];
      const touchedLots = new Set<string>();

      for (const row of openRows) {
        if (rem <= 0) break;
        const take = Math.min(rem, row.outstandingQty);
        const nextOutstanding = row.outstandingQty - take;
        const nextReconciled = row.reconciledQty + take;
        const nextStatus = nextOutstanding === 0 ? 'RECONCILED' : 'PARTIALLY_RECONCILED';

        await tx
          .update(packerPieceBalances)
          .set({ outstandingQty: nextOutstanding, reconciledQty: nextReconciled, status: nextStatus, updatedAt: new Date() })
          .where(eq(packerPieceBalances.id, row.id));

        await tx.insert(packerReconciliations).values({
          id: genId('rec'),
          companyId: cid,
          balanceId: row.id,
          packerId,
          lotId: row.lotId,
          sizeCode: row.sizeCode,
          qtyReconciled: take,
          notes,
        });

        allocations.push({ balance_id: row.id, lot_id: row.lotId, size_code: row.sizeCode, allocated: take });
        touchedLots.add(row.lotId);
        rem -= take;
      }

      for (const lId of touchedLots) {
        await recalculateWorkerHolds(tx, cid, lId, 'fifo_reconciled');
      }

      await tx.insert(companyAuditLogs).values({
        id: genId('aud'),
        companyId: cid,
        actorUserId: req.dbUser!.id,
        action: 'RECONCILE_PACKER_FIFO',
        entityType: 'PACKER',
        entityId: packerId,
        details: { packer_name: packer.name, qty_reconciled: qtyToReconcile, allocations, notes },
      });

      const respBody = { reconciled: qtyToReconcile, allocations };
      await storeIdempotency(tx, cid, 'RECONCILE_PACKER_FIFO', idempKey, 200, respBody);
      return { status: 200, body: respBody };
    });

    res.status(result.status).json(result.body);
  }));

  // =========================================================================
  // 9. ALTERATION QUEUE (STITCHING-ONLY) & DEFECTS
  // =========================================================================
  router.get('/defects', requireAuth, attachDbUser, requireCompany, asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const [dRows, wRows, lRows, pRows] = await Promise.all([
      db.select().from(defects).where(eq(defects.companyId, cid)).orderBy(desc(defects.createdAt)),
      db.select().from(workers).where(eq(workers.companyId, cid)),
      db.select().from(lots).where(eq(lots.companyId, cid)),
      db.select().from(products).where(eq(products.companyId, cid)),
    ]);
    const wMap = new Map(wRows.map((w) => [w.id, w]));
    const lMap = new Map(lRows.map((l) => [l.id, l]));
    const pMap = new Map(pRows.map((p) => [p.id, p]));
    res.json({
      defects: dRows.map((d) => ({
        defect_id: d.id,
        lot_number: lMap.get(d.lotId)?.lotNumber || '',
        product_name: pMap.get(d.productId)?.name || '',
        stage: d.stage,
        worker_name: wMap.get(d.workerId)?.name || '',
        size_code: d.sizeCode,
        qty: d.qty,
        defect_type: d.defectType,
        penalty_amount: Number(d.penaltyAmount),
        actual_deducted_amount: Number(d.actualDeductedAmount),
        attribution_status: d.attributionStatus,
        status: d.status,
        created_at: d.createdAt.toISOString(),
      })),
    });
  }));

  router.get('/alterations', requireAuth, attachDbUser, requireCompany, asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const [aRows, wRows, lRows, pRows] = await Promise.all([
      db.select().from(alterations).where(eq(alterations.companyId, cid)).orderBy(desc(alterations.createdAt)),
      db.select().from(workers).where(eq(workers.companyId, cid)),
      db.select().from(lots).where(eq(lots.companyId, cid)),
      db.select().from(products).where(eq(products.companyId, cid)),
    ]);
    const wMap = new Map(wRows.map((w) => [w.id, w]));
    const lMap = new Map(lRows.map((l) => [l.id, l]));
    const pMap = new Map(pRows.map((p) => [p.id, p]));
    res.json({
      alterations: aRows.map((a) => ({
        alteration_id: a.id,
        lot_id: a.lotId,
        lot_number: lMap.get(a.lotId)?.lotNumber || '',
        product_name: pMap.get(a.productId)?.name || '',
        size_code: a.sizeCode,
        packer_name: wMap.get(a.packerId)?.name || '',
        original_stitcher_id: a.originalStitcherId || null,
        original_stitcher_name: a.originalStitcherId ? wMap.get(a.originalStitcherId)?.name || null : null,
        alteration_worker_name: a.alterationWorkerId ? wMap.get(a.alterationWorkerId)?.name || null : null,
        qty: a.qty,
        returned_qty: a.returnedQty,
        remaining_qty: Math.max(0, a.qty - a.returnedQty),
        source_balance_id: a.sourceBalanceId,
        reason: a.reason,
        alteration_rate_snapshot: Number(a.alterationRateSnapshot),
        alteration_rate_basis_snapshot: a.alterationRateBasisSnapshot || 'PER_DOZEN',
        status: a.status,
      })),
    });
  }));

  router.post('/alterations', requireAuth, attachDbUser, requireCompany, requirePerm('manageProduction'), asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const idempKey = readIdempotencyKey(req);
    const idempHit = await lookupIdempotency(cid, 'CREATE_ALTERATION', idempKey);
    if (idempHit) return res.status(idempHit.responseStatus).json(idempHit.responseBody);

    const sourceBalId = String(req.body?.source_balance_id || '');
    const qty = Math.floor(Number(req.body?.qty || 0));

    const outcome = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM packer_piece_balances WHERE id = ${sourceBalId} AND company_id = ${cid} FOR UPDATE`);
      const [bal] = await tx
        .select()
        .from(packerPieceBalances)
        .where(and(eq(packerPieceBalances.companyId, cid), eq(packerPieceBalances.id, sourceBalId)));
      if (!bal) return { status: 404, body: { error: 'Packer piece balance not found' } };
      if (bal.status === 'RECONCILED' || bal.outstandingQty <= 0) {
        return { status: 422, body: { error: 'Cannot flag an alteration against a reconciled balance with zero open pieces.', code: 'BALANCE_RECONCILED' } };
      }

      const existingAlts = await tx
        .select()
        .from(alterations)
        .where(and(eq(alterations.companyId, cid), eq(alterations.sourceBalanceId, bal.id), ne(alterations.status, 'CORRECTED_RETURNED')));
      const alreadyFlagged = existingAlts.reduce((a, r) => a + Math.max(0, r.qty - r.returnedQty), 0);
      const maxAllowable = Math.max(0, bal.outstandingQty - alreadyFlagged);

      if (qty <= 0 || qty > maxAllowable) {
        return {
          status: 422,
          body: {
            error: `Alteration quantity must be between 1 and ${maxAllowable} (${alreadyFlagged} pcs already flagged on this balance)`,
            code: 'ALTERATION_QTY_EXCEEDED',
          },
        };
      }
      const [lot] = await tx.select().from(lots).where(eq(lots.id, bal.lotId));
      const stcBaseSnap = lot ? resolveBaseStageRateFromSnapshot(lot.snapshotRates || [], 'STITCHING') : null;
      const altBasisSnap = stcBaseSnap?.rate_basis === 'PER_PIECE' ? 'PER_PIECE' : stcBaseSnap?.rate_basis === 'PER_LOT' ? 'PER_LOT' : 'PER_DOZEN';

      const id = genId('alt');
      const reason = String(req.body?.reason || 'Manual alteration flag').trim();
      await tx.insert(alterations).values({
        id,
        companyId: cid,
        lotId: bal.lotId,
        productId: bal.productId,
        sourceBalanceId: bal.id,
        packerId: bal.packerId,
        originalStitcherId: bal.originalStitcherId,
        sizeCode: bal.sizeCode,
        qty,
        reason,
        alterationRateSnapshot: str4(stcBaseSnap?.alteration_rate ?? 0),
        alterationRateBasisSnapshot: altBasisSnap,
        status: 'PENDING',
      });
      await tx.insert(companyAuditLogs).values({
        id: genId('aud'),
        companyId: cid,
        actorUserId: req.dbUser!.id,
        action: 'CREATE_ALTERATION',
        entityType: 'ALTERATION',
        entityId: id,
        details: { lot_id: bal.lotId, source_balance_id: bal.id, qty, reason },
      });
      const respBody = { alteration_id: id };
      await storeIdempotency(tx, cid, 'CREATE_ALTERATION', idempKey, 201, respBody);
      return { status: 201, body: respBody };
    });
    res.status(outcome.status).json(outcome.body);
  }));

  router.post('/alterations/:alterationId/assign', requireAuth, attachDbUser, requireCompany, requirePerm('manageProduction'), asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const altId = req.params.alterationId;
    const workerId = String(req.body?.alteration_worker_id || '');
    const [worker] = await db.select().from(workers).where(and(eq(workers.companyId, cid), eq(workers.id, workerId)));
    if (!worker || !worker.active || !worker.eligibleStages.includes('STITCHING')) {
      return res.status(422).json({ error: 'Alteration may ONLY be assigned to an active worker eligible for STITCHING', code: 'STITCHING_WORKER_REQUIRED' });
    }

    const outcome = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM alterations WHERE id = ${altId} AND company_id = ${cid} FOR UPDATE`);
      const [alt] = await tx.select().from(alterations).where(and(eq(alterations.companyId, cid), eq(alterations.id, altId)));
      if (!alt) return { status: 404 as const, body: { error: 'Alteration record not found' } };
      if (alt.status === 'CORRECTED_RETURNED') {
        return { status: 422 as const, body: { error: 'Cannot reassign a closed alteration record.', code: 'ALTERATION_CLOSED' } };
      }

      await tx
        .update(alterations)
        .set({ alterationWorkerId: workerId, status: alt.returnedQty > 0 ? 'PARTIALLY_RETURNED' : 'IN_STITCHING', updatedAt: new Date() })
        .where(and(eq(alterations.companyId, cid), eq(alterations.id, altId)));

      await tx.insert(companyAuditLogs).values({
        id: genId('aud'),
        companyId: cid,
        actorUserId: req.dbUser!.id,
        action: 'ASSIGN_ALTERATION',
        entityType: 'ALTERATION',
        entityId: altId,
        details: { lot_id: alt.lotId, alteration_worker_id: workerId, alteration_worker_name: worker.name },
      });
      return { status: 200 as const, body: { assigned: true, alteration_id: altId, alteration_worker_id: workerId } };
    });

    res.status(outcome.status).json(outcome.body);
  }));

  router.post('/alterations/:alterationId/return', requireAuth, attachDbUser, requireCompany, requirePerm('manageProduction'), asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const altId = req.params.alterationId;
    const idempKey = readIdempotencyKey(req);
    const idempHit = await lookupIdempotency(cid, 'RETURN_ALTERATION', idempKey);
    if (idempHit) return res.status(idempHit.responseStatus).json(idempHit.responseBody);

    const returnQty = Math.floor(Number(req.body?.return_qty || 0));
    const alsoReconcilePacker = Boolean(req.body?.reconcile_packer_balance);

    const result = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM alterations WHERE id = ${altId} AND company_id = ${cid} FOR UPDATE`);
      const [alt] = await tx.select().from(alterations).where(and(eq(alterations.companyId, cid), eq(alterations.id, altId)));
      if (!alt) return { status: 404, body: { error: 'Alteration record not found' } };
      if (alt.status === 'CORRECTED_RETURNED') {
        return { status: 422, body: { error: 'Alteration is already fully returned and closed.', code: 'ALTERATION_CLOSED' } };
      }
      if (alt.status === 'PENDING' || !alt.alterationWorkerId) {
        return { status: 422, body: { error: 'Assign an active Stitching worker before returning alteration pieces.', code: 'ALTERATION_UNASSIGNED' } };
      }
      const remaining = Math.max(0, alt.qty - alt.returnedQty);
      if (returnQty <= 0 || returnQty > remaining) {
        return { status: 422, body: { error: `Return quantity must be between 1 and ${remaining}` } };
      }

      const nextReturned = alt.returnedQty + returnQty;
      const nextStatus = nextReturned >= alt.qty ? 'CORRECTED_RETURNED' : 'PARTIALLY_RETURNED';

      await tx.update(alterations).set({ returnedQty: nextReturned, status: nextStatus, updatedAt: new Date() }).where(eq(alterations.id, alt.id));

      // Accrue rework earnings using snapshotted base rate AND exact rate basis
      const altRate = Number(alt.alterationRateSnapshot || 0);
      const altBasis: RateBasis =
        alt.alterationRateBasisSnapshot === 'PER_PIECE'
          ? 'PER_PIECE'
          : alt.alterationRateBasisSnapshot === 'PER_LOT'
            ? 'PER_LOT'
            : 'PER_DOZEN';
      if (altRate > 0 && alt.alterationWorkerId) {
        const wage = calculateStageWage(returnQty, altRate, altBasis);
        const unitTag = altBasis === 'PER_PIECE' ? 'pc' : altBasis === 'PER_LOT' ? 'lot' : 'doz';
        if (wage > 0) {
          await tx.insert(workerEarningsLedger).values({
            id: genId('wel'),
            companyId: cid,
            lotId: alt.lotId,
            productId: alt.productId,
            workerId: alt.alterationWorkerId,
            alterationId: alt.id,
            stage: 'STITCHING',
            sourceType: 'ALTERATION_RETURN',
            sizeCode: alt.sizeCode,
            qty: returnQty,
            rateBasis: altBasis,
            rateSnapshot: str4(altRate),
            rateSource: 'LOT_SNAPSHOT',
            rateExplain: `Alteration Rework @ ₹${altRate}/${unitTag}`,
            grossAmount: str2(wage),
            netAmount: str2(wage),
            payableAmount: str2(wage),
          });
        }
      }

      // Optional atomic Packer piece balance reconciliation linked directly to this alteration return
      let reconciledQty = 0;
      if (alsoReconcilePacker && alt.sourceBalanceId) {
        await tx.execute(sql`SELECT id FROM packer_piece_balances WHERE id = ${alt.sourceBalanceId} AND company_id = ${cid} FOR UPDATE`);
        const [bal] = await tx
          .select()
          .from(packerPieceBalances)
          .where(and(eq(packerPieceBalances.companyId, cid), eq(packerPieceBalances.id, alt.sourceBalanceId)));
        if (bal && bal.outstandingQty > 0) {
          reconciledQty = Math.min(returnQty, bal.outstandingQty);
          const nextOut = bal.outstandingQty - reconciledQty;
          const nextRec = bal.reconciledQty + reconciledQty;
          await tx
            .update(packerPieceBalances)
            .set({
              outstandingQty: nextOut,
              reconciledQty: nextRec,
              status: nextOut === 0 ? 'RECONCILED' : 'PARTIALLY_RECONCILED',
              updatedAt: new Date(),
            })
            .where(eq(packerPieceBalances.id, bal.id));
          await tx.insert(packerReconciliations).values({
            id: genId('rec'),
            companyId: cid,
            balanceId: bal.id,
            alterationId: alt.id,
            packerId: bal.packerId,
            lotId: bal.lotId,
            sizeCode: bal.sizeCode,
            qtyReconciled: reconciledQty,
            notes: `Auto-reconciled with alteration return (${alt.id})`,
          });
        }
      }

      await recalculateWorkerHolds(tx, cid, alt.lotId);
      await tx.insert(companyAuditLogs).values({
        id: genId('aud'),
        companyId: cid,
        actorUserId: req.dbUser!.id,
        action: 'RETURN_ALTERATION',
        entityType: 'ALTERATION',
        entityId: alt.id,
        details: { lot_id: alt.lotId, return_qty: returnQty, status: nextStatus, reconciled_packer_qty: reconciledQty },
      });

      const respBody = { returned_qty: nextReturned, remaining_qty: alt.qty - nextReturned, status: nextStatus, reconciled_packer_qty: reconciledQty };
      await storeIdempotency(tx, cid, 'RETURN_ALTERATION', idempKey, 200, respBody);
      return { status: 200, body: respBody };
    });

    res.status(result.status).json(result.body);
  }));

  // Audited Reversal for Production & Packing Entries (Supervisor/Admin only, unpaid entries only)
  router.post('/production-entries/:entryId/reverse', requireAuth, attachDbUser, requireCompany, asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const entryId = req.params.entryId;
    const reason = String(req.body?.reason || '').trim();

    if (!hasSupervisorPrivilege(req, 'reverseEntries')) {
      return res.status(403).json({ error: 'Supervisor permission required to reverse production entries', code: 'REVERSE_FORBIDDEN' });
    }
    if (reason.length < 3) {
      return res.status(400).json({ error: 'A clear written reversal reason is required' });
    }

    const idempKey = readIdempotencyKey(req);
    const idempHit = await lookupIdempotency(cid, 'REVERSE_PRODUCTION_ENTRY', idempKey);
    if (idempHit) return res.status(idempHit.responseStatus).json(idempHit.responseBody);

    const outcome = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM production_entries WHERE id = ${entryId} AND company_id = ${cid} FOR UPDATE`);
      const [pe] = await tx
        .select()
        .from(productionEntries)
        .where(and(eq(productionEntries.companyId, cid), eq(productionEntries.id, entryId)));
      if (!pe) return { status: 404, body: { error: 'Production entry not found' } };
      if (pe.status === 'REVERSED') return { status: 422, body: { error: 'Entry is already reversed' } };

      const [parentLot] = await tx.select({ status: lots.status, lotNumber: lots.lotNumber }).from(lots).where(eq(lots.id, pe.lotId));
      if (parentLot && (parentLot.status === 'COMPLETED' || parentLot.status === 'CLOSED')) {
        return {
          status: 422,
          body: { error: `Cannot reverse an entry on ${parentLot.status} lot ${parentLot.lotNumber}.`, code: 'LOT_LOCKED' },
        };
      }

      const linkedLedger = await tx
        .select()
        .from(workerEarningsLedger)
        .where(and(eq(workerEarningsLedger.companyId, cid), eq(workerEarningsLedger.assignmentId, pe.id)));
      const anyPaid = linkedLedger.some((e) => dec(e.paidAmount).gt(0));
      if (anyPaid) {
        return {
          status: 422,
          body: { error: 'Cannot reverse an entry that already has settled payments. Adjust payroll separately.', code: 'ENTRY_ALREADY_PAID' },
        };
      }

      if (pe.stage === 'PACKING') {
        const [split] = await tx
          .select()
          .from(packingSplitEntries)
          .where(and(eq(packingSplitEntries.companyId, cid), eq(packingSplitEntries.productionEntryId, pe.id)));
        if (split && split.alterationQty > 0) {
          return {
            status: 422,
            body: {
              error: 'Cannot automatically reverse a packing split that generated open alteration/balance records. Reconcile or clear them first.',
              code: 'PACKING_HAS_LINKED_ALTERATIONS',
            },
          };
        }
      }

      await tx
        .update(productionEntries)
        .set({ status: 'REVERSED', reversedAt: new Date(), reversalReason: reason, reversedByUserId: req.dbUser!.id })
        .where(eq(productionEntries.id, pe.id));

      for (const e of linkedLedger) {
        await tx
          .update(workerEarningsLedger)
          .set({
            status: 'REVERSED',
            heldAmount: '0.00',
            perPieceHeldAmount: '0.00',
            perLotHeldAmount: '0.00',
            payableAmount: '0.00',
            updatedAt: new Date(),
          })
          .where(eq(workerEarningsLedger.id, e.id));
      }

      await tx.insert(companyAuditLogs).values({
        id: genId('aud'),
        companyId: cid,
        actorUserId: req.dbUser!.id,
        action: 'REVERSE_PRODUCTION_ENTRY',
        entityType: 'PRODUCTION_ENTRY',
        entityId: pe.id,
        details: { lot_id: pe.lotId, stage: pe.stage, qty: pe.assignedQty, reason, reversed_earnings: linkedLedger.length },
      });

      await recalculateWorkerHolds(tx, cid, pe.lotId, `reversed_${pe.id}`);
      const respBody = { reversed: true, entry_id: pe.id, reversed_earnings: linkedLedger.length };
      await storeIdempotency(tx, cid, 'REVERSE_PRODUCTION_ENTRY', idempKey, 200, respBody);
      return { status: 200, body: respBody };
    });

    res.status(outcome.status).json(outcome.body);
  }));

  // =========================================================================
  // 10. EARNINGS, HOLDS, SETTINGS OVERRIDES, ADVANCES & PAYMENTS
  // =========================================================================
  router.get('/earnings', requireAuth, attachDbUser, requireCompany, asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const [eRows, wRows, lRows, pRows] = await Promise.all([
      db.select().from(workerEarningsLedger).where(eq(workerEarningsLedger.companyId, cid)).orderBy(desc(workerEarningsLedger.createdAt)),
      db.select().from(workers).where(eq(workers.companyId, cid)),
      db.select().from(lots).where(eq(lots.companyId, cid)),
      db.select().from(products).where(eq(products.companyId, cid)),
    ]);
    const wMap = new Map(wRows.map((w) => [w.id, w]));
    const lMap = new Map(lRows.map((l) => [l.id, l]));
    const pMap = new Map(pRows.map((p) => [p.id, p]));

    res.json({
      earnings: eRows.map((e) => ({
        earning_id: e.id,
        worker_id: e.workerId,
        worker_name: wMap.get(e.workerId)?.name || '',
        primary_category: wMap.get(e.workerId)?.primaryCategory || '',
        product_name: pMap.get(e.productId)?.name || '',
        lot_id: e.lotId,
        lot_number: lMap.get(e.lotId)?.lotNumber || '',
        lot_status: lMap.get(e.lotId)?.status || '',
        stage: e.stage,
        source_type: e.sourceType,
        qty: e.qty,
        rate_basis: e.rateBasis,
        rate_snapshot: Number(e.rateSnapshot),
        rate_explain: e.rateExplain,
        gross_amount: Number(e.grossAmount),
        net_amount: Number(e.netAmount),
        held_amount: Number(e.heldAmount),
        per_piece_held_amount: Number(e.perPieceHeldAmount),
        per_lot_held_amount: Number(e.perLotHeldAmount),
        payable_amount: Number(e.payableAmount),
        paid_amount: Number(e.paidAmount),
        status: e.status,
        created_at: e.createdAt.toISOString(),
      })),
    });
  }));

  router.get('/holds', requireAuth, attachDbUser, requireCompany, asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const [hRows, wRows, lRows, pRows] = await Promise.all([
      db.select().from(workerLotHolds).where(eq(workerLotHolds.companyId, cid)).orderBy(desc(workerLotHolds.createdAt)),
      db.select().from(workers).where(eq(workers.companyId, cid)),
      db.select().from(lots).where(eq(lots.companyId, cid)),
      db.select().from(products).where(eq(products.companyId, cid)),
    ]);
    const wMap = new Map(wRows.map((w) => [w.id, w]));
    const lMap = new Map(lRows.map((l) => [l.id, l]));
    const pMap = new Map(pRows.map((p) => [p.id, p]));

    res.json({
      holds: hRows.map((h) => ({
        hold_id: h.id,
        lot_id: h.lotId,
        lot_number: lMap.get(h.lotId)?.lotNumber || '',
        worker_id: h.workerId,
        worker_name: wMap.get(h.workerId)?.name || '',
        product_name: pMap.get(h.productId)?.name || '',
        stage: h.stage,
        original_qty: h.originalQty,
        unresolved_qty: h.unresolvedQty,
        gross_amount: Number(h.grossAmount),
        held_amount: Number(h.heldAmount),
        per_piece_hold_amount: Number(h.perPieceHoldAmount),
        per_lot_hold_amount: Number(h.perLotHoldAmount),
        per_piece_reason: h.perPieceReason,
        per_lot_reason: h.perLotReason,
        other_reason: h.otherReason,
        applied_scope: h.appliedScope,
        release_condition: h.releaseCondition,
        status: h.status,
      })),
    });
  }));

  const releaseHoldHandler = asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const holdId = req.params.holdId;
    const reason = String(req.body?.reason || '').trim();
    if (!reason) return res.status(400).json({ error: 'Manual release reason is mandatory' });

    await db.transaction(async (tx) => {
      const [h] = await tx.select().from(workerLotHolds).where(and(eq(workerLotHolds.companyId, cid), eq(workerLotHolds.id, holdId)));
      if (!h) throw new Error('HOLD_NOT_FOUND');

      await tx
        .update(workerLotHolds)
        .set({
          heldAmount: '0.00',
          perPieceHoldAmount: '0.00',
          perLotHoldAmount: '0.00',
          unresolvedQty: 0,
          manualOverride: true,
          manualReleaseReason: reason,
          releasedByUserId: req.dbUser!.id,
          releaseCondition: `Manual Override: ${reason}`,
          status: 'RELEASED',
          updatedAt: new Date(),
        })
        .where(eq(workerLotHolds.id, holdId));

      const ledgerRows = await tx
        .select()
        .from(workerEarningsLedger)
        .where(
          and(
            eq(workerEarningsLedger.companyId, cid),
            eq(workerEarningsLedger.lotId, h.lotId),
            eq(workerEarningsLedger.workerId, h.workerId),
            ne(workerEarningsLedger.status, 'REVERSED'),
            ne(workerEarningsLedger.status, 'PAID')
          )
        );

      for (const e of ledgerRows) {
        const unpaid = Decimal.max(0, dec(e.netAmount).minus(dec(e.paidAmount)));
        await tx
          .update(workerEarningsLedger)
          .set({
            heldAmount: '0.00',
            perPieceHeldAmount: '0.00',
            perLotHeldAmount: '0.00',
            payableAmount: str2(unpaid),
            holdPolicySnapshot: { ...(e.holdPolicySnapshot as Record<string, unknown>), manual_override: true },
            status: dec(e.paidAmount).gt(0) ? (unpaid.lte(0) ? 'PAID' : 'PARTIALLY_PAID') : 'PAYABLE',
            updatedAt: new Date(),
          })
          .where(eq(workerEarningsLedger.id, e.id));
      }
    });

    await logAudit(cid, req.dbUser!.id, 'MANUAL_HOLD_RELEASE', 'HOLD', holdId, { reason });
    res.json({ released: true });
  });

  router.post('/holds/:holdId/manual-release', requireAuth, attachDbUser, requireCompany, requirePerm('manualReleaseHolds'), releaseHoldHandler);
  router.post('/holds/:holdId/release', requireAuth, attachDbUser, requireCompany, requirePerm('manualReleaseHolds'), releaseHoldHandler);

  // Settings & Hold Overrides
  router.get('/settings/holds', requireAuth, attachDbUser, requireCompany, asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const overrides = await db.select().from(holdRuleOverrides).where(eq(holdRuleOverrides.companyId, cid)).orderBy(asc(holdRuleOverrides.scopeType));
    res.json({
      settings: serializeCompanySettings(req.activeCompanyRow!),
      overrides: overrides.map((o) => ({
        override_id: o.id,
        scope_type: o.scopeType,
        scope_id: o.scopeId,
        scope_label: o.scopeLabel,
        per_piece_hold_enabled: o.perPieceHoldEnabled === null ? null : o.perPieceHoldEnabled ? 1 : 0,
        per_lot_hold_enabled: o.perLotHoldEnabled === null ? null : o.perLotHoldEnabled ? 1 : 0,
      })),
    });
  }));

  router.put('/settings/holds', requireAuth, attachDbUser, requireCompany, requirePerm('manageSettings'), asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const b = req.body || {};
    const c = req.activeCompanyRow!;

    await db.transaction(async (tx) => {
      await tx
        .update(companies)
        .set({
          baseCurrency: b.base_currency ?? c.baseCurrency,
          decimalPrecision: b.decimal_precision ?? c.decimalPrecision,
          dateFormat: b.date_format ?? c.dateFormat,
          lotPrefix: b.lot_prefix ?? c.lotPrefix,
          nextLotSeq: b.next_lot_seq ?? c.nextLotSeq,
          cutterRangeMode: b.cutter_range_mode ?? c.cutterRangeMode,
          requireStageConfirmation: b.require_stage_confirmation ?? c.requireStageConfirmation,
          packingSplitStrict: b.packing_split_strict ?? c.packingSplitStrict,
          partialReturnEnabled: b.partial_return_enabled ?? c.partialReturnEnabled,
          reinspectionRequired: b.reinspection_required ?? c.reinspectionRequired,
          perPieceHoldEnabled: b.per_piece_hold_enabled ?? c.perPieceHoldEnabled,
          perLotHoldEnabled: b.per_lot_hold_enabled ?? c.perLotHoldEnabled,
          holdEffectiveDate: b.hold_effective_date ?? c.holdEffectiveDate,
          allowPartialPayments: b.allow_partial_payments ?? c.allowPartialPayments,
          autoAdvanceRecovery: b.auto_advance_recovery ?? c.autoAdvanceRecovery,
          maxAdvanceRecoveryPct: b.max_advance_recovery_pct !== undefined ? str2(b.max_advance_recovery_pct) : c.maxAdvanceRecoveryPct,
          paymentModes: Array.isArray(b.payment_modes) ? b.payment_modes : c.paymentModes,
          updatedAt: new Date(),
        })
        .where(eq(companies.id, cid));

      if (b.reevaluate_open_lots) {
        await recalculateWorkerHolds(tx, cid);
      }
    });

    await logAudit(cid, req.dbUser!.id, 'UPDATE_SETTINGS', 'COMPANY', cid, b);
    const [updated] = await db.select().from(companies).where(eq(companies.id, cid));
    res.json({ settings: serializeCompanySettings(updated) });
  }));

  const parseOverrideFlag = (v: unknown): boolean | null => {
    if (v === null || v === undefined) return null;
    if (typeof v === 'boolean') return v;
    if (typeof v === 'number') return v !== 0;
    const s = String(v).trim().toUpperCase();
    if (s === 'TRUE' || s === '1' || s === 'ON') return true;
    if (s === 'FALSE' || s === '0' || s === 'OFF') return false;
    return Boolean(v);
  };

  const createOverrideHandler = asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const b = req.body || {};
    const id = genId('hov');
    await db
      .insert(holdRuleOverrides)
      .values({
        id,
        companyId: cid,
        scopeType: String(b.scope_type),
        scopeId: String(b.scope_id),
        scopeLabel: String(b.scope_label || b.scope_id),
        perPieceHoldEnabled: parseOverrideFlag(b.per_piece_hold_enabled),
        perLotHoldEnabled: parseOverrideFlag(b.per_lot_hold_enabled),
      })
      .onConflictDoUpdate({
        target: [holdRuleOverrides.companyId, holdRuleOverrides.scopeType, holdRuleOverrides.scopeId],
        set: {
          scopeLabel: String(b.scope_label || b.scope_id),
          perPieceHoldEnabled: parseOverrideFlag(b.per_piece_hold_enabled),
          perLotHoldEnabled: parseOverrideFlag(b.per_lot_hold_enabled),
          updatedAt: new Date(),
        },
      });
    await recalculateWorkerHolds(db, cid);
    res.status(201).json({ override_id: id });
  });

  const patchOverrideHandler = asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const b = req.body || {};
    await db
      .update(holdRuleOverrides)
      .set({
        perPieceHoldEnabled: parseOverrideFlag(b.per_piece_hold_enabled),
        perLotHoldEnabled: parseOverrideFlag(b.per_lot_hold_enabled),
        updatedAt: new Date(),
      })
      .where(and(eq(holdRuleOverrides.companyId, cid), eq(holdRuleOverrides.id, req.params.overrideId)));
    await recalculateWorkerHolds(db, cid);
    res.json({ updated: true });
  });

  const deleteOverrideHandler = asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    await db.delete(holdRuleOverrides).where(and(eq(holdRuleOverrides.companyId, cid), eq(holdRuleOverrides.id, req.params.overrideId)));
    await recalculateWorkerHolds(db, cid);
    res.json({ deleted: true });
  });

  router.post('/settings/holds/overrides', requireAuth, attachDbUser, requireCompany, requirePerm('manageHolds'), createOverrideHandler);
  router.patch('/settings/holds/overrides/:overrideId', requireAuth, attachDbUser, requireCompany, requirePerm('manageHolds'), patchOverrideHandler);
  router.delete('/settings/holds/overrides/:overrideId', requireAuth, attachDbUser, requireCompany, requirePerm('manageHolds'), deleteOverrideHandler);
  router.post('/settings/hold-overrides', requireAuth, attachDbUser, requireCompany, requirePerm('manageHolds'), createOverrideHandler);
  router.patch('/settings/hold-overrides/:overrideId', requireAuth, attachDbUser, requireCompany, requirePerm('manageHolds'), patchOverrideHandler);
  router.delete('/settings/hold-overrides/:overrideId', requireAuth, attachDbUser, requireCompany, requirePerm('manageHolds'), deleteOverrideHandler);

  router.post('/settings/holds/preview', requireAuth, attachDbUser, requireCompany, asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const c = req.activeCompanyRow!;
    const overrides = await db.select().from(holdRuleOverrides).where(and(eq(holdRuleOverrides.companyId, cid), eq(holdRuleOverrides.active, true)));
    const prod = req.body?.product_id ? (await db.select().from(products).where(eq(products.id, String(req.body.product_id))))[0] : undefined;
    const pol = resolveEffectiveHoldPolicy({
      companyDefaults: {
        perPieceHoldEnabled: c.perPieceHoldEnabled,
        perLotHoldEnabled: c.perLotHoldEnabled,
        defaultPerPieceHold: c.defaultPerPieceHold,
        defaultPerLotHoldPct: c.defaultPerLotHoldPct,
      },
      overrides,
      productGroupId: prod?.productGroupId ?? null,
      workerCategory: req.body?.worker_category,
      stage: req.body?.stage,
      productId: req.body?.product_id,
      workerId: req.body?.worker_id,
    });
    res.json({
      policy: {
        perPieceHoldEnabled: pol.per_piece_hold_enabled,
        perLotHoldEnabled: pol.per_lot_hold_enabled,
        matchedScope: pol.matched_scope,
      },
    });
  }));

  // Advances & Payments
  router.get('/advances', requireAuth, attachDbUser, requireCompany, asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const [aRows, wRows] = await Promise.all([
      db.select().from(workerAdvances).where(eq(workerAdvances.companyId, cid)).orderBy(desc(workerAdvances.advanceDate)),
      db.select().from(workers).where(eq(workers.companyId, cid)),
    ]);
    const wMap = new Map(wRows.map((w) => [w.id, w]));
    res.json({
      advances: aRows.map((a) => ({
        advance_id: a.id,
        worker_id: a.workerId,
        worker_name: wMap.get(a.workerId)?.name || '',
        worker_code: wMap.get(a.workerId)?.code || '',
        amount: Number(a.amount),
        recovered_amount: Number(a.recoveredAmount),
        remaining_amount: Number(a.remainingAmount),
        payment_mode: a.paymentMode,
        reference: a.reference,
        note: a.note,
        advance_date: a.advanceDate.toISOString(),
        status: a.status,
        reversal_reason: a.reversalReason || null,
      })),
    });
  }));

  router.post('/advances', requireAuth, attachDbUser, requireCompany, requirePerm('manageAdvances'), asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const b = req.body || {};
    const workerId = String(b.worker_id || '');
    const amt = round2(b.amount || 0);
    if (!workerId || amt <= 0) return res.status(400).json({ error: 'Valid worker_id and positive amount required' });

    const idempKey = readIdempotencyKey(req);
    const idempHit = await lookupIdempotency(cid, 'ADVANCE_CREATE', idempKey);
    if (idempHit) return res.status(idempHit.responseStatus).json(idempHit.responseBody);

    const id = genId('adv');
    await db.transaction(async (tx) => {
      const [w] = await tx.select().from(workers).where(and(eq(workers.companyId, cid), eq(workers.id, workerId)));
      if (!w) throw new Error('Worker not found');
      await tx.insert(workerAdvances).values({
        id,
        companyId: cid,
        workerId,
        amount: str2(amt),
        remainingAmount: str2(amt),
        paymentMode: String(b.payment_mode || 'Cash'),
        reference: String(b.reference || ''),
        note: String(b.note || ''),
        status: 'OPEN',
      });
      await tx.update(workers).set({ advanceBalance: str2(dec(w.advanceBalance).plus(amt)) }).where(eq(workers.id, workerId));
      await storeIdempotency(tx, cid, 'ADVANCE_CREATE', idempKey, 201, { advance_id: id });
    });
    res.status(201).json({ advance_id: id });
  }));

  router.post('/advances/:advanceId/reverse', requireAuth, attachDbUser, requireCompany, asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const reason = String(req.body?.reason || '').trim();
    if (!hasSupervisorPrivilege(req, 'reverseEntries')) {
      return res.status(403).json({ error: 'Supervisor permission required to reverse advances', code: 'REVERSE_FORBIDDEN' });
    }
    if (reason.length < 3) {
      return res.status(400).json({ error: 'Written reversal reason is required' });
    }
    const outcome = await db.transaction(async (tx) => {
      const [adv] = await tx
        .select()
        .from(workerAdvances)
        .where(and(eq(workerAdvances.companyId, cid), eq(workerAdvances.id, req.params.advanceId)));
      if (!adv) return { status: 404, body: { error: 'Advance not found' } };
      if (adv.status === 'REVERSED') return { status: 422, body: { error: 'Advance is already reversed' } };
      if (dec(adv.recoveredAmount).gt(0)) {
        return { status: 422, body: { error: 'Cannot reverse an advance that has already been partially or fully recovered', code: 'ADVANCE_ALREADY_RECOVERED' } };
      }
      await tx
        .update(workerAdvances)
        .set({ status: 'REVERSED', remainingAmount: '0.00', reversedAt: new Date(), reversalReason: reason, updatedAt: new Date() })
        .where(eq(workerAdvances.id, adv.id));
      const [w] = await tx.select().from(workers).where(eq(workers.id, adv.workerId));
      if (w) {
        await tx
          .update(workers)
          .set({ advanceBalance: str2(Decimal.max(0, dec(w.advanceBalance).minus(dec(adv.remainingAmount)))) })
          .where(eq(workers.id, w.id));
      }
      await tx.insert(companyAuditLogs).values({
        id: genId('aud'),
        companyId: cid,
        actorUserId: req.dbUser!.id,
        action: 'REVERSE_ADVANCE',
        entityType: 'ADVANCE',
        entityId: adv.id,
        details: { worker_id: adv.workerId, amount: Number(adv.amount), reason },
      });
      return { status: 200, body: { reversed: true, advance_id: adv.id } };
    });
    res.status(outcome.status).json(outcome.body);
  }));

  router.get('/payments', requireAuth, attachDbUser, requireCompany, asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const [pRows, wRows] = await Promise.all([
      db.select().from(workerPayments).where(eq(workerPayments.companyId, cid)).orderBy(desc(workerPayments.paymentDate)),
      db.select().from(workers).where(eq(workers.companyId, cid)),
    ]);
    const wMap = new Map(wRows.map((w) => [w.id, w]));
    res.json({
      payments: pRows.map((p) => ({
        payment_id: p.id,
        worker_id: p.workerId,
        worker_name: wMap.get(p.workerId)?.name || '',
        total_paid: Number(p.totalPaid),
        advance_recovered: Number(p.advanceRecovered),
        gross_settled: Number(p.grossSettled),
        payment_mode: p.paymentMode,
        reference: p.reference,
        note: p.note,
        payment_date: p.paymentDate.toISOString(),
        sync_status: p.syncStatus,
      })),
    });
  }));

  const settlePaymentHandler = asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const comp = req.activeCompanyRow!;
    const b = req.body || {};
    const workerId = String(b.worker_id || '');
    const cashPaid = Number(b.cash_paid ?? b.amount ?? 0);
    const advRecovered = Number(b.advance_recovered ?? b.advance_recovery ?? 0);
    const requestedOverride = Boolean(b.allow_recovery_override);
    const selectedEarningIds: string[] = Array.isArray(b.earning_ids) ? b.earning_ids.map(String) : [];

    const idempKey = readIdempotencyKey(req);
    const idempHit = await lookupIdempotency(cid, 'PAYMENT_SETTLE', idempKey);
    if (idempHit) return res.status(idempHit.responseStatus).json(idempHit.responseBody);

    // Unified Supervisor / Admin / Owner RBAC gate for advance recovery cap override
    const hasOverridePerm = hasSupervisorPrivilege(req, 'overrideAdvanceRecoveryCap');

    if (requestedOverride && !hasOverridePerm) {
      await logSecurityEvent(
        'RECOVERY_OVERRIDE_DENIED',
        'DENIED',
        `User ${req.dbUser?.email} denied advance recovery cap override in company ${cid}`,
        req.dbUser?.id ?? null,
        cid
      );
      return res.status(403).json({
        error: 'Supervisor permission required to override advance recovery cap',
        code: 'RECOVERY_OVERRIDE_FORBIDDEN',
      });
    }
    const allowOverride = requestedOverride && hasOverridePerm;

    const outcome = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM workers WHERE id = ${workerId} AND company_id = ${cid} FOR UPDATE`);
      const [w] = await tx.select().from(workers).where(and(eq(workers.companyId, cid), eq(workers.id, workerId)));
      if (!w) return { status: 404, body: { error: 'Worker not found' } };

      const allEarningRows = await tx
        .select()
        .from(workerEarningsLedger)
        .where(and(eq(workerEarningsLedger.companyId, cid), eq(workerEarningsLedger.workerId, workerId), ne(workerEarningsLedger.status, 'REVERSED')))
        .orderBy(asc(workerEarningsLedger.createdAt));

      const earningRows =
        selectedEarningIds.length > 0
          ? allEarningRows.filter((e) => selectedEarningIds.includes(e.id))
          : allEarningRows;

      const openAdvRows = await tx
        .select()
        .from(workerAdvances)
        .where(
          and(
            eq(workerAdvances.companyId, cid),
            eq(workerAdvances.workerId, workerId),
            ne(workerAdvances.status, 'RECOVERED'),
            ne(workerAdvances.status, 'REVERSED')
          )
        )
        .orderBy(asc(workerAdvances.advanceDate));

      let plan;
      try {
        plan = planWorkerPaymentSettlement({
          cashPaid,
          advanceRecovered: advRecovered,
          maxAdvanceRecoveryPct: comp.maxAdvanceRecoveryPct,
          allowPartialPayments: comp.allowPartialPayments,
          allowRecoveryOverride: allowOverride,
          earningRows: earningRows.map((e) => ({ id: e.id, payableAmount: e.payableAmount, paidAmount: e.paidAmount, heldAmount: e.heldAmount })),
          openAdvanceRows: openAdvRows.map((a) => ({ id: a.id, remainingAmount: a.remainingAmount, recoveredAmount: a.recoveredAmount })),
        });
      } catch (err) {
        if (err instanceof SettlementValidationError) {
          return { status: 422, body: { error: err.message, code: err.code } };
        }
        throw err;
      }

      for (const alloc of plan.earningAllocations) {
        await tx
          .update(workerEarningsLedger)
          .set({
            paidAmount: str2(alloc.nextPaidAmount),
            payableAmount: str2(alloc.nextPayableAmount),
            status: alloc.nextStatus,
            updatedAt: new Date(),
          })
          .where(eq(workerEarningsLedger.id, alloc.earning_id));
      }

      for (const advAlloc of plan.advanceAllocations) {
        await tx
          .update(workerAdvances)
          .set({
            recoveredAmount: str2(advAlloc.nextRecoveredAmount),
            remainingAmount: str2(advAlloc.nextRemainingAmount),
            status: advAlloc.nextStatus,
            updatedAt: new Date(),
          })
          .where(eq(workerAdvances.id, advAlloc.advance_id));
      }

      const paymentMode = String(b.payment_mode || 'Cash').trim() || 'Cash';
      await tx
        .update(workers)
        .set({ advanceBalance: str2(plan.nextWorkerAdvanceBalance), preferredPaymentMode: paymentMode, updatedAt: new Date() })
        .where(eq(workers.id, workerId));

      const payId = genId('pay');
      await tx.insert(workerPayments).values({
        id: payId,
        companyId: cid,
        workerId,
        totalPaid: str2(plan.cashPaid),
        advanceRecovered: str2(plan.advanceRecovered),
        grossSettled: str2(plan.grossSettled),
        maxRecoveryCapApplied: comp.maxAdvanceRecoveryPct,
        paymentMode,
        reference: String(b.reference || ''),
        note: String(b.note || ''),
        allocations: plan.earningAllocations.map((a) => ({ earning_id: a.earning_id, settled: a.settled })),
      });

      const allocRowsToInsert: Array<typeof workerPaymentAllocations.$inferInsert> = [];
      for (const a of plan.earningAllocations) {
        if (a.settled > 0) {
          allocRowsToInsert.push({
            id: genId('wpa'),
            companyId: cid,
            paymentId: payId,
            earningId: a.earning_id,
            advanceId: null,
            allocationType: 'EARNING',
            allocatedAmount: str2(a.settled),
          });
        }
      }
      for (const a of plan.advanceAllocations) {
        if (a.recovered > 0) {
          allocRowsToInsert.push({
            id: genId('wpa'),
            companyId: cid,
            paymentId: payId,
            earningId: null,
            advanceId: a.advance_id,
            allocationType: 'ADVANCE_RECOVERY',
            allocatedAmount: str2(a.recovered),
          });
        }
      }
      if (allocRowsToInsert.length > 0) {
        await tx.insert(workerPaymentAllocations).values(allocRowsToInsert);
      }

      if (allowOverride) {
        await tx.insert(companyAuditLogs).values({
          id: genId('aud'),
          companyId: cid,
          actorUserId: req.dbUser!.id,
          action: 'PAYMENT_RECOVERY_OVERRIDE',
          entityType: 'PAYMENT',
          entityId: payId,
          details: {
            worker_id: workerId,
            override_used: true,
            override_by_user_id: req.dbUser!.id,
            max_recovery_cap_pct: Number(comp.maxAdvanceRecoveryPct),
            max_allowed_recovery: plan.maxAllowedRecovery,
            advance_recovered: plan.advanceRecovered,
            cash_paid: plan.cashPaid,
            gross_settled: plan.grossSettled,
          },
        });
      }

      const respBody = { payment_id: payId, settled: plan.grossSettled, ...plan };
      await storeIdempotency(tx, cid, 'PAYMENT_SETTLE', idempKey, 201, respBody);
      return { status: 201, body: respBody };
    });

    res.status(outcome.status).json(outcome.body);
  });

  router.post('/payments', requireAuth, attachDbUser, requireCompany, requirePerm('managePayments'), settlePaymentHandler);
  router.post('/payments/settle', requireAuth, attachDbUser, requireCompany, requirePerm('managePayments'), settlePaymentHandler);

  // =========================================================================
  // 11. REPORTS (SUMMARY + 6 REPORTS + UTF-8 BOM CSV)
  // =========================================================================
  router.get('/reports/summary', requireAuth, attachDbUser, requireCompany, asyncRoute(async (req, res) => {
    res.json(await getReportsSummary(req.activeCompanyId!));
  }));

  router.get('/reports/:type', requireAuth, attachDbUser, requireCompany, asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const reportType = req.params.type;
    const filters: ReportFilter = {
      from: typeof req.query.from === 'string' && req.query.from ? req.query.from : undefined,
      to: typeof req.query.to === 'string' && req.query.to ? req.query.to : undefined,
      workerId: typeof req.query.workerId === 'string' && req.query.workerId ? req.query.workerId : undefined,
      role: typeof req.query.role === 'string' && req.query.role ? req.query.role : undefined,
      productGroupId: typeof req.query.productGroupId === 'string' && req.query.productGroupId ? req.query.productGroupId : undefined,
      lotId: typeof req.query.lotId === 'string' && req.query.lotId ? req.query.lotId : undefined,
    };

    let data: Record<string, unknown>;
    if (reportType === 'lot-wip') data = await getLotWipReport(cid, filters);
    else if (reportType === 'packing-quality') data = await getPackingQualityReport(cid, filters);
    else if (reportType === 'worker-statement') data = await getWorkerStatementReport(cid, filters);
    else if (reportType === 'labour-variance') data = await getLabourVarianceReport(cid, filters);
    else if (reportType === 'holds') data = await getFinancialHoldsReport(cid, filters);
    else if (reportType === 'advances') data = await getAdvancesExposureReport(cid, filters);
    else return res.status(404).json({ error: `Unknown report type: ${reportType}` });

    if (req.query.format === 'csv') {
      const { filename, csv } = buildReportCsv(reportType, data);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      return res.send(csv);
    }
    res.json(data);
  }));

  // =========================================================================
  // 12. AUDIT & BACKUP / RESTORE
  // =========================================================================
  router.get('/audit', requireAuth, attachDbUser, requireCompany, requirePerm('viewAudit'), asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const [audits, sec] = await Promise.all([
      db.select().from(companyAuditLogs).where(eq(companyAuditLogs.companyId, cid)).orderBy(desc(companyAuditLogs.createdAt)).limit(50),
      db.select().from(securityEvents).orderBy(desc(securityEvents.createdAt)).limit(50),
    ]);
    res.json({
      company_audit: audits.map((a) => ({
        audit_id: a.id,
        action: a.action,
        entity_type: a.entityType,
        entity_id: a.entityId,
        details: a.details,
        created_at: a.createdAt.toISOString(),
      })),
      security_events: sec.map((s) => ({
        event_id: s.id,
        event_type: s.eventType,
        outcome: s.outcome,
        message: s.message,
        created_at: s.createdAt.toISOString(),
      })),
    });
  }));

  async function buildCompanyBackupPayload(cid: string) {
    const [
      comp, sg, pg, pgr, pt, br, prd, pr, wrk, rsn, dpr, hov, lt, pe, pse, ppb, prc, alt, def, wel, wlh, adv, pay, wpa,
    ] = await Promise.all([
      db.select().from(companies).where(eq(companies.id, cid)),
      db.select().from(sizeGroups).where(eq(sizeGroups.companyId, cid)),
      db.select().from(productGroups).where(eq(productGroups.companyId, cid)),
      db.select().from(productGroupStageRates).where(eq(productGroupStageRates.companyId, cid)),
      db.select().from(productTypes).where(eq(productTypes.companyId, cid)),
      db.select().from(brands).where(eq(brands.companyId, cid)),
      db.select().from(products).where(eq(products.companyId, cid)),
      db.select().from(productRates).where(eq(productRates.companyId, cid)),
      db.select().from(workers).where(eq(workers.companyId, cid)),
      db.select().from(reasonMasters).where(eq(reasonMasters.companyId, cid)),
      db.select().from(defectPenaltyRules).where(eq(defectPenaltyRules.companyId, cid)),
      db.select().from(holdRuleOverrides).where(eq(holdRuleOverrides.companyId, cid)),
      db.select().from(lots).where(eq(lots.companyId, cid)),
      db.select().from(productionEntries).where(eq(productionEntries.companyId, cid)),
      db.select().from(packingSplitEntries).where(eq(packingSplitEntries.companyId, cid)),
      db.select().from(packerPieceBalances).where(eq(packerPieceBalances.companyId, cid)),
      db.select().from(packerReconciliations).where(eq(packerReconciliations.companyId, cid)),
      db.select().from(alterations).where(eq(alterations.companyId, cid)),
      db.select().from(defects).where(eq(defects.companyId, cid)),
      db.select().from(workerEarningsLedger).where(eq(workerEarningsLedger.companyId, cid)),
      db.select().from(workerLotHolds).where(eq(workerLotHolds.companyId, cid)),
      db.select().from(workerAdvances).where(eq(workerAdvances.companyId, cid)),
      db.select().from(workerPayments).where(eq(workerPayments.companyId, cid)),
      db.select().from(workerPaymentAllocations).where(eq(workerPaymentAllocations.companyId, cid)),
    ]);

    return {
      schema_version: 'nexus_wlo_pg_v2',
      exported_at: new Date().toISOString(),
      company_id: cid,
      company: comp[0] ?? null,
      tables: {
        sizeGroups: sg,
        productGroups: pg,
        productGroupStageRates: pgr,
        productTypes: pt,
        brands: br,
        products: prd,
        productRates: pr,
        workers: wrk,
        reasonMasters: rsn,
        defectPenaltyRules: dpr,
        holdRuleOverrides: hov,
        lots: lt,
        productionEntries: pe,
        packingSplitEntries: pse,
        packerPieceBalances: ppb,
        packerReconciliations: prc,
        alterations: alt,
        defects: def,
        workerEarningsLedger: wel,
        workerLotHolds: wlh,
        workerAdvances: adv,
        workerPayments: pay,
        workerPaymentAllocations: wpa,
      },
    };
  }

  router.get('/backups', requireAuth, attachDbUser, requireCompany, asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const [compBaks, allBaks] = await Promise.all([
      db.select().from(backupRecords).where(eq(backupRecords.companyId, cid)).orderBy(desc(backupRecords.createdAt)),
      db.select().from(backupRecords).orderBy(desc(backupRecords.createdAt)).limit(30),
    ]);
    const mapRow = (b: typeof backupRecords.$inferSelect) => ({
      backup_id: b.id,
      scope: b.scope,
      filename: b.filename,
      checksum_sha256: b.checksumSha256,
      encrypted: b.encrypted ? 1 : 0,
      size_bytes: b.sizeBytes,
      status: b.status,
      created_at: b.createdAt.toISOString(),
    });
    res.json({ company_backups: compBaks.map(mapRow), all_backups: allBaks.map(mapRow) });
  }));

  router.post('/backups/company', requireAuth, attachDbUser, requireCompany, requirePerm('manageBackups'), asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const payload = await buildCompanyBackupPayload(cid);
    const jsonStr = JSON.stringify(payload);
    const checksum = crypto.createHash('sha256').update(jsonStr).digest('hex');
    const id = genId('bak');
    const filename = `nexus-${req.activeCompanyRow!.shortCode.toLowerCase()}-${new Date().toISOString().slice(0, 10)}.json`;
    await db.insert(backupRecords).values({
      id,
      companyId: cid,
      scope: 'COMPANY',
      filename,
      checksumSha256: checksum,
      sizeBytes: Buffer.byteLength(jsonStr, 'utf8'),
      payloadJson: payload,
      createdByUserId: req.dbUser!.id,
    });
    res.status(201).json({ backup_id: id, filename, checksum_sha256: checksum });
  }));

  router.post('/backups/full', requireAuth, attachDbUser, requireCompany, requirePerm('manageBackups'), asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const payload = await buildCompanyBackupPayload(cid);
    const jsonStr = JSON.stringify(payload);
    const checksum = crypto.createHash('sha256').update(jsonStr).digest('hex');
    const id = genId('bak');
    const filename = `nexus-full-${new Date().toISOString().slice(0, 10)}.json`;
    await db.insert(backupRecords).values({
      id,
      companyId: cid,
      scope: 'FULL',
      filename,
      checksumSha256: checksum,
      sizeBytes: Buffer.byteLength(jsonStr, 'utf8'),
      payloadJson: payload,
      createdByUserId: req.dbUser!.id,
    });
    res.status(201).json({ backup_id: id, filename, checksum_sha256: checksum });
  }));

  router.get('/backup/export', requireAuth, attachDbUser, requireCompany, asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const payload = await buildCompanyBackupPayload(cid);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="nexus-backup-${req.activeCompanyRow!.shortCode.toLowerCase()}.json"`);
    res.send(JSON.stringify(payload, null, 2));
  }));

  const rowRecordSchema = z.object({ id: z.string().min(1) }).passthrough();
  const backupPayloadSchema = z.object({
    schema_version: z.literal('nexus_wlo_pg_v2'),
    exported_at: z.string().optional(),
    company_id: z.string().optional(),
    tables: z.object({
      sizeGroups: z.array(rowRecordSchema).optional().default([]),
      productGroups: z.array(rowRecordSchema).optional().default([]),
      productGroupStageRates: z.array(rowRecordSchema).optional().default([]),
      productTypes: z.array(rowRecordSchema).optional().default([]),
      brands: z.array(rowRecordSchema).optional().default([]),
      products: z.array(rowRecordSchema).optional().default([]),
      productRates: z.array(rowRecordSchema).optional().default([]),
      workers: z.array(rowRecordSchema).optional().default([]),
      reasonMasters: z.array(rowRecordSchema).optional().default([]),
      defectPenaltyRules: z.array(rowRecordSchema).optional().default([]),
      holdRuleOverrides: z.array(rowRecordSchema).optional().default([]),
      lots: z.array(rowRecordSchema).optional().default([]),
      productionEntries: z.array(rowRecordSchema).optional().default([]),
      packingSplitEntries: z.array(rowRecordSchema).optional().default([]),
      packerPieceBalances: z.array(rowRecordSchema).optional().default([]),
      packerReconciliations: z.array(rowRecordSchema).optional().default([]),
      alterations: z.array(rowRecordSchema).optional().default([]),
      defects: z.array(rowRecordSchema).optional().default([]),
      workerEarningsLedger: z.array(rowRecordSchema).optional().default([]),
      workerLotHolds: z.array(rowRecordSchema).optional().default([]),
      workerAdvances: z.array(rowRecordSchema).optional().default([]),
      workerPayments: z.array(rowRecordSchema).optional().default([]),
      workerPaymentAllocations: z.array(rowRecordSchema).optional().default([]),
    }),
  });

  const restoreCompanyTables = async (cid: string, payload: Record<string, unknown>) => {
    const parsedResult = backupPayloadSchema.safeParse(payload);
    if (!parsedResult.success) {
      const msg = parsedResult.error.issues.map((i) => `${i.path.join('.') || 'payload'}: ${i.message}`).join('; ');
      throw new Error(`INVALID_BACKUP_SCHEMA: ${msg}`);
    }
    const parsed = parsedResult.data;
    const rawTables = parsed.tables;

    const tableEntries = [
      { key: 'sizeGroups', prefix: 'sg', table: sizeGroups },
      { key: 'productGroups', prefix: 'pg', table: productGroups },
      { key: 'productGroupStageRates', prefix: 'pgr', table: productGroupStageRates },
      { key: 'productTypes', prefix: 'pt', table: productTypes },
      { key: 'brands', prefix: 'br', table: brands },
      { key: 'products', prefix: 'prd', table: products },
      { key: 'productRates', prefix: 'pr', table: productRates },
      { key: 'workers', prefix: 'wrk', table: workers },
      { key: 'reasonMasters', prefix: 'rsn', table: reasonMasters },
      { key: 'defectPenaltyRules', prefix: 'dpr', table: defectPenaltyRules },
      { key: 'holdRuleOverrides', prefix: 'hov', table: holdRuleOverrides },
      { key: 'lots', prefix: 'lot', table: lots },
      { key: 'productionEntries', prefix: 'pe', table: productionEntries },
      { key: 'packingSplitEntries', prefix: 'pse', table: packingSplitEntries },
      { key: 'packerPieceBalances', prefix: 'ppb', table: packerPieceBalances },
      { key: 'packerReconciliations', prefix: 'rec', table: packerReconciliations },
      { key: 'alterations', prefix: 'alt', table: alterations },
      { key: 'defects', prefix: 'def', table: defects },
      { key: 'workerEarningsLedger', prefix: 'wel', table: workerEarningsLedger },
      { key: 'workerLotHolds', prefix: 'hld', table: workerLotHolds },
      { key: 'workerAdvances', prefix: 'adv', table: workerAdvances },
      { key: 'workerPayments', prefix: 'pay', table: workerPayments },
      { key: 'workerPaymentAllocations', prefix: 'wpa', table: workerPaymentAllocations },
    ] as const;

    // Detect cross-company restore OR any incoming primary-key collision with another company
    let needsRemap = Boolean(parsed.company_id && parsed.company_id !== cid);
    if (!needsRemap) {
      for (const spec of tableEntries) {
        const rows = rawTables[spec.key];
        if (!rows.length) continue;
        const ids = rows.map((r) => r.id);
        const existingOther = await db
          .select({ id: spec.table.id })
          .from(spec.table)
          .where(and(inArray(spec.table.id, ids), ne(spec.table.companyId, cid)))
          .limit(1);
        if (existingOther.length > 0) {
          needsRemap = true;
          break;
        }
      }
    }

    // Build deterministic ID remap table across all tables when restoring into another company
    const idMap = new Map<string, string>();
    if (needsRemap) {
      for (const spec of tableEntries) {
        for (const row of rawTables[spec.key]) {
          if (!idMap.has(row.id)) {
            idMap.set(row.id, genId(spec.prefix));
          }
        }
      }
    }

    const remapId = (val: unknown): unknown => {
      if (!needsRemap || typeof val !== 'string' || !val) return val;
      return idMap.get(val) ?? val;
    };

    const fkKeys = [
      'sizeGroupId',
      'defaultSizeGroupId',
      'productGroupId',
      'productTypeId',
      'brandId',
      'productId',
      'workerId',
      'lotId',
      'cutterId',
      'defaultCutterId',
      'defaultDefectRuleId',
      'defaultPenaltyRuleId',
      'packerId',
      'stitcherId',
      'originalStitcherId',
      'alterationWorkerId',
      'productionEntryId',
      'packingSplitEntryId',
      'alterationId',
      'assignmentId',
      'balanceId',
      'sourceBalanceId',
      'defectPenaltyRuleId',
      'penaltyRuleId',
      'reasonId',
      'paymentId',
      'earningId',
      'advanceId',
    ];

    const prepareRows = (tableKey: string, rows: Array<Record<string, unknown>> = []) =>
      rows.map((r) => {
        const out: Record<string, unknown> = { ...r, companyId: cid };
        out.id = remapId(out.id);

        if (needsRemap) {
          for (const fk of fkKeys) {
            if (fk in out && typeof out[fk] === 'string') {
              out[fk] = remapId(out[fk]);
            }
          }
          if (tableKey === 'holdRuleOverrides' && out.scopeType !== 'STAGE' && typeof out.scopeId === 'string') {
            out.scopeId = remapId(out.scopeId);
          }
          if (tableKey === 'lots') {
            if (Array.isArray(out.snapshotRates)) {
              out.snapshotRates = out.snapshotRates.map((sr) => {
                if (!sr || typeof sr !== 'object') return sr;
                const copy = { ...(sr as Record<string, unknown>) };
                if (typeof copy.worker_id === 'string') copy.worker_id = remapId(copy.worker_id);
                if (typeof copy.rate_id === 'string') copy.rate_id = remapId(copy.rate_id);
                return copy;
              });
            }
            if (out.snapshotMeta && typeof out.snapshotMeta === 'object') {
              const meta = { ...(out.snapshotMeta as Record<string, unknown>) };
              if (typeof meta.product_group_id === 'string') meta.product_group_id = remapId(meta.product_group_id);
              out.snapshotMeta = meta;
            }
          }
          if (tableKey === 'workerPayments' && Array.isArray(out.allocations)) {
            out.allocations = out.allocations.map((al) => {
              if (!al || typeof al !== 'object') return al;
              const copy = { ...(al as Record<string, unknown>) };
              if (typeof copy.earning_id === 'string') copy.earning_id = remapId(copy.earning_id);
              return copy;
            });
          }
          if (tableKey === 'workerLotHolds') {
            out.releasedByUserId = null;
          }
        }

        for (const k of ['createdAt', 'updatedAt', 'completedAt', 'advanceDate', 'paymentDate', 'archivedAt', 'lastAccessedAt']) {
          if (typeof out[k] === 'string') out[k] = new Date(out[k] as string);
        }
        return out;
      });

    await db.transaction(async (tx) => {
      // Clean company operational & master records in dependency order before re-seeding
      await tx.delete(workerPaymentAllocations).where(eq(workerPaymentAllocations.companyId, cid));
      await tx.delete(workerPayments).where(eq(workerPayments.companyId, cid));
      await tx.delete(workerAdvances).where(eq(workerAdvances.companyId, cid));
      await tx.delete(workerLotHolds).where(eq(workerLotHolds.companyId, cid));
      await tx.delete(workerEarningsLedger).where(eq(workerEarningsLedger.companyId, cid));
      await tx.delete(defects).where(eq(defects.companyId, cid));
      await tx.delete(packerReconciliations).where(eq(packerReconciliations.companyId, cid));
      await tx.delete(alterations).where(eq(alterations.companyId, cid));
      await tx.delete(packerPieceBalances).where(eq(packerPieceBalances.companyId, cid));
      await tx.delete(packingSplitEntries).where(eq(packingSplitEntries.companyId, cid));
      await tx.delete(productionEntries).where(eq(productionEntries.companyId, cid));
      await tx.delete(lots).where(eq(lots.companyId, cid));
      await tx.delete(holdRuleOverrides).where(eq(holdRuleOverrides.companyId, cid));
      await tx.delete(reasonMasters).where(eq(reasonMasters.companyId, cid));
      await tx.delete(defectPenaltyRules).where(eq(defectPenaltyRules.companyId, cid));
      await tx.delete(productRates).where(eq(productRates.companyId, cid));
      await tx.delete(products).where(eq(products.companyId, cid));
      await tx.delete(workers).where(eq(workers.companyId, cid));
      await tx.delete(brands).where(eq(brands.companyId, cid));
      await tx.delete(productTypes).where(eq(productTypes.companyId, cid));
      await tx.delete(productGroupStageRates).where(eq(productGroupStageRates.companyId, cid));
      await tx.delete(productGroups).where(eq(productGroups.companyId, cid));
      await tx.delete(sizeGroups).where(eq(sizeGroups.companyId, cid));

      const preparedProducts = prepareRows('products', rawTables.products);
      const preparedReasons = prepareRows('reasonMasters', rawTables.reasonMasters);
      const deferredProdDefectRules = preparedProducts
        .filter((p) => typeof p.defaultDefectRuleId === 'string' && p.defaultDefectRuleId)
        .map((p) => ({ id: String(p.id), ruleId: String(p.defaultDefectRuleId) }));
      const deferredReasonPenaltyRules = preparedReasons
        .filter((r) => typeof r.defaultPenaltyRuleId === 'string' && r.defaultPenaltyRuleId)
        .map((r) => ({ id: String(r.id), ruleId: String(r.defaultPenaltyRuleId) }));

      if (rawTables.sizeGroups.length) await tx.insert(sizeGroups).values(prepareRows('sizeGroups', rawTables.sizeGroups) as never);
      if (rawTables.productGroups.length) await tx.insert(productGroups).values(prepareRows('productGroups', rawTables.productGroups) as never);
      if (rawTables.productGroupStageRates.length) await tx.insert(productGroupStageRates).values(prepareRows('productGroupStageRates', rawTables.productGroupStageRates) as never);
      if (rawTables.productTypes.length) await tx.insert(productTypes).values(prepareRows('productTypes', rawTables.productTypes) as never);
      if (rawTables.brands.length) await tx.insert(brands).values(prepareRows('brands', rawTables.brands) as never);
      if (rawTables.workers.length) await tx.insert(workers).values(prepareRows('workers', rawTables.workers) as never);
      if (preparedProducts.length) {
        await tx.insert(products).values(preparedProducts.map((p) => ({ ...p, defaultDefectRuleId: null })) as never);
      }
      if (rawTables.productRates.length) await tx.insert(productRates).values(prepareRows('productRates', rawTables.productRates) as never);
      if (preparedReasons.length) {
        await tx.insert(reasonMasters).values(preparedReasons.map((r) => ({ ...r, defaultPenaltyRuleId: null })) as never);
      }
      if (rawTables.defectPenaltyRules.length) await tx.insert(defectPenaltyRules).values(prepareRows('defectPenaltyRules', rawTables.defectPenaltyRules) as never);
      for (const link of deferredProdDefectRules) {
        await tx.update(products).set({ defaultDefectRuleId: link.ruleId }).where(and(eq(products.companyId, cid), eq(products.id, link.id)));
      }
      for (const link of deferredReasonPenaltyRules) {
        await tx.update(reasonMasters).set({ defaultPenaltyRuleId: link.ruleId }).where(and(eq(reasonMasters.companyId, cid), eq(reasonMasters.id, link.id)));
      }
      if (rawTables.holdRuleOverrides.length) await tx.insert(holdRuleOverrides).values(prepareRows('holdRuleOverrides', rawTables.holdRuleOverrides) as never);
      if (rawTables.lots.length) await tx.insert(lots).values(prepareRows('lots', rawTables.lots) as never);
      if (rawTables.productionEntries.length) await tx.insert(productionEntries).values(prepareRows('productionEntries', rawTables.productionEntries) as never);
      if (rawTables.packingSplitEntries.length) await tx.insert(packingSplitEntries).values(prepareRows('packingSplitEntries', rawTables.packingSplitEntries) as never);
      if (rawTables.packerPieceBalances.length) await tx.insert(packerPieceBalances).values(prepareRows('packerPieceBalances', rawTables.packerPieceBalances) as never);
      if (rawTables.alterations.length) await tx.insert(alterations).values(prepareRows('alterations', rawTables.alterations) as never);
      if (rawTables.packerReconciliations.length) await tx.insert(packerReconciliations).values(prepareRows('packerReconciliations', rawTables.packerReconciliations) as never);
      if (rawTables.defects.length) await tx.insert(defects).values(prepareRows('defects', rawTables.defects) as never);
      if (rawTables.workerEarningsLedger.length) await tx.insert(workerEarningsLedger).values(prepareRows('workerEarningsLedger', rawTables.workerEarningsLedger) as never);
      if (rawTables.workerLotHolds.length) await tx.insert(workerLotHolds).values(prepareRows('workerLotHolds', rawTables.workerLotHolds) as never);
      if (rawTables.workerAdvances.length) await tx.insert(workerAdvances).values(prepareRows('workerAdvances', rawTables.workerAdvances) as never);
      if (rawTables.workerPayments.length) await tx.insert(workerPayments).values(prepareRows('workerPayments', rawTables.workerPayments) as never);
      if (rawTables.workerPaymentAllocations.length) await tx.insert(workerPaymentAllocations).values(prepareRows('workerPaymentAllocations', rawTables.workerPaymentAllocations) as never);
    });

    return { remapped: needsRemap, remapped_count: idMap.size };
  };

  router.post('/backups/:backupId/restore', requireAuth, attachDbUser, requireCompany, requirePerm('manageBackups'), asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const [bak] = await db.select().from(backupRecords).where(and(eq(backupRecords.companyId, cid), eq(backupRecords.id, req.params.backupId)));
    if (!bak) return res.status(404).json({ error: 'Backup record not found' });
    const meta = await restoreCompanyTables(cid, bak.payloadJson);
    await logAudit(cid, req.dbUser!.id, 'RESTORE_BACKUP', 'BACKUP', bak.id, { filename: bak.filename, ...meta });
    res.json({ restored: true, ...meta });
  }));

  router.post('/backup/restore', requireAuth, attachDbUser, requireCompany, requirePerm('manageBackups'), asyncRoute(async (req, res) => {
    const cid = req.activeCompanyId!;
    const payload = (req.body ?? {}) as Record<string, unknown>;
    let meta: { remapped: boolean; remapped_count: number };
    try {
      meta = await restoreCompanyTables(cid, payload);
    } catch (err) {
      return res.status(422).json({ error: err instanceof Error ? err.message : 'Invalid backup JSON', code: 'INVALID_BACKUP_SCHEMA' });
    }
    await logAudit(cid, req.dbUser!.id, 'RESTORE_JSON_BACKUP', 'BACKUP', cid, { exported_at: payload.exported_at, ...meta });
    res.json({ restored: true, ...meta });
  }));

  // Global error handler
  router.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof z.ZodError) {
      return res.status(400).json({ error: err.issues.map((i) => i.message).join('; '), code: 'VALIDATION_ERROR' });
    }
    console.error('[Nexus API Error]', err);
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Internal server error',
      code: 'INTERNAL_ERROR',
    });
  });

  return router;
}
