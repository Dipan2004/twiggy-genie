import pg from 'pg';
import {
  DEFAULT_CONNECT_TIMEOUT_MS,
  DEFAULT_TX_TIMEOUTS,
  loadDbConfig,
  type DbConfig,
  type TxTimeouts,
} from './config.js';

export type Pool = pg.Pool;
export type Tx = pg.PoolClient;

/** The transaction timeouts each pool was created with; `withTx` reads them (a pool not made here gets the defaults). */
const txTimeouts = new WeakMap<object, TxTimeouts>();
export const txTimeoutsOf = (pool: object): TxTimeouts => txTimeouts.get(pool) ?? DEFAULT_TX_TIMEOUTS;

/**
 * Pooled connections only (never the Neon HTTP driver: it cannot run interactive transactions).
 * `pg` on Node hosts; `@neondatabase/serverless` Pool (WebSocket) on Vercel. Both expose the same API.
 */
export async function createPool(config: DbConfig = loadDbConfig()): Promise<Pool> {
  const opts = {
    connectionString: config.connectionString,
    max: config.max,
    // client side: how long `connect()` may wait for a free or new connection before it fails (never forever)
    connectionTimeoutMillis: config.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
  };
  let pool: Pool;
  if (config.driver === 'neon') {
    const { Pool: NeonPool } = await import('@neondatabase/serverless');
    pool = new NeonPool(opts) as unknown as Pool;
  } else {
    pool = new pg.Pool(opts);
  }
  // Server-side limits are set per transaction by `withTx` (set_config(..., is_local)): that works through a
  // transaction-mode pooler such as Neon's, where session settings and startup parameters are not reliable.
  txTimeouts.set(pool, {
    statementMs: config.statementTimeoutMs ?? DEFAULT_TX_TIMEOUTS.statementMs,
    lockMs: config.lockTimeoutMs ?? DEFAULT_TX_TIMEOUTS.lockMs,
    idleInTxMs: config.idleInTxTimeoutMs ?? DEFAULT_TX_TIMEOUTS.idleInTxMs,
  });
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
