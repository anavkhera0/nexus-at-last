import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type http from 'node:http';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { inArray } from 'drizzle-orm';
import { createNexusApp } from './index.ts';
import { db, pool } from '../src/db/index.ts';
import { companies, users } from '../src/db/schema.ts';

describe('Lot Operations End-to-End & Guards Suite', () => {
  let server: http.Server;
  let baseUrl = '';
  const uidAdmin = `lotops_admin_${Date.now()}`;
  let companyId = '';

  async function api(
    path: string,
    opts: { method?: string; body?: unknown; headers?: Record<string, string> } = {}
  ) {
    const headers: Record<string, string> = {
      Authorization: 'Bearer token_lotops',
      ...(companyId ? { 'x-company-id': companyId } : {}),
      ...(opts.headers || {}),
    };
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${baseUrl}/api/v1${path}`, {
      method: opts.method || 'GET',
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      json = { raw: text };
    }
    return { status: res.status, json, text };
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
        if (token === 'token_lotops') return makeToken(uidAdmin, 'LotOps Admin');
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
      if (companyId) {
        await db.delete(companies).where(inArray(companies.id, [companyId]));
      }
      await db.delete(users).where(inArray(users.uid, [uidAdmin]));
    } finally {
      server.close();
      await pool.end();
    }
  });

  it('verifies lot CRUD guards, multi-stitcher aggregation, allocations, idempotency, alterations, FIFO, completion, and post-completion locks', async () => {
    // 1. Setup company
    const comp = await api('/companies', {
      method: 'POST',
      body: {
        display_name: 'LotOps Garments',
        short_code: 'LOPS',
        lot_prefix: 'LOPS',
        cutter_range_mode: 'STRICT',
        per_piece_hold_enabled: true,
        per_lot_hold_enabled: true,
      },
    });
    assert.equal(comp.status, 201);
    companyId = String(comp.json.company_id);

    // 2. Setup product WITH complete rates and product MISSING a rate
    const goodProd = await api('/products', {
      method: 'POST',
      body: {
        sku: 'LOPS-TEE',
        name: 'LotOps Cotton Tee',
        size_mode: 'CUSTOM',
        custom_sizes: ['M', 'L'],
        printing_applicable: false,
        rates: [
          { stage: 'CUTTING', pricing_mode: 'PRODUCT_OVERRIDE', rate_basis: 'PER_DOZEN', rate: 60 },
          { stage: 'STITCHING', pricing_mode: 'PRODUCT_OVERRIDE', rate_basis: 'PER_DOZEN', rate: 120, alteration_rate: 24 },
          { stage: 'PACKING', pricing_mode: 'PRODUCT_OVERRIDE', rate_basis: 'PER_DOZEN', rate: 36 },
        ],
      },
    });
    assert.equal(goodProd.status, 201);
    const productId = String(goodProd.json.product_id);

    const incompleteProd = await api('/products', {
      method: 'POST',
      body: {
        sku: 'LOPS-INC',
        name: 'Incomplete Rate Product',
        size_mode: 'CUSTOM',
        custom_sizes: ['M'],
        printing_applicable: false,
        rates: [
          { stage: 'CUTTING', pricing_mode: 'PRODUCT_OVERRIDE', rate_basis: 'PER_DOZEN', rate: 60 },
        ],
      },
    });
    assert.equal(incompleteProd.status, 201);
    const incompleteProductId = String(incompleteProd.json.product_id);

    // 3. Setup Cutter, 2 Stitchers, Active Packer, Inactive Packer, Inactive Stitcher
    const cutter = await api('/workers', {
      method: 'POST',
      body: {
        code: 'CUT-1',
        name: 'Cutter One',
        primary_category: 'CUTTER',
        eligible_stages: ['CUTTING'],
        lot_range_start: 1,
        lot_range_end: 100,
      },
    });
    assert.equal(cutter.status, 201);
    const cutterId = String(cutter.json.worker_id);

    const cutter2 = await api('/workers', {
      method: 'POST',
      body: {
        code: 'CUT-2',
        name: 'Cutter Two',
        primary_category: 'CUTTER',
        eligible_stages: ['CUTTING'],
        lot_range_start: 101,
        lot_range_end: 200,
      },
    });
    assert.equal(cutter2.status, 201);
    const cutter2Id = String(cutter2.json.worker_id);

    const s1 = await api('/workers', {
      method: 'POST',
      body: { code: 'ST-1', name: 'Stitcher Alpha', primary_category: 'STITCHER', eligible_stages: ['STITCHING'] },
    });
    const s2 = await api('/workers', {
      method: 'POST',
      body: { code: 'ST-2', name: 'Stitcher Beta', primary_category: 'STITCHER', eligible_stages: ['STITCHING'] },
    });
    const sInactive = await api('/workers', {
      method: 'POST',
      body: { code: 'ST-OFF', name: 'Stitcher Inactive', primary_category: 'STITCHER', eligible_stages: ['STITCHING'] },
    });
    const pActive = await api('/workers', {
      method: 'POST',
      body: { code: 'PK-1', name: 'Packer Active', primary_category: 'PACKER', eligible_stages: ['PACKING'] },
    });
    const pInactive = await api('/workers', {
      method: 'POST',
      body: { code: 'PK-OFF', name: 'Packer Inactive', primary_category: 'PACKER', eligible_stages: ['PACKING'] },
    });
    assert.equal(s1.status, 201);
    assert.equal(s2.status, 201);
    assert.equal(sInactive.status, 201);
    assert.equal(pActive.status, 201);
    assert.equal(pInactive.status, 201);

    const s1Id = String(s1.json.worker_id);
    const s2Id = String(s2.json.worker_id);
    const sInactiveId = String(sInactive.json.worker_id);
    const pActiveId = String(pActive.json.worker_id);
    const pInactiveId = String(pInactive.json.worker_id);

    const offS = await api(`/workers/${sInactiveId}/toggle-active`, { method: 'POST' });
    const offP = await api(`/workers/${pInactiveId}/toggle-active`, { method: 'POST' });
    assert.equal(offS.status, 200);
    assert.equal(offS.json.active, 0);
    assert.equal(offP.status, 200);
    assert.equal(offP.json.active, 0);

    // 4. Reject creating lot with incomplete rates
    const badLot = await api('/lots', {
      method: 'POST',
      body: {
        lot_number: '10',
        product_id: incompleteProductId,
        cutter_id: cutterId,
        sizes: { M: 24 },
      },
    });
    assert.equal(badLot.status, 422);

    // 5. Create empty lot, test duplicate lot number 409, PATCH sizes, DELETE empty lot
    const tempLot = await api('/lots', {
      method: 'POST',
      body: {
        lot_number: 'LOPS-10',
        product_id: productId,
        cutter_id: cutterId,
        sizes: { M: 20, L: 20 },
      },
    });
    assert.equal(tempLot.status, 201);
    const tempLotId = String(tempLot.json.lot_id);

    const dupLot = await api('/lots', {
      method: 'POST',
      body: {
        lot_number: 'LOPS-10',
        product_id: productId,
        cutter_id: cutterId,
        sizes: { M: 10 },
      },
    });
    assert.equal(dupLot.status, 409);

    const patchEmpty = await api(`/lots/${tempLotId}`, {
      method: 'PATCH',
      body: { sizes: { M: 30, L: 18 }, notes: 'Updated empty lot' },
    });
    assert.equal(patchEmpty.status, 200);
    assert.equal(patchEmpty.json.updated, true);
    const afterPatchLots = await api('/lots');
    const updatedTemp = (afterPatchLots.json.lots as Array<{ lot_id: string; total_pieces: number }>).find(
      (l) => l.lot_id === tempLotId
    );
    assert.equal(updatedTemp?.total_pieces, 48);

    const delEmpty = await api(`/lots/${tempLotId}`, { method: 'DELETE' });
    assert.equal(delEmpty.status, 200);

    // 6. Create main working lot (60 pcs: M=36, L=24)
    const mainLot = await api('/lots', {
      method: 'POST',
      body: {
        lot_number: 'LOPS-12',
        product_id: productId,
        cutter_id: cutterId,
        sizes: { M: 36, L: 24 },
      },
    });
    assert.equal(mainLot.status, 201);
    const lotId = String(mainLot.json.lot_id);

    // 7. Record Cutting (60 pcs)
    const cutRes = await api(`/lots/${lotId}/stage-work`, {
      method: 'POST',
      body: { stage: 'CUTTING', worker_id: cutterId, size_code: 'ALL', eligible_qty: 60 },
    });
    assert.equal(cutRes.status, 201);
    const cutEntryId = String(cutRes.json.assignment_id);

    // Cannot PATCH sizes or DELETE after entries exist
    const patchInUse = await api(`/lots/${lotId}`, { method: 'PATCH', body: { sizes: { M: 10, L: 10 } } });
    assert.equal(patchInUse.status, 422);
    assert.equal(patchInUse.json.code, 'LOT_IN_USE');

    const delInUse = await api(`/lots/${lotId}`, { method: 'DELETE' });
    assert.equal(delInUse.status, 422);
    assert.equal(delInUse.json.code, 'LOT_IN_USE');

    // 8. Record MULTIPLE stitching entries for s1 (20 + 15 = 35) and s2 (25)
    const st1a = await api(`/lots/${lotId}/stage-work`, {
      method: 'POST',
      body: { stage: 'STITCHING', worker_id: s1Id, size_code: 'M', eligible_qty: 20 },
    });
    const st1b = await api(`/lots/${lotId}/stage-work`, {
      method: 'POST',
      body: { stage: 'STITCHING', worker_id: s1Id, size_code: 'M', eligible_qty: 15 },
    });
    const st2a = await api(`/lots/${lotId}/stage-work`, {
      method: 'POST',
      body: { stage: 'STITCHING', worker_id: s2Id, size_code: 'L', eligible_qty: 24 },
    });
    assert.equal(st1a.status, 201);
    assert.equal(st1b.status, 201);
    assert.equal(st2a.status, 201);

    // Verify GET /lots/:lotId/stitchers AGGREGATES s1 to 35 and sorts desc
    const stList = await api(`/lots/${lotId}/stitchers`);
    assert.equal(stList.status, 200);
    const rows = stList.json.stitchers as Array<{ worker_id: string; qty: number }>;
    assert.equal(rows.length, 2);
    assert.equal(rows[0].worker_id, s1Id);
    assert.equal(rows[0].qty, 35);
    assert.equal(rows[1].worker_id, s2Id);
    assert.equal(rows[1].qty, 24);

    // 9. Inactive packer rejected on packing-inspection and packer-balances
    const badPackerInsp = await api(`/lots/${lotId}/packing-inspection`, {
      method: 'POST',
      body: {
        worker_id: pInactiveId,
        size_code: 'M',
        assigned_qty: 10,
        accepted_qty: 10,
        alteration_qty: 0,
        defective_qty: 0,
      },
    });
    assert.equal(badPackerInsp.status, 422);
    assert.equal(badPackerInsp.json.code, 'PACKER_INACTIVE');

    const badPackerBal = await api('/packer-balances', {
      method: 'POST',
      body: {
        packer_id: pInactiveId,
        lot_id: lotId,
        product_id: productId,
        original_stitcher_id: s1Id,
        size_code: 'M',
        qty: 5,
      },
    });
    assert.equal(badPackerBal.status, 422);
    assert.equal(badPackerBal.json.code, 'PACKER_INACTIVE');

    // 10. Unbalanced stitcher_allocations rejected (sum 3 != alteration_qty 4)
    const badAlloc = await api(`/lots/${lotId}/packing-inspection`, {
      method: 'POST',
      body: {
        worker_id: pActiveId,
        size_code: 'M',
        assigned_qty: 30,
        accepted_qty: 24,
        alteration_qty: 4,
        defective_qty: 2,
        stitcher_allocations: [
          { stitcher_id: s1Id, qty: 2 },
          { stitcher_id: s2Id, qty: 1 },
        ],
      },
    });
    assert.equal(badAlloc.status, 422);
    assert.equal(badAlloc.json.code, 'INVALID_STITCHER_ALLOCATIONS');

    // 11. Valid multi-stitcher packing inspection (M: 30 assigned = 24 accepted + 4 alt + 2 defective)
    const okPack = await api(`/lots/${lotId}/packing-inspection`, {
      method: 'POST',
      body: {
        worker_id: pActiveId,
        size_code: 'M',
        assigned_qty: 30,
        accepted_qty: 24,
        alteration_qty: 4,
        defective_qty: 2,
        alteration_reason: 'Open seam',
        defect_reason: 'Oil stain',
        stitcher_allocations: [
          { stitcher_id: s1Id, qty: 3 },
          { stitcher_id: s2Id, qty: 1 },
        ],
      },
    });
    assert.equal(okPack.status, 201);

    // 12. Valid defect-only multi-stitcher allocation (L: 24 assigned = 22 accepted + 0 alt + 2 defective)
    const okDefectOnly = await api(`/lots/${lotId}/packing-inspection`, {
      method: 'POST',
      body: {
        worker_id: pActiveId,
        size_code: 'L',
        assigned_qty: 24,
        accepted_qty: 22,
        alteration_qty: 0,
        defective_qty: 2,
        defect_reason: 'Fabric tear',
        stitcher_allocations: [
          { stitcher_id: s1Id, qty: 1 },
          { stitcher_id: s2Id, qty: 1 },
        ],
      },
    });
    assert.equal(okDefectOnly.status, 201);

    // 13. Manual packer balance idempotency replay
    const ppbKey = `ppb-idem-${Date.now()}`;
    const ppbBody = {
      packer_id: pActiveId,
      lot_id: lotId,
      product_id: productId,
      original_stitcher_id: s1Id,
      size_code: 'M',
      qty: 2,
    };
    const ppb1 = await api('/packer-balances', { method: 'POST', headers: { 'Idempotency-Key': ppbKey }, body: ppbBody });
    const ppb2 = await api('/packer-balances', { method: 'POST', headers: { 'Idempotency-Key': ppbKey }, body: ppbBody });
    assert.equal(ppb1.status, 201);
    assert.equal(ppb2.status, 201);
    assert.equal(ppb1.json.balance_id, ppb2.json.balance_id);

    // 14. Alteration guards: 404 bogus assign, inactive worker assign, unassigned return rejected
    const bogusAssign = await api('/alterations/does-not-exist/assign', {
      method: 'POST',
      body: { alteration_worker_id: s1Id },
    });
    assert.equal(bogusAssign.status, 404);

    const altsRes = await api('/alterations');
    assert.equal(altsRes.status, 200);
    const alts = altsRes.json.alterations as Array<{ alteration_id: string; qty: number; source_balance_id: string }>;
    assert.ok(alts.length >= 2);
    const firstAlt = alts[0];

    const inactiveAssign = await api(`/alterations/${firstAlt.alteration_id}/assign`, {
      method: 'POST',
      body: { alteration_worker_id: sInactiveId },
    });
    assert.equal(inactiveAssign.status, 422);

    const unassignedReturn = await api(`/alterations/${firstAlt.alteration_id}/return`, {
      method: 'POST',
      body: { return_qty: 1, reconcile_packer_balance: false },
    });
    assert.equal(unassignedReturn.status, 422);
    assert.equal(unassignedReturn.json.code, 'ALTERATION_UNASSIGNED');

    // Assign and return all alterations with idempotency check
    for (const a of alts) {
      const asRes = await api(`/alterations/${a.alteration_id}/assign`, {
        method: 'POST',
        body: { alteration_worker_id: s1Id },
      });
      assert.equal(asRes.status, 200);
      const retKey = `altret-${a.alteration_id}`;
      const r1 = await api(`/alterations/${a.alteration_id}/return`, {
        method: 'POST',
        headers: { 'Idempotency-Key': retKey },
        body: { return_qty: a.qty, reconcile_packer_balance: true },
      });
      const r2 = await api(`/alterations/${a.alteration_id}/return`, {
        method: 'POST',
        headers: { 'Idempotency-Key': retKey },
        body: { return_qty: a.qty, reconcile_packer_balance: true },
      });
      assert.equal(r1.status, 200);
      assert.equal(r2.status, 200);
      assert.equal(r1.json.returned_qty, r2.json.returned_qty);
    }

    // 15. Reconcile remaining packer balance (the manual 2 pcs) with FIFO idempotency replay
    const fifoKey = `fifo-idem-${Date.now()}`;
    const f1 = await api('/packer-balances/reconcile-fifo', {
      method: 'POST',
      headers: { 'Idempotency-Key': fifoKey },
      body: { packer_id: pActiveId, qty: 2, notes: 'Cleared final pieces' },
    });
    const f2 = await api('/packer-balances/reconcile-fifo', {
      method: 'POST',
      headers: { 'Idempotency-Key': fifoKey },
      body: { packer_id: pActiveId, qty: 2, notes: 'Cleared final pieces' },
    });
    assert.equal(f1.status, 200);
    assert.equal(f2.status, 200);
    assert.equal(f1.json.reconciled, 2);
    assert.equal(f2.json.reconciled, 2);

    // 16. Complete lot with idempotency replay
    const compKey = `complete-idem-${Date.now()}`;
    const c1 = await api(`/lots/${lotId}/complete`, { method: 'POST', headers: { 'Idempotency-Key': compKey } });
    const c2 = await api(`/lots/${lotId}/complete`, { method: 'POST', headers: { 'Idempotency-Key': compKey } });
    assert.equal(c1.status, 200);
    assert.equal(c2.status, 200);
    assert.equal(c1.json.completed, true);
    assert.equal(c2.json.completed, true);

    // 17. Post-completion LOT_LOCKED guards (all mutation routes must block, notes still allowed)
    const lockStage = await api(`/lots/${lotId}/stage-work`, {
      method: 'POST',
      body: { stage: 'CUTTING', worker_id: cutterId, size_code: 'ALL', eligible_qty: 1 },
    });
    assert.equal(lockStage.status, 422);
    assert.equal(lockStage.json.code, 'LOT_LOCKED');

    const lockPack = await api(`/lots/${lotId}/packing-inspection`, {
      method: 'POST',
      body: { worker_id: pActiveId, size_code: 'M', assigned_qty: 1, accepted_qty: 1, alteration_qty: 0, defective_qty: 0 },
    });
    assert.equal(lockPack.status, 422);
    assert.equal(lockPack.json.code, 'LOT_LOCKED');

    const lockPpb = await api('/packer-balances', {
      method: 'POST',
      body: { packer_id: pActiveId, lot_id: lotId, product_id: productId, size_code: 'M', qty: 1 },
    });
    assert.equal(lockPpb.status, 422);
    assert.equal(lockPpb.json.code, 'LOT_LOCKED');

    const lockPatchCutter = await api(`/lots/${lotId}`, { method: 'PATCH', body: { cutter_id: cutter2Id } });
    assert.equal(lockPatchCutter.status, 422);
    assert.equal(lockPatchCutter.json.code, 'LOT_LOCKED');

    const lockPatchSizes = await api(`/lots/${lotId}`, { method: 'PATCH', body: { sizes: { M: 10 } } });
    assert.equal(lockPatchSizes.status, 422);
    assert.equal(lockPatchSizes.json.code, 'LOT_LOCKED');

    const lockDelete = await api(`/lots/${lotId}`, { method: 'DELETE' });
    assert.equal(lockDelete.status, 422);
    assert.equal(lockDelete.json.code, 'LOT_LOCKED');

    const lockReverse = await api(`/production-entries/${cutEntryId}/reverse`, {
      method: 'POST',
      body: { reason: 'Trying to reverse after completion' },
    });
    assert.equal(lockReverse.status, 422);
    assert.equal(lockReverse.json.code, 'LOT_LOCKED');

    const allowNotes = await api(`/lots/${lotId}`, {
      method: 'PATCH',
      body: { notes: 'Post-completion archival note' },
    });
    assert.equal(allowNotes.status, 200);
  });
});
