import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type http from 'node:http';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { and, eq, inArray } from 'drizzle-orm';
import { createNexusApp } from './index.ts';
import { db, pool } from '../src/db/index.ts';
import {
  companies,
  companyAuditLogs,
  companyMemberships,
  lots,
  products,
  users,
  workerEarningsLedger,
  workerLotHolds,
  workers,
} from '../src/db/schema.ts';
import { recalculateWorkerHolds } from '../src/lib/wlo/holds.ts';
import Decimal from 'decimal.js';

describe('Nexus WLO PostgreSQL + Firebase Auth Integration Suite', () => {
  let server: http.Server;
  let baseUrl = '';
  const uidA = `test_uid_a_${Date.now()}`;
  const uidB = `test_uid_b_${Date.now()}`;
  const uidStaff = `test_uid_staff_${Date.now()}`;
  let companyAId = '';
  let companyBId = '';

  const createdIds: string[] = [];

  async function api(
    path: string,
    opts: { token?: string; companyId?: string; method?: string; body?: unknown; headers?: Record<string, string> } = {}
  ) {
    const headers: Record<string, string> = { ...(opts.headers || {}) };
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    if (opts.companyId) headers['x-company-id'] = opts.companyId;
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${baseUrl}/api/v1${path}`, {
      method: opts.method || 'GET',
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const bytes = Buffer.from(await res.arrayBuffer());
    const text = bytes.toString('utf8');
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      json = { raw: text };
    }
    return { status: res.status, json, text, bytes, headers: res.headers };
  }

  before(async () => {
    const makeToken = (uid: string, name: string): DecodedIdToken => ({
      uid,
      email: `${uid}@test.local`,
      name,
      aud: 'test-project',
      auth_time: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
      iat: Math.floor(Date.now() / 1000),
      iss: 'https://securetoken.google.com/test-project',
      sub: uid,
      firebase: { identities: {}, sign_in_provider: 'google.com' },
    });

    const ctx = createNexusApp({
      skipInitialSeed: true,
      verifyToken: async (token: string) => {
        if (token === 'token_a') return makeToken(uidA, 'Test Admin A');
        if (token === 'token_b') return makeToken(uidB, 'Test Admin B');
        if (token === 'token_staff') return makeToken(uidStaff, 'Test Staff A');
        throw new Error('Invalid test token');
      },
    });
    server = ctx.app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind ephemeral port');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    try {
      if (createdIds.length > 0) {
        await db.delete(companies).where(inArray(companies.id, createdIds));
      }
      await db.delete(users).where(inArray(users.uid, [uidA, uidB, uidStaff]));
    } finally {
      server.close();
      await pool.end();
    }
  });

  it('rejects unauthenticated requests and enforces 404 ERP scope lock', async () => {
    const unauth = await api('/dashboard');
    assert.equal(unauth.status, 401);

    for (const removed of ['/parties', '/customers', '/suppliers', '/raw-materials', '/invoices', '/journals', '/gst']) {
      const r = await api(removed, { token: 'token_a' });
      assert.equal(r.status, 404, `Expected 404 for out-of-scope route ${removed}`);
      assert.equal(r.json.code, 'OUT_OF_SCOPE');
    }
  });

  it('creates isolated multi-tenant companies and blocks cross-company access', async () => {
    const ca = await api('/companies', {
      token: 'token_a',
      method: 'POST',
      body: {
        display_name: 'Test Textile A',
        short_code: 'TTA',
        lot_prefix: 'TTA',
        cutter_range_mode: 'STRICT',
        per_piece_hold_enabled: true,
        per_lot_hold_enabled: true,
        max_advance_recovery_pct: 50,
      },
    });
    assert.equal(ca.status, 201);
    companyAId = String(ca.json.company_id);
    createdIds.push(companyAId);

    const cb = await api('/companies', {
      token: 'token_b',
      method: 'POST',
      body: { display_name: 'Test Textile B', short_code: 'TTB', lot_prefix: 'TTB' },
    });
    assert.equal(cb.status, 201);
    companyBId = String(cb.json.company_id);
    createdIds.push(companyBId);

    const cross = await api('/lots', { token: 'token_b', companyId: companyAId });
    assert.equal(cross.status, 403);
    assert.equal(cross.json.code, 'FORBIDDEN_COMPANY');
  });

  it('enforces Group Inheritance (+₹12/doz Delta), Frozen Lot Snapshots, 3-Way Packing Split, Holds MAX invariant, Advance Cap & 6 Reports', async () => {
    // 1. Create Size Group + Product Group (Kids Lower) with 4 stage rates
    const sg = await api('/size-groups', {
      token: 'token_a',
      companyId: companyAId,
      method: 'POST',
      body: { name: 'Kids Numerical', sizes: ['16', '18', '20'] },
    });
    assert.equal(sg.status, 201);
    const sgId = String(sg.json.size_group_id);

    const pg = await api('/product-groups', {
      token: 'token_a',
      companyId: companyAId,
      method: 'POST',
      body: {
        code: 'KL',
        name: 'Kids Lower',
        default_size_group_id: sgId,
        rates: [
          { stage: 'CUTTING', rate_basis: 'PER_DOZEN', rate: 72, alteration_rate: 0 },
          { stage: 'PRINTING', rate_basis: 'PER_DOZEN', rate: 60, alteration_rate: 0 },
          { stage: 'STITCHING', rate_basis: 'PER_DOZEN', rate: 144, alteration_rate: 36 },
          { stage: 'PACKING', rate_basis: 'PER_DOZEN', rate: 48, alteration_rate: 0 },
        ],
      },
    });
    assert.equal(pg.status, 201);
    const pgId = String(pg.json.product_group_id);

    // 2. Create Product B with GROUP_DELTA +₹12/doz on STITCHING (144 + 12 = 156/doz = ₹13/pc)
    const prodB = await api('/products', {
      token: 'token_a',
      companyId: companyAId,
      method: 'POST',
      body: {
        sku: 'KL-B-102',
        name: 'Product B Zip Lower',
        product_group_id: pgId,
        size_mode: 'CUSTOM',
        custom_sizes: ['16', '18', '20'],
        rates: [
          { stage: 'CUTTING', pricing_mode: 'INHERIT_GROUP', rate_basis: 'PER_DOZEN', rate: 72 },
          { stage: 'PRINTING', pricing_mode: 'INHERIT_GROUP', rate_basis: 'PER_DOZEN', rate: 60 },
          { stage: 'STITCHING', pricing_mode: 'GROUP_DELTA', delta_amount: 12, delta_basis: 'PER_DOZEN', rate_basis: 'PER_DOZEN', rate: 156, alteration_rate: 36 },
          { stage: 'PACKING', pricing_mode: 'INHERIT_GROUP', rate_basis: 'PER_DOZEN', rate: 48 },
        ],
      },
    });
    assert.equal(prodB.status, 201);
    const prodBId = String(prodB.json.product_id);
    const effStitch = (prodB.json.product as { effective_rates: Record<string, { rate: number }> }).effective_rates.STITCHING;
    assert.equal(effStitch.rate, 156);

    // 3. Create Cutter (range 1-100), Stitcher, Packer
    const cutW = await api('/workers', {
      token: 'token_a',
      companyId: companyAId,
      method: 'POST',
      body: { code: 'C01', name: 'Cutter 1', primary_category: 'CUTTER', eligible_stages: ['CUTTING'], cutter_lot_range_start: 1, cutter_lot_range_end: 100 },
    });
    const stcW = await api('/workers', {
      token: 'token_a',
      companyId: companyAId,
      method: 'POST',
      body: { code: 'S01', name: 'Stitcher 1', primary_category: 'STITCHER', eligible_stages: ['STITCHING'] },
    });
    const pckW = await api('/workers', {
      token: 'token_a',
      companyId: companyAId,
      method: 'POST',
      body: { code: 'P01', name: 'Packer 1', primary_category: 'PACKER', eligible_stages: ['PACKING'] },
    });
    const cutId = String(cutW.json.worker_id);
    const stcId = String(stcW.json.worker_id);
    const pckId = String(pckW.json.worker_id);

    // Reject Lot outside strict cutter range
    const badRange = await api('/lots', {
      token: 'token_a',
      companyId: companyAId,
      method: 'POST',
      body: { product_id: prodBId, cutter_id: cutId, lot_number: 'TTA-150', sizes: { '16': 120 } },
    });
    assert.equal(badRange.status, 422);
    assert.equal(badRange.json.code, 'CUTTER_RANGE_VIOLATION');

    // Create valid Lot TTA-010 (120 pcs = 10 doz)
    const lotRes = await api('/lots', {
      token: 'token_a',
      companyId: companyAId,
      method: 'POST',
      body: { product_id: prodBId, cutter_id: cutId, lot_number: 'TTA-010', sizes: { '16': 60, '18': 60 } },
    });
    assert.equal(lotRes.status, 201);
    const lotId = String(lotRes.json.lot_id);

    // 4. Update Group STITCHING baseline AFTER lot creation -> existing Lot MUST stay frozen at ₹156/doz!
    const updGrp = await api(`/product-groups/${pgId}/rates`, {
      token: 'token_a',
      companyId: companyAId,
      method: 'POST',
      body: { rates: [{ stage: 'STITCHING', rate_basis: 'PER_DOZEN', rate: 180, alteration_rate: 36 }] },
    });
    assert.equal(updGrp.status, 200);

    // Soft stage-order guard returns 409 when logging STITCHING before CUTTING/PRINTING
    const stcWarn = await api(`/lots/${lotId}/stage-work`, {
      token: 'token_a',
      companyId: companyAId,
      method: 'POST',
      body: { stage: 'STITCHING', worker_id: stcId, eligible_qty: 120 },
    });
    assert.equal(stcWarn.status, 409);
    assert.equal(stcWarn.json.code, 'WORKFLOW_WARNING_OVERRIDE_REQUIRED');

    // Supervisor override succeeds and freezes rate at ₹156/doz = ₹1560 (NOT ₹1920!)
    const stcEntry = await api(`/lots/${lotId}/stage-work`, {
      token: 'token_a',
      companyId: companyAId,
      method: 'POST',
      body: {
        stage: 'STITCHING',
        worker_id: stcId,
        eligible_qty: 120,
        allow_warning_override: true,
        override_reason: 'Rush order stitched from pre-cut stock',
      },
    });
    assert.equal(stcEntry.status, 201);
    assert.equal(stcEntry.json.gross_amount, 1560); // NOT 1920! Frozen snapshot worked!

    // Stage overrun rejected
    const overrun = await api(`/lots/${lotId}/stage-work`, {
      token: 'token_a',
      companyId: companyAId,
      method: 'POST',
      body: { stage: 'CUTTING', worker_id: cutId, eligible_qty: 121 },
    });
    assert.equal(overrun.status, 422);
    assert.equal(overrun.json.code, 'STAGE_QTY_EXCEEDED');

    await api(`/lots/${lotId}/stage-work`, {
      token: 'token_a',
      companyId: companyAId,
      method: 'POST',
      body: { stage: 'CUTTING', worker_id: cutId, eligible_qty: 120 },
    });

    // Reject non-PACKER holding packer balance
    const nonPackerBal = await api('/packer-balances', {
      token: 'token_a',
      companyId: companyAId,
      method: 'POST',
      body: { packer_id: stcId, lot_id: lotId, product_id: prodBId, qty: 5 },
    });
    assert.equal(nonPackerBal.status, 422);
    assert.equal(nonPackerBal.json.code, 'PACKER_ONLY');

    // Reject invalid 3-way packing split (90 + 12 + 5 != 100)
    const badPack = await api(`/lots/${lotId}/packing-inspection`, {
      token: 'token_a',
      companyId: companyAId,
      method: 'POST',
      body: { worker_id: pckId, assigned_qty: 100, accepted_qty: 90, alteration_qty: 12, defective_qty: 5 },
    });
    assert.equal(badPack.status, 422);
    assert.equal(badPack.json.code, 'INVALID_PACKING_SPLIT');

    // Valid 3-way packing split: 100 input = 80 accepted + 12 alteration + 8 defective
    const goodPack = await api(`/lots/${lotId}/packing-inspection`, {
      token: 'token_a',
      companyId: companyAId,
      method: 'POST',
      body: {
        worker_id: pckId,
        original_stitcher_id: stcId,
        assigned_qty: 100,
        accepted_qty: 80,
        alteration_qty: 12,
        defective_qty: 8,
        alteration_reason: 'Collar uneven',
        defect_reason: 'Cut damage',
      },
    });
    assert.equal(goodPack.status, 201);

    // Check Stitcher hold: perPiece = 12 * 156/12 = ₹156, perLot = ₹1560 => MAX(156, 1560) = ₹1560 (NEVER 1716)
    const stcLedger1 = await api(`/workers/${stcId}/ledger`, { token: 'token_a', companyId: companyAId });
    assert.equal((stcLedger1.json.worker as { total_held: number }).total_held, 1560);

    // Reject non-STITCHING worker on Alteration assign
    const altsRes = await api('/alterations', { token: 'token_a', companyId: companyAId });
    const altId = String((altsRes.json.alterations as Array<{ alteration_id: string }>)[0].alteration_id);
    const badAltAssign = await api(`/alterations/${altId}/assign`, {
      token: 'token_a',
      companyId: companyAId,
      method: 'POST',
      body: { alteration_worker_id: pckId },
    });
    assert.equal(badAltAssign.status, 422);
    assert.equal(badAltAssign.json.code, 'STITCHING_WORKER_REQUIRED');

    // Assign stitcher and partial return (7 then 5)
    await api(`/alterations/${altId}/assign`, {
      token: 'token_a',
      companyId: companyAId,
      method: 'POST',
      body: { alteration_worker_id: stcId },
    });
    const ret1 = await api(`/alterations/${altId}/return`, {
      token: 'token_a',
      companyId: companyAId,
      method: 'POST',
      body: { return_qty: 7 },
    });
    assert.equal(ret1.status, 200);
    assert.equal(ret1.json.status, 'PARTIALLY_RETURNED');
    await api(`/alterations/${altId}/return`, {
      token: 'token_a',
      companyId: companyAId,
      method: 'POST',
      body: { return_qty: 5 },
    });

    // Record remaining PRINTING stage & Lot completion blocked until FIFO reconciliation completes
    const blockedComplete = await api(`/lots/${lotId}/complete`, { token: 'token_a', companyId: companyAId, method: 'POST' });
    assert.equal(blockedComplete.status, 422);

    // Reconcile packer FIFO 12 pcs
    const fifo = await api('/packer-balances/reconcile-fifo', {
      token: 'token_a',
      companyId: companyAId,
      method: 'POST',
      body: { packer_id: pckId, qty: 12 },
    });
    assert.equal(fifo.status, 200);
    assert.equal(fifo.json.reconciled, 12);

    // Now lot can complete once PRINTING stage exists -> assign PRINTING on a PRINTING-eligible worker
    const prtW = await api('/workers', {
      token: 'token_a',
      companyId: companyAId,
      method: 'POST',
      body: { code: 'PR01', name: 'Printer 1', primary_category: 'PRINTING_WORKER', eligible_stages: ['PRINTING'] },
    });
    await api(`/lots/${lotId}/stage-work`, {
      token: 'token_a',
      companyId: companyAId,
      method: 'POST',
      body: { stage: 'PRINTING', worker_id: prtW.json.worker_id, eligible_qty: 120 },
    });

    const completeOk = await api(`/lots/${lotId}/complete`, { token: 'token_a', companyId: companyAId, method: 'POST' });
    assert.equal(completeOk.status, 200);

    // After FIFO reconciled AND Lot completed, Stitcher hold must drop to 0 and payable > 0!
    const stcLedger2 = await api(`/workers/${stcId}/ledger`, { token: 'token_a', companyId: companyAId });
    const stcWorkerSummary = stcLedger2.json.worker as { total_held: number; total_payable: number };
    assert.equal(stcWorkerSummary.total_held, 0);
    assert.ok(stcWorkerSummary.total_payable > 1500);

    // Advance & Recovery Cap test
    await api('/advances', {
      token: 'token_a',
      companyId: companyAId,
      method: 'POST',
      body: { worker_id: stcId, amount: 1000, payment_mode: 'Cash' },
    });
    const capBlocked = await api('/payments', {
      token: 'token_a',
      companyId: companyAId,
      method: 'POST',
      body: { worker_id: stcId, amount: 200, advance_recovery: 800, payment_mode: 'Cash' },
    });
    assert.equal(capBlocked.status, 422);
    assert.equal(capBlocked.json.code, 'ADVANCE_RECOVERY_CAP_EXCEEDED');

    const payOk = await api('/payments', {
      token: 'token_a',
      companyId: companyAId,
      method: 'POST',
      body: { worker_id: stcId, amount: 200, advance_recovery: 800, allow_recovery_override: true, payment_mode: 'Cash' },
    });
    assert.equal(payOk.status, 201);
    assert.equal(payOk.json.settled, 1000);

    // Verify all 6 Reports + Summary + CSV UTF-8 BOM + Backup Export/Restore
    const summary = await api('/reports/summary', { token: 'token_a', companyId: companyAId });
    assert.equal(summary.status, 200);
    assert.equal((summary.json.reconciliation as { ledger_equation_balanced: boolean }).ledger_equation_balanced, true);

    for (const rType of ['lot-wip', 'packing-quality', 'worker-statement', 'labour-variance', 'holds', 'advances']) {
      const rJson = await api(`/reports/${rType}`, { token: 'token_a', companyId: companyAId });
      assert.equal(rJson.status, 200, `Report ${rType} failed`);
      const rCsv = await api(`/reports/${rType}?format=csv`, { token: 'token_a', companyId: companyAId });
      assert.equal(rCsv.status, 200, `CSV ${rType} failed`);
      assert.ok(
        rCsv.bytes[0] === 0xef && rCsv.bytes[1] === 0xbb && rCsv.bytes[2] === 0xbf,
        `CSV ${rType} missing raw UTF-8 BOM bytes`
      );
    }

    const bakExport = await api('/backup/export', { token: 'token_a', companyId: companyAId });
    assert.equal(bakExport.status, 200);
    assert.equal(bakExport.json.schema_version, 'nexus_wlo_pg_v2');
    const bakRestore = await api('/backup/restore', {
      token: 'token_a',
      companyId: companyAId,
      method: 'POST',
      body: bakExport.json,
    });
    assert.equal(bakRestore.status, 200);
    assert.equal(bakRestore.json.restored, true);

    // FIX 1: Non-supervisor STAFF gets 403 RECOVERY_OVERRIDE_FORBIDDEN; Owner override logs audit entry
    const meStaff = await api('/session', { token: 'token_staff' });
    assert.equal(meStaff.status, 200);
    const [staffDbUser] = await db.select().from(users).where(eq(users.uid, uidStaff));
    assert.ok(staffDbUser);
    await db.insert(companyMemberships).values({
      id: `mem_staff_${Date.now()}`,
      userId: staffDbUser.id,
      companyId: companyAId,
      role: 'STAFF',
      status: 'ACTIVE',
      permissions: {
        managePayments: true,
        manualReleaseHolds: false,
        overrideAdvanceRecoveryCap: false,
      },
    });
    const staffDenied = await api('/payments/settle', {
      token: 'token_staff',
      companyId: companyAId,
      method: 'POST',
      body: { worker_id: stcId, amount: 50, advance_recovery: 50, allow_recovery_override: true, payment_mode: 'Cash' },
    });
    assert.equal(staffDenied.status, 403);
    assert.equal(staffDenied.json.code, 'RECOVERY_OVERRIDE_FORBIDDEN');

    const [ownerDbUser] = await db.select().from(users).where(eq(users.uid, uidA));
    const overrideLogs = await db
      .select()
      .from(companyAuditLogs)
      .where(and(eq(companyAuditLogs.companyId, companyAId), eq(companyAuditLogs.action, 'PAYMENT_RECOVERY_OVERRIDE')));
    assert.ok(overrideLogs.length >= 1, 'Expected PAYMENT_RECOVERY_OVERRIDE audit log entry');
    assert.equal(overrideLogs[0].details.override_used, true);
    assert.equal(overrideLogs[0].details.override_by_user_id, ownerDbUser.id);

    // FIX 4: Multi-entry hold reconciliation tie-out on live DB
    const holdLotRes = await api('/lots', {
      token: 'token_a',
      companyId: companyAId,
      method: 'POST',
      body: { product_id: prodBId, cutter_id: cutId, lot_number: 'TTA-020', sizes: { '16': 120 } },
    });
    assert.equal(holdLotRes.status, 201);
    const holdLotId = String(holdLotRes.json.lot_id);

    // Two stitching ledger entries on the same lot & worker (using supervisor override for test setup)
    const sw1 = await api(`/lots/${holdLotId}/stage-work`, {
      token: 'token_a',
      companyId: companyAId,
      method: 'POST',
      body: {
        stage: 'STITCHING',
        worker_id: stcId,
        eligible_qty: 60,
        allow_warning_override: true,
        override_reason: 'Hold reconciliation test entry 1',
      },
    });
    assert.equal(sw1.status, 201);
    const sw2 = await api(`/lots/${holdLotId}/stage-work`, {
      token: 'token_a',
      companyId: companyAId,
      method: 'POST',
      body: {
        stage: 'STITCHING',
        worker_id: stcId,
        eligible_qty: 60,
        allow_warning_override: true,
        override_reason: 'Hold reconciliation test entry 2',
      },
    });
    assert.equal(sw2.status, 201);
    await api(`/lots/${holdLotId}/packing-inspection`, {
      token: 'token_a',
      companyId: companyAId,
      method: 'POST',
      body: {
        worker_id: pckId,
        original_stitcher_id: stcId,
        assigned_qty: 60,
        accepted_qty: 40,
        alteration_qty: 20,
        defective_qty: 0,
      },
    });
    await db.transaction(async (tx) => {
      await recalculateWorkerHolds(tx, companyAId, holdLotId);
    });
    const [lotHoldRow] = await db
      .select()
      .from(workerLotHolds)
      .where(and(eq(workerLotHolds.companyId, companyAId), eq(workerLotHolds.lotId, holdLotId), eq(workerLotHolds.workerId, stcId)));
    const holdLedgerRows = await db
      .select()
      .from(workerEarningsLedger)
      .where(
        and(
          eq(workerEarningsLedger.companyId, companyAId),
          eq(workerEarningsLedger.lotId, holdLotId),
          eq(workerEarningsLedger.workerId, stcId)
        )
      );
    assert.ok(lotHoldRow);
    assert.equal(holdLedgerRows.length, 2);
    const ledgerHeldSum = holdLedgerRows.reduce((acc, r) => acc.plus(r.heldAmount), new Decimal(0));
    const expectedCap = Decimal.min(
      holdLedgerRows.reduce((acc, r) => acc.plus(new Decimal(r.netAmount).minus(r.paidAmount)), new Decimal(0)),
      Decimal.max(lotHoldRow.perPieceHoldAmount, lotHoldRow.perLotHoldAmount)
    );
    assert.equal(new Decimal(lotHoldRow.heldAmount).toFixed(2), expectedCap.toFixed(2));
    assert.equal(ledgerHeldSum.toFixed(2), new Decimal(lotHoldRow.heldAmount).toFixed(2));

    // FIX 5: Malformed backup JSON returns 422 without wiping Company A; cross-company restore remaps cleanly
    const badBackup = await api('/backup/restore', {
      token: 'token_a',
      companyId: companyAId,
      method: 'POST',
      body: { schema_version: 'wrong', tables: { products: 'not-an-array' } },
    });
    assert.equal(badBackup.status, 422);
    assert.equal(badBackup.json.code, 'INVALID_BACKUP_SCHEMA');
    const lotsAfterBad = await db.select().from(lots).where(eq(lots.companyId, companyAId));
    assert.ok(lotsAfterBad.length >= 2, 'Malformed restore must not wipe Company A lots');

    const crossExport = await api('/backup/export', { token: 'token_a', companyId: companyAId });
    assert.equal(crossExport.status, 200);
    const crossRestore = await api('/backup/restore', {
      token: 'token_b',
      companyId: companyBId,
      method: 'POST',
      body: crossExport.json,
    });
    assert.equal(crossRestore.status, 200);
    assert.equal(crossRestore.json.restored, true);
    assert.equal(crossRestore.json.remapped, true);
    assert.ok(Number(crossRestore.json.remapped_count) > 0);

    const lotsA = await db.select().from(lots).where(eq(lots.companyId, companyAId));
    const lotsB = await db.select().from(lots).where(eq(lots.companyId, companyBId));
    const workersB = await db.select().from(workers).where(eq(workers.companyId, companyBId));
    const productsB = await db.select().from(products).where(eq(products.companyId, companyBId));
    assert.equal(lotsA.length, lotsAfterBad.length, 'Company A lots must remain untouched');
    assert.equal(lotsB.length, lotsA.length, 'Company B should receive all restored lots');
    assert.ok(workersB.length > 0 && productsB.length > 0);
    const lotAIds = new Set(lotsA.map((l) => l.id));
    for (const lb of lotsB) {
      assert.ok(!lotAIds.has(lb.id), `Restored lot ID ${lb.id} must be remapped away from Company A`);
    }

    // Verify Summary aggregation uses real held/payable/paid totals on by_lot & by_product
    const repSum = await api('/reports/summary', { token: 'token_a', companyId: companyAId });
    assert.equal(repSum.status, 200);
    const byLot = repSum.json.by_lot as Array<{ lot_id: string; held_amount: number; payable_amount: number; paid_amount: number }>;
    const byProduct = repSum.json.by_product as Array<{ held_amount: number; payable_amount: number; paid_amount: number }>;
    assert.ok(byLot.some((l) => l.held_amount > 0 || l.payable_amount > 0 || l.paid_amount > 0), 'by_lot must expose real totals');
    assert.ok(byProduct.some((p) => p.held_amount > 0 || p.payable_amount > 0 || p.paid_amount > 0), 'by_product must expose real totals');

    // Filtered variance report keeps tie_out_balanced accurate
    const varFiltered = await api(`/reports/labour-variance?productGroupId=${pgId}`, {
      token: 'token_a',
      companyId: companyAId,
    });
    assert.equal(varFiltered.status, 200);
    assert.equal((varFiltered.json.summary as { tie_out_balanced: boolean }).tie_out_balanced, true);

    // Cross-company POST /packer-balances rejected
    const crossLotB = lotsB[0];
    const crossBal = await api('/packer-balances', {
      token: 'token_a',
      companyId: companyAId,
      method: 'POST',
      body: { packer_id: pckId, lot_id: crossLotB.id, product_id: crossLotB.productId, qty: 2 },
    });
    assert.equal(crossBal.status, 404);

    // Alteration over-flagging rejected with 422 ALTERATION_QTY_EXCEEDED
    const balList = await api('/packer-balances', { token: 'token_a', companyId: companyAId });
    const openBal = (balList.json.balances as Array<{ balance_id: string; outstanding_qty: number }>).find(
      (b) => b.outstanding_qty > 0
    );
    assert.ok(openBal);
    const overAlt = await api('/alterations', {
      token: 'token_a',
      companyId: companyAId,
      method: 'POST',
      body: { source_balance_id: openBal.balance_id, qty: openBal.outstanding_qty + 5, reason: 'Too many pcs' },
    });
    assert.equal(overAlt.status, 422);
    assert.equal(overAlt.json.code, 'ALTERATION_QTY_EXCEEDED');

    // Idempotency key replay on /payments/settle does not double-debit
    const idempAdv = await api('/advances', {
      token: 'token_a',
      companyId: companyAId,
      method: 'POST',
      body: { worker_id: stcId, amount: 250, payment_mode: 'Cash', reference: 'ADV-REV-1' },
      headers: { 'Idempotency-Key': 'test-adv-key-1' },
    });
    assert.equal(idempAdv.status, 201);
    const advId = String(idempAdv.json.advance_id);
    const idempAdvReplay = await api('/advances', {
      token: 'token_a',
      companyId: companyAId,
      method: 'POST',
      body: { worker_id: stcId, amount: 250, payment_mode: 'Cash', reference: 'ADV-REV-1' },
      headers: { 'Idempotency-Key': 'test-adv-key-1' },
    });
    assert.equal(idempAdvReplay.status, 201);
    assert.equal(idempAdvReplay.json.advance_id, advId);

    // Advance reversal decrements worker advanceBalance and blocks double-reversal
    const [wBeforeRev] = await db.select().from(workers).where(eq(workers.id, stcId));
    const revAdv = await api(`/advances/${advId}/reverse`, {
      token: 'token_a',
      companyId: companyAId,
      method: 'POST',
      body: { reason: 'Entered twice by mistake' },
    });
    assert.equal(revAdv.status, 200);
    const [wAfterRev] = await db.select().from(workers).where(eq(workers.id, stcId));
    assert.equal(
      new Decimal(wBeforeRev.advanceBalance).minus(wAfterRev.advanceBalance).toFixed(2),
      '250.00'
    );
    const revAdvAgain = await api(`/advances/${advId}/reverse`, {
      token: 'token_a',
      companyId: companyAId,
      method: 'POST',
      body: { reason: 'Second attempt' },
    });
    assert.equal(revAdvAgain.status, 422);

    // Production entry reversal marks entry REVERSED and manual-release does NOT resurrect it
    const revEntry = await api(`/production-entries/${String(sw2.json.assignment_id)}/reverse`, {
      token: 'token_a',
      companyId: companyAId,
      method: 'POST',
      body: { reason: 'Duplicate stitching entry' },
    });
    assert.equal(revEntry.status, 200);
    const manRel = await api(`/holds/${lotHoldRow.id}/manual-release`, {
      token: 'token_a',
      companyId: companyAId,
      method: 'POST',
      body: { reason: 'Release remaining unpaid hold after reversal' },
    });
    assert.equal(manRel.status, 200);
    const holdRowsAfterRel = await db
      .select()
      .from(workerEarningsLedger)
      .where(and(eq(workerEarningsLedger.companyId, companyAId), eq(workerEarningsLedger.lotId, holdLotId)));
    const reversedRow = holdRowsAfterRel.find((r) => r.assignmentId === String(sw2.json.assignment_id));
    assert.ok(reversedRow);
    assert.equal(reversedRow.status, 'REVERSED', 'Manual release must never resurrect REVERSED ledger rows');

    // Non-supervisor STAFF gets 403 when trying to override workflow warnings
    const staffWorkflowDenied = await api(`/lots/${holdLotId}/stage-work`, {
      token: 'token_staff',
      companyId: companyAId,
      method: 'POST',
      body: {
        stage: 'STITCHING',
        worker_id: stcId,
        eligible_qty: 10,
        allow_warning_override: true,
        override_reason: 'Unauthorized bypass',
      },
    });
    assert.ok(
      staffWorkflowDenied.status === 403,
      `Expected 403 for non-supervisor workflow override, got ${staffWorkflowDenied.status}`
    );
  });
});
