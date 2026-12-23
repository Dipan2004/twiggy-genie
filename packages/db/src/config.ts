export type DbDriver = 'pg' | 'neon';

/** Server-side limits applied inside every `withTx` transaction (milliseconds). */
export interface TxTimeouts {
  /** No single statement may run longer. */
  statementMs: number;
  /** No lock wait (row, advisory) may last longer. */
  lockMs: number;
  /** A transaction that sits idle between statements this long is killed (its locks are released). */
  idleInTxMs: number;
}

/**
 * H01 (A51). Typical cart/order transactions take tens of milliseconds, so these only ever fire on a fault:
 * - connect 10 s: establishing/acquiring a pooled connection, sized to allow a Neon compute resume. Not an end-to-end
 *   request limit: P0-52 (cold request < 10 s) is measured on the real deployment at T18.
 * - lock 5 s: a cart lock is normally held for well under a second; the slowest legitimate holder is the eval-capacity
 *   transaction (DELETE of up to 1,000 expired users) under the advisory lock, with at most DB_POOL_MAX waiters.
 * - statement 15 s: three times the lock wait; the largest legitimate statement is that same bounded DELETE.
 * - These apply inside `withTx` only; standalone autocommit statements do not receive them.
 * - idle-in-transaction 15 s: services never wait on anything but the database between statements, so a longer gap
 *   means the caller died (a frozen serverless instance) and its row locks must be released.
 */
export const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
export const DEFAULT_TX_TIMEOUTS: TxTimeouts = {
  statementMs: 15_000,
  lockMs: 5_000,
  idleInTxMs: 15_000,
};

export interface DbConfig {
  connectionString: string;
  driver: DbDriver;
  max: number;
  /** Optional: unset means the defaults above (`createPool` applies them). */
  connectTimeoutMs?: number | undefined;
  statementTimeoutMs?: number | undefined;
  lockTimeoutMs?: number | undefined;
  idleInTxTimeoutMs?: number | undefined;
}

/** Thrown for bad configuration. Messages never contain the connection string. */
export class DbConfigError extends Error {
  override name = 'DbConfigError';
}

/**
 * DATABASE_URL (required), DB_DRIVER = pg (default, Node hosts) | neon (Vercel, pooled WebSocket),
 * DB_POOL_MAX (default 10), DB_CONNECT_TIMEOUT_MS, DB_STATEMENT_TIMEOUT_MS, DB_LOCK_TIMEOUT_MS,
 * DB_IDLE_IN_TX_TIMEOUT_MS (defaults: see DEFAULT_TX_TIMEOUTS).
 */
export function loadDbConfig(env: Record<string, string | undefined> = process.env): DbConfig {
  const url = env.DATABASE_URL?.trim();
  if (!url) throw new DbConfigError('DATABASE_URL is not set');
  let protocol: string;
  try {
    protocol = new URL(url).protocol;
  } catch {
    throw new DbConfigError('DATABASE_URL is not a valid URL'); // do not echo it: it holds the password
  }
  if (protocol !== 'postgres:' && protocol !== 'postgresql:') {
    throw new DbConfigError('DATABASE_URL must use the postgres:// or postgresql:// scheme');
  }
  const driver = env.DB_DRIVER?.trim() || 'pg';
  if (driver !== 'pg' && driver !== 'neon') {
    throw new DbConfigError(`DB_DRIVER must be "pg" or "neon", got "${driver}"`);
  }
  const rawMax = env.DB_POOL_MAX?.trim();
  const max = rawMax ? Number(rawMax) : 10;
  if (!Number.isInteger(max) || max < 1 || max > 100) {
    throw new DbConfigError('DB_POOL_MAX must be an integer between 1 and 100');
  }
  const ms = (name: string, min: number, max: number): number | undefined => {
    const raw = env[name]?.trim();
    if (!raw) return undefined;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min || n > max)
      throw new DbConfigError(`${name} must be an integer number of milliseconds between ${min} and ${max}`);
    return n;
  };
  return {
    connectionString: url,
    driver,
    max,
    connectTimeoutMs: ms('DB_CONNECT_TIMEOUT_MS', 500, 120_000),
    statementTimeoutMs: ms('DB_STATEMENT_TIMEOUT_MS', 100, 600_000),
    lockTimeoutMs: ms('DB_LOCK_TIMEOUT_MS', 100, 120_000),
    idleInTxTimeoutMs: ms('DB_IDLE_IN_TX_TIMEOUT_MS', 100, 600_000),
  };
}
