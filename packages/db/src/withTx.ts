import type { TxTimeouts } from './config.js';
import { isDbTimeout } from './errors.js';
import { getPool, txTimeoutsOf, type Pool, type Tx } from './pool.js';

export interface TxOptions {
  isolation?: 'READ COMMITTED' | 'REPEATABLE READ' | 'SERIALIZABLE';
  /** Default: the limits the pool was created with. `false` = none (migrations and the dataset import only). */
  timeouts?: TxTimeouts | false;
}

/**
 * Interactive transaction on a dedicated pooled connection.
 *
 * - The callback gets its own client; it is never shared with another request.
 * - Resolves => COMMIT happened. Throws => ROLLBACK happened and the ORIGINAL error is rethrown
 *   (pg error `code` preserved, e.g. 23505, 40001).
 * - The client is always released. If ROLLBACK itself fails the connection is destroyed, not reused.
 * - Use only transaction-scoped locks inside: SELECT ... FOR UPDATE, pg_advisory_xact_lock.
 * - Every transaction runs under statement / lock / idle-in-transaction timeouts (H01), set transaction-locally so they
 *   cannot leak to the next user of the pooled connection. A timeout is an ordinary error: ROLLBACK, original error rethrown.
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
  // The FIRST such error is the root cause: when the server kills an idle transaction (25P03) the caller's own query
  // only fails with pg's generic "not queryable", so the cause is remembered here.
  let clientError: Error | undefined;
  const onError = (e: Error) => {
    clientError ??= e;
    console.error(`[db] client error during transaction: ${e.message}`);
  };
  client.on('error', onError);
  try {
    await client.query(`BEGIN ISOLATION LEVEL ${opts.isolation ?? 'READ COMMITTED'}`);
    const t = opts.timeouts === false ? null : (opts.timeouts ?? txTimeoutsOf(pool));
    if (t)
      await client.query(
        `SELECT set_config('statement_timeout', $1, true), set_config('lock_timeout', $2, true),
                set_config('idle_in_transaction_session_timeout', $3, true)`,
        [String(t.statementMs), String(t.lockMs), String(t.idleInTxMs)],
      );
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackErr) {
      broken = rollbackErr instanceof Error ? rollbackErr : new Error(String(rollbackErr));
    }
    // a transaction killed by a database timeout is reported as that timeout, not as the follow-on connection error
    throw broken && clientError && isDbTimeout(clientError) && !isDbTimeout(err) ? clientError : err;
  } finally {
    if (!broken) client.off('error', onError); // keep it on a destroyed client: late socket errors can still fire
    client.release(broken); // truthy arg => pg destroys the connection instead of returning it
  }
}
