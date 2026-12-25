/**
 * A database fault that means "try again": a statement, lock or idle-in-transaction timeout (H01), no pooled connection
 * within `connectionTimeoutMillis`, or a connection that was refused or lost (T14). After a lost connection the work may
 * have been committed. Callers answer a generic retryable error: no SQL, table or driver text leaves.
 */
const RETRY_CODES = new Set([
  '57014', // statement_timeout (query_canceled)
  '55P03', // lock_timeout (lock_not_available)
  '25P03', // idle_in_transaction_session_timeout
  '57P01', // admin_shutdown: also what a killed connection gets
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now: starting up
  '53300', // too_many_connections
  '08000', // connection_exception, and its kinds
  '08001',
  '08003',
  '08004',
  '08006',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
]);
/** What pg says without a code. */
const NO_CONNECTION =
  /^timeout exceeded when trying to connect$|^Connection terminated( unexpectedly| due to connection timeout)?$/;

export function isDbTimeout(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  const code = (e as { code?: unknown }).code;
  return (typeof code === 'string' && RETRY_CODES.has(code)) || NO_CONNECTION.test(e.message);
}
