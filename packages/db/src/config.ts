export type DbDriver = 'pg' | 'neon';

export interface DbConfig {
  connectionString: string;
  driver: DbDriver;
  max: number;
}

/** Thrown for bad configuration. Messages never contain the connection string. */
export class DbConfigError extends Error {
  override name = 'DbConfigError';
}

/**
 * DATABASE_URL (required), DB_DRIVER = pg (default, Node hosts) | neon (Vercel, pooled WebSocket),
 * DB_POOL_MAX (default 10).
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
  return { connectionString: url, driver, max };
}
