import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { createServer as createViteServer } from 'vite';
import { pool } from '../src/db/index.ts';
import { APP_ROOT, PORT } from './config.ts';
import { createPgApiRouter, type PgRouterOptions } from './routes/apiPg.ts';

export interface NexusPgContext {
  app: express.Express;
  close: () => Promise<void>;
}

export function createNexusApp(options: PgRouterOptions = {}): NexusPgContext {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '10mb' }));

  const router = createPgApiRouter(options);
  app.use('/api/v1', router);
  app.use('/api', router);

  return {
    app,
    close: async () => {
      await pool.end();
    },
  };
}

export async function startServer(): Promise<void> {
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
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    ctx.app.use(vite.middlewares);
  }

  const server = ctx.app.listen(PORT, '0.0.0.0', () => {
    console.log(`Nexus Workforce & Lot Operations server running at http://localhost:${PORT}`);
  });

  const shutdown = () => {
    server.close(() => {
      void ctx.close().finally(() => process.exit(0));
    });
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
