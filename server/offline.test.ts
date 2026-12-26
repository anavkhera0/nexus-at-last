import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import type http from 'node:http';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-offline-test-'));
process.env.NEXUS_OFFLINE = '1';
process.env.NEXUS_DATA_DIR = tempDir;

describe('Offline PGlite + Local Operator Mode', () => {
  let server: http.Server;
  let baseUrl = '';
  let closeApp: (() => Promise<void>) | null = null;

  before(async () => {
    const { ensureOfflineSchema } = await import('../src/db/index.ts');
    const { createNexusApp } = await import('./index.ts');
    await ensureOfflineSchema();
    const ctx = createNexusApp();
    closeApp = ctx.close;
    await new Promise<void>((resolve) => {
      server = ctx.app.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr && typeof addr !== 'string') {
          baseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (closeApp) await closeApp();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('reports offline health, auto-connects local operator, seeds data, and rejects bad tokens', async () => {
    const healthRes = await fetch(`${baseUrl}/api/v1/health`);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as { ok: boolean; offline: boolean };
    assert.equal(health.ok, true);
    assert.equal(health.offline, true);

    const badRes = await fetch(`${baseUrl}/api/v1/session/connect`, {
      method: 'POST',
      headers: { Authorization: 'Bearer wrong-token', 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(badRes.status, 401);

    const connectRes = await fetch(`${baseUrl}/api/v1/session/connect`, {
      method: 'POST',
      headers: { Authorization: 'Bearer offline-local-token', 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(connectRes.status, 200);
    const connected = (await connectRes.json()) as {
      session: { active_company: { display_name: string } | null; authorized_companies: unknown[] };
    };
    assert.ok(connected.session.active_company);
    assert.equal(connected.session.authorized_companies.length, 2);

    const dashRes = await fetch(`${baseUrl}/api/v1/dashboard`, {
      headers: { Authorization: 'Bearer offline-local-token' },
    });
    assert.equal(dashRes.status, 200);
    const dash = (await dashRes.json()) as { metrics: { products_count: number; workers_count: number; total_lots: number } };
    assert.ok(dash.metrics.products_count > 0);
    assert.ok(dash.metrics.workers_count > 0);
    assert.ok(dash.metrics.total_lots > 0);

    for (const p of ['/lots', '/workers', '/reasons', '/defect-penalty-rules', '/earnings', '/holds']) {
      const r = await fetch(`${baseUrl}/api/v1${p}`, {
        headers: { Authorization: 'Bearer offline-local-token', 'X-Requested-With': 'nexus-wlo' },
      });
      assert.equal(r.status, 200, `Expected 200 for ${p}, got ${r.status}`);
    }

    const previewRes = await fetch(`${baseUrl}/api/v1/lots/lot_deva_067/stage-work/preview`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer offline-local-token',
        'X-Requested-With': 'nexus-wlo',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ stage: 'STITCHING', worker_id: 'wrk_deva_st1', size_code: '22/26', qty: 10 }),
    });
    assert.equal(previewRes.status, 200);
  });
});
