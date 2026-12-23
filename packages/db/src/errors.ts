/**
 * A database fault that means "busy, try again": a statement, lock or idle-in-transaction timeout (H01), or no pooled
 * connection within `connectionTimeoutMillis`. Callers answer a generic retryable error: no SQL, table or driver text leaves.
 */
const TIMEOUT_CODES = new Set([
  '57014', // statement_timeout (query_canceled)
  '55P03', // lock_timeout (lock_not_available)
  '25P03', // idle_in_transaction_session_timeout
]);
const POOL_TIMEOUT = /^timeout exceeded when trying to connect$|^Connection terminated due to connection timeout$/;

export function isDbTimeout(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  const code = (e as { code?: unknown }).code;
  return (typeof code === 'string' && TIMEOUT_CODES.has(code)) || POOL_TIMEOUT.test(e.message);
}
