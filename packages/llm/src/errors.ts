import { APICallError } from 'ai';

/** The closed list of reasons to move to the next model in the chain (HANDOFF 9.1). Nothing else triggers a fallback. */
export type FallbackReason =
  'rate_limit' | 'unavailable' | 'timeout' | 'payment_required' | 'length';

export type Verdict =
  | {
      kind: 'retry';
      reason: 'rate_limit' | 'unavailable' | 'timeout';
      status?: number;
      retryAfterMs?: number;
    }
  | { kind: 'fallback'; reason: 'payment_required'; status: 402 }
  | { kind: 'auth'; status: number }
  | { kind: 'fatal'; status?: number };

const isTimeout = (e: unknown): boolean => {
  for (
    let x = e as { name?: string; cause?: unknown } | undefined, i = 0;
    x && i < 4;
    x = x.cause as typeof x, i++
  )
    if (x.name === 'TimeoutError') return true;
  return false;
};

/**
 * 429 and 503 are retried, then fall back; a timeout likewise; 402 falls back at once; 401 and 403 are AUTH errors (a
 * Sarvam 403 is a bad key, not an outage: falling back would hide it); everything else is fatal and is not retried.
 */
export function classify(e: unknown): Verdict {
  if (APICallError.isInstance(e)) {
    const s = e.statusCode;
    if (s === 429 || s === 503) {
      const ra = Number(e.responseHeaders?.['retry-after']);
      return {
        kind: 'retry',
        reason: s === 429 ? 'rate_limit' : 'unavailable',
        status: s,
        ...(Number.isFinite(ra) && ra >= 0 ? { retryAfterMs: ra * 1000 } : {}),
      };
    }
    if (s === 402) return { kind: 'fallback', reason: 'payment_required', status: 402 };
    if (s === 401 || s === 403) return { kind: 'auth', status: s };
    return { kind: 'fatal', ...(s !== undefined ? { status: s } : {}) };
  }
  return isTimeout(e) ? { kind: 'retry', reason: 'timeout' } : { kind: 'fatal' };
}

export interface FallbackEvent {
  provider: string;
  model: string;
  reason: FallbackReason;
  status?: number;
  /** tries of the request that made us give up on this model */
  attempts: number;
}

export class LlmAuthError extends Error {
  constructor(
    readonly provider: string,
    readonly model: string,
    readonly status: number,
  ) {
    super(
      `${provider}:${model} refused the credentials (HTTP ${status}); this is a configuration error, not an outage, so there is no fallback`,
    );
    this.name = 'LlmAuthError';
  }
}
export class LlmChainExhausted extends Error {
  constructor(
    readonly events: FallbackEvent[],
    readonly last?: { provider: string; model: string; message: string },
  ) {
    super(
      `every model in the chain failed: ${events.map((e) => `${e.provider}:${e.model} (${e.reason})`).join(', ')}`,
    );
    this.name = 'LlmChainExhausted';
  }
}
/** A failure that is not on the fallback list: surfaced as it is. The message never carries request data. */
export class LlmCallError extends Error {
  constructor(
    readonly provider: string,
    readonly model: string,
    readonly status: number | undefined,
    message: string,
  ) {
    super(`${provider}:${model} failed${status ? ` (HTTP ${status})` : ''}: ${message}`);
    this.name = 'LlmCallError';
  }
}
