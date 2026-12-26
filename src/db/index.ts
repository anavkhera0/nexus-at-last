import fs from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { drizzle as drizzlePg } from 'drizzle-orm/node-postgres';
import { drizzle as drizzlePglite } from 'drizzle-orm/pglite';
import { Pool } from 'pg';
import { getOfflinePgDir, isOfflineMode } from '../../server/config.ts';
import * as schema from './schema.ts';

declare global {
  var _postgresPool: Pool | undefined;
  var _pgliteClient: PGlite | undefined;
}

type PgDb = ReturnType<typeof drizzlePg<typeof schema>>;

const offline = isOfflineMode();

export const createPool = () => {
  if (!global._postgresPool) {
    global._postgresPool = new Pool({
      host: process.env['SQL_HOST'],
      user: process.env['SQL_USER'],
      password: process.env['SQL_PASSWORD'],
      database: process.env['SQL_DB_NAME'],
      max: 10,
      connectionTimeoutMillis: 15000,
    });

    global._postgresPool.on('error', (err) => {
      console.error('Unexpected error on idle SQL pool client:', err);
    });
  }
  return global._postgresPool;
};

function createPglite(): PGlite {
  if (!global._pgliteClient) {
    const dir = getOfflinePgDir();
    fs.mkdirSync(dir, { recursive: true });
    global._pgliteClient = new PGlite(dir);
  }
  return global._pgliteClient;
}

const pool: Pool = offline ? (null as unknown as Pool) : createPool();
const pgliteClient: PGlite | null = offline ? createPglite() : null;

export const db: PgDb = offline
  ? (drizzlePglite(pgliteClient!, { schema }) as unknown as PgDb)
  : drizzlePg(pool, { schema });

let schemaReadyPromise: Promise<void> | null = null;

export async function ensureOfflineSchema(): Promise<void> {
  if (!offline) return;
  if (!schemaReadyPromise) {
    schemaReadyPromise = (async () => {
      const { pushSchema } = await import('drizzle-kit/api');
      const pushed = await pushSchema(schema, db as unknown as Parameters<typeof pushSchema>[1]);
      if (pushed.statementsToExecute.length > 0) {
        await pushed.apply();
      }
    })();
  }
  return schemaReadyPromise;
}

export async function closeDatabase(): Promise<void> {
  if (pgliteClient) {
    await pgliteClient.close();
    global._pgliteClient = undefined;
    return;
  }
  if (global._postgresPool) {
    await global._postgresPool.end();
    global._postgresPool = undefined;
  }
}

export { pool, pgliteClient };
