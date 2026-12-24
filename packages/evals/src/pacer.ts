/**
 * Benchmark pacing (T14): keeps ONE provider under its tokens-per-minute and requests-per-minute allowance. Harness-only:
 * it wraps `fetch`, so every outgoing provider request is paced, including the adapter's own retries and every tool step.
 * It never retries (the adapter does) and never resends; it only waits, by computed sleeps (no busy loop), and refuses to wait
 * longer than `maxWaitMs`. Bad or missing headers are ignored and the local sliding windows keep pacing conservatively.
 */
export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}
export const realClock: Clock = {
  now: () => performance.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

export interface PaceConfig {
  /** tokens per rolling minute we allow ourselves (estimates, reconciled with real usage) */
  tpm: number;
  /** requests per rolling minute */
  rpm: number;
  /** output tokens assumed per call until the real usage is known */
  outTokens: number;
  /** one wait longer than this is refused, not slept (a daily limit must not park the run for hours) */
  maxWaitMs?: number;
}
export const PACE_DEFAULTS: Record<string, PaceConfig> = {
  groq: { tpm: 6000, rpm: 20, outTokens: 300 },
  // Sarvam publishes requests/min only (50 or 60 on pay-as-you-go, no token limit): 40 stays under both. tpm 0 = no token limit.
  sarvam: { tpm: 0, rpm: 40, outTokens: 300 },
  'sarvam-v2': { tpm: 0, rpm: 40, outTokens: 300 },
};

export interface RateHeaders {
  limit_tokens: number | null;
  remaining_tokens: number | null;
  reset_tokens_ms: number | null;
  limit_requests: number | null;
  remaining_requests: number | null;
  reset_requests_ms: number | null;
  retry_after_ms: number | null;
}
export interface HeaderSample extends RateHeaders {
  /** ms since the pacer started */
  at_ms: number;
  status: number;
}

const num = (v: string | null | undefined): number | null => {
  if (v == null || v.trim() === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
};
/** Groq-style durations: "7.66s", "2m59.56s", "1h2m3s", "250ms", or plain seconds. Anything else is null. */
export function parseDuration(v: string | null | undefined): number | null {
  const s = v?.trim();
  if (!s) return null;
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s) * 1000;
  const m =
    /^(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m(?!s))?(?:(\d+(?:\.\d+)?)s)?(?:(\d+(?:\.\d+)?)ms)?$/.exec(
      s,
    );
  if (!m || m.slice(1).every((x) => x === undefined)) return null;
  const [h, mi, se, ms] = m.slice(1).map((x) => (x === undefined ? 0 : Number(x))) as [
    number,
    number,
    number,
    number,
  ];
  return h * 3_600_000 + mi * 60_000 + se * 1000 + ms;
}
export function parseRateHeaders(h: Pick<Headers, 'get'>): RateHeaders {
  return {
    limit_tokens: num(h.get('x-ratelimit-limit-tokens')),
    remaining_tokens: num(h.get('x-ratelimit-remaining-tokens')),
    reset_tokens_ms: parseDuration(h.get('x-ratelimit-reset-tokens')),
    limit_requests: num(h.get('x-ratelimit-limit-requests')),
    remaining_requests: num(h.get('x-ratelimit-remaining-requests')),
    reset_requests_ms: parseDuration(h.get('x-ratelimit-reset-requests')),
    retry_after_ms: num(h.get('retry-after')) === null ? null : num(h.get('retry-after'))! * 1000,
  };
}

const MINUTE = 60_000;
interface Sent {
  t: number;
  tokens: number;
}

export class Pacer {
  /** total time spent waiting because of pacing */
  pausedMs = 0;
  requests = 0;
  samples: HeaderSample[] = [];
  /** set by the runner: returns a reason to stop (budget), checked before every send and after every wait */
  guard: (() => string | null) | undefined;
  private sent: Sent[] = [];
  private tokensBlock: { remaining: number; until: number } | null = null;
  private blockedUntil = 0;
  private readonly t0: number;
  constructor(
    readonly cfg: PaceConfig,
    private readonly clock: Clock = realClock,
  ) {
    if (!(cfg.tpm >= 0) || !(cfg.rpm > 0) || !(cfg.outTokens >= 0))
      throw new Error('pacing needs a positive rpm and a tpm of 0 (no token limit) or more');
    this.t0 = clock.now();
  }

  /** milliseconds to wait before `est` more tokens may be sent (0 = now). */
  private waitNeeded(est: number): number {
    const now = this.clock.now();
    this.sent = this.sent.filter((s) => now - s.t < MINUTE);
    let wait = Math.max(0, this.blockedUntil - now);
    if (this.tokensBlock && now < this.tokensBlock.until && this.tokensBlock.remaining < est)
      wait = Math.max(wait, this.tokensBlock.until - now);
    if (this.sent.length >= this.cfg.rpm)
      wait = Math.max(wait, this.sent[this.sent.length - this.cfg.rpm]!.t + MINUTE - now);
    // TPM: drop the oldest events until the new request fits; wait for the last one dropped to leave the window.
    // A request bigger than the whole allowance is sent once the window is empty (waiting cannot help it).
    let used = this.sent.reduce((a, s) => a + s.tokens, 0);
    for (let i = 0; this.cfg.tpm > 0 && used + est > this.cfg.tpm && i < this.sent.length; i++) {
      used -= this.sent[i]!.tokens;
      wait = Math.max(wait, this.sent[i]!.t + MINUTE - now);
    }
    return wait;
  }

  /** Wait until a request of about `est` tokens may go out; returns the Sent handle for `settle`. */
  async acquire(est: number, signal?: AbortSignal | null): Promise<Sent> {
    for (;;) {
      const stop = this.guard?.();
      if (stop) throw new Error(`pacing stopped before sending: ${stop}`);
      const wait = this.waitNeeded(est);
      if (wait <= 0) break;
      const cap = this.cfg.maxWaitMs ?? 120_000;
      if (wait > cap)
        throw new Error(
          `pacing refused: needs a ${Math.round(wait / 1000)} s wait, over the ${Math.round(cap / 1000)} s cap`,
        );
      await this.clock.sleep(Math.ceil(wait));
      this.pausedMs += Math.ceil(wait);
      if (signal?.aborted) throw signal.reason ?? new Error('aborted while pacing');
    }
    const s = { t: this.clock.now(), tokens: est };
    this.sent.push(s);
    this.requests++;
    return s;
  }

  /** After the response: real token usage replaces the estimate; headers (if any, if sane) steer the next wait. */
  settle(
    s: Sent,
    o: { status: number; usageTokens?: number | null; headers?: Pick<Headers, 'get'> },
  ): void {
    if (
      o.usageTokens != null &&
      Number.isFinite(o.usageTokens) &&
      o.usageTokens >= 0 &&
      o.status < 400
    )
      s.tokens = o.usageTokens;
    if (!o.headers) return;
    const h = parseRateHeaders(o.headers);
    const now = this.clock.now();
    this.samples.push({ ...h, at_ms: Math.round(now - this.t0), status: o.status });
    if (this.samples.length > 500) this.samples.shift();
    if (h.remaining_tokens !== null && h.reset_tokens_ms !== null)
      this.tokensBlock = { remaining: h.remaining_tokens, until: now + h.reset_tokens_ms };
    if (h.remaining_requests === 0 && h.reset_requests_ms !== null)
      this.blockedUntil = Math.max(this.blockedUntil, now + h.reset_requests_ms);
    if (o.status === 429 && h.retry_after_ms !== null)
      this.blockedUntil = Math.max(this.blockedUntil, now + h.retry_after_ms);
  }

  summary() {
    const rem = this.samples.map((x) => x.remaining_tokens).filter((x): x is number => x !== null);
    const last = this.samples[this.samples.length - 1];
    return {
      requests: this.requests,
      header_samples: this.samples.length,
      min_remaining_tokens: rem.length ? Math.min(...rem) : null,
      last: last ?? null,
    };
  }
}

/** A fetch that goes through the pacer. Only wraps; the response is returned untouched. */
export function pacedFetch(real: typeof fetch, pacer: Pacer): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const bodyChars = typeof init?.body === 'string' ? init.body.length : 0;
    // conservative: 3.5 characters per token (the live runs measured about 4), plus the assumed output
    const est = Math.ceil(bodyChars / 3.5) + pacer.cfg.outTokens;
    const slot = await pacer.acquire(est, init?.signal);
    const res = await real(input, init);
    let usage: number | null = null;
    if ((res.headers.get('content-type') ?? '').includes('application/json')) {
      try {
        const j = (await res.clone().json()) as { usage?: { total_tokens?: unknown } };
        usage = typeof j.usage?.total_tokens === 'number' ? j.usage.total_tokens : null;
      } catch {
        usage = null; // unreadable body: keep the estimate
      }
    }
    pacer.settle(slot, { status: res.status, usageTokens: usage, headers: res.headers });
    return res;
  }) as typeof fetch;
}
