import { getPool, type Pool, type Tx } from './pool.js';

export interface TxOptions {
  isolation?: 'READ COMMITTED' | 'REPEATABLE READ' | 'SERIALIZABLE';
}

/**
 * Interactive transaction on a dedicated pooled connection.
 *
 * - The callback gets its own client; it is never shared with another request.
 * - Resolves => COMMIT happened. Throws => ROLLBACK happened and the ORIGINAL error is rethrown
 *   (pg error `code` preserved, e.g. 23505, 40001).
 * - The client is always released. If ROLLBACK itself fails the connection is destroyed, not reused.
 * - Use only transaction-scoped locks inside: SELECT ... FOR UPDATE, pg_advisory_xact_lock.
 */
export async function withTx<T>(
  fn: (tx: Tx) => Promise<T>,
  opts: TxOptions & { pool?: Pool } = {},
): Promise<T> {
  const pool = opts.pool ?? (await getPool());
  const client = await pool.connect();
  let broken: Error | undefined;
  // A checked-out client has no pool error listener: a server-side kill (Neon restart, idle timeout)
  // would otherwise surface as an unhandled 'error' event and crash the process.
  const onError = (e: Error) => console.error(`[db] client error during transaction: ${e.message}`);
  client.on('error', onError);
  try {
    await client.query(`BEGIN ISOLATION LEVEL ${opts.isolation ?? 'READ COMMITTED'}`);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackErr) {
      broken = rollbackErr instanceof Error ? rollbackErr : new Error(String(rollbackErr));
    }
    throw err;
  } finally {
    if (!broken) client.off('error', onError); // keep it on a destroyed client: late socket errors can still fire
    client.release(broken); // truthy arg => pg destroys the connection instead of returning it
  }
}
