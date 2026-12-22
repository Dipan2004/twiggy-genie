import pg from 'pg';
import { loadDbConfig, type DbConfig } from './config.js';

export type Pool = pg.Pool;
export type Tx = pg.PoolClient;

/**
 * Pooled connections only (never the Neon HTTP driver: it cannot run interactive transactions).
 * `pg` on Node hosts; `@neondatabase/serverless` Pool (WebSocket) on Vercel. Both expose the same API.
 */
export async function createPool(config: DbConfig = loadDbConfig()): Promise<Pool> {
  let pool: Pool;
  if (config.driver === 'neon') {
    const { Pool: NeonPool } = await import('@neondatabase/serverless');
    pool = new NeonPool({ connectionString: config.connectionString, max: config.max }) as unknown as Pool;
  } else {
    pool = new pg.Pool({ connectionString: config.connectionString, max: config.max });
  }
  // Idle-client errors would otherwise crash the process. Log the message only: never the URL.
  pool.on('error', (err) => console.error(`[db] idle client error: ${err.message}`));
  return pool;
}

let shared: Promise<Pool> | undefined;

/** Process-wide pool, created lazily from the environment. */
export function getPool(): Promise<Pool> {
  shared ??= createPool().catch((e: unknown) => {
    shared = undefined; // a bad config must not poison later calls
    throw e;
  });
  return shared;
}

export async function closePool(): Promise<void> {
  const p = shared;
  shared = undefined;
  if (p) await (await p).end();
}
