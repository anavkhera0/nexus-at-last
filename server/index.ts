import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { closeDatabase, ensureOfflineSchema } from '../src/db/index.ts';
import { APP_ROOT, PORT, isOfflineMode } from './config.ts';
import { createPgApiRouter, type PgRouterOptions } from './routes/apiPg.ts';

export interface NexusPgContext {
  app: express.Express;
  close: () => Promise<void>;
}

const OFFLINE_TOKEN = 'offline-local-token';

function createOfflineTokenVerifier() {
  return async (token: string): Promise<DecodedIdToken> => {
    if (!token || token !== OFFLINE_TOKEN) {
      throw new Error('Invalid offline local session token');
    }
    const now = Math.floor(Date.now() / 1000);
    return {
      uid: 'offline_local_owner',
      email: 'operator@nexus.local',
      name: 'Local Operator',
      aud: 'nexus-offline',
      auth_time: now,
      exp: now + 86400,
      firebase: { identities: {}, sign_in_provider: 'custom' },
      iat: now,
      iss: 'nexus-offline',
      sub: 'offline_local_owner',
    };
  };
}

export function createNexusApp(options: PgRouterOptions = {}): NexusPgContext {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '10mb' }));

  const resolvedOptions: PgRouterOptions =
    !options.verifyToken && isOfflineMode()
      ? { ...options, verifyToken: createOfflineTokenVerifier() }
      : options;

  const router = createPgApiRouter(resolvedOptions);
  app.use('/api/v1', router);
  app.use('/api', router);

  return {
    app,
    close: async () => {
      await closeDatabase();
    },
  };
}

export async function startServer(): Promise<void> {
  if (isOfflineMode()) {
    await ensureOfflineSchema();
  }
  const ctx = createNexusApp();
  const isProd = process.env.NODE_ENV === 'production';

  if (isProd) {
    const distDir = path.resolve(APP_ROOT, 'dist');
    if (fs.existsSync(distDir)) {
      ctx.app.use(express.static(distDir));
      ctx.app.get(/.*/, (_req, res) => {
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    ctx.app.use(vite.middlewares);
  }

  const server = ctx.app.listen(PORT, '0.0.0.0', () => {
    const modeLabel = isOfflineMode() ? ' [OFFLINE PGlite MODE]' : '';
    console.log(`Nexus Workforce & Lot Operations${modeLabel} server running at http://localhost:${PORT}`);
  });

  const shutdown = () => {
    server.close(() => {
      void ctx.close().finally(() => process.exit(0));
    });
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

