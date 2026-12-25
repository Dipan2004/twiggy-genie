import { AsyncLocalStorage } from 'node:async_hooks';

/** What every log line of one request carries (T14): its id, and the tool once one of ours is called. Never a value the caller sent. */
export const requestLog = new AsyncLocalStorage<{ request_id: string; tool?: string }>();

/** pino's `mixin`: a new object each time, because pino writes into it. */
export const logFields = () => ({ ...requestLog.getStore() });
