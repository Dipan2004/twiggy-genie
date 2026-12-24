/** T14 pacing: fake clock, no network, no keys. */
import { MockLanguageModelV4 } from 'ai/test';
import { createLlm, llmConfigFromEnv } from '@twiggy/llm';
import { describe, expect, it } from 'vitest';
import {
  PACE_DEFAULTS,
  pacedFetch,
  Pacer,
  parseDuration,
  parseRateHeaders,
  type Clock,
} from '../src/pacer.ts';
import { runCandidate } from '../src/providerBench.ts';

/** A clock where sleeping just moves time forward, so a 60 s wait costs nothing. */
function fake() {
  const c = {
    t: 0,
    sleeps: [] as number[],
    now: () => c.t,
    sleep: async (ms: number) => {
      c.sleeps.push(ms);
      c.t += ms;
    },
  } satisfies Clock & { t: number; sleeps: number[] };
  return c;
}
const H = (o: Record<string, string>) => new Headers(o);
const cfg = (
  o: Partial<{ tpm: number; rpm: number; outTokens: number; maxWaitMs: number }> = {},
) => ({
  tpm: 1000,
  rpm: 100,
  outTokens: 0,
  ...o,
});

describe('header parsing', () => {
  it('reads Groq-style durations and plain seconds; anything else is null, never a throw', () => {
    expect(parseDuration('7.66s')).toBeCloseTo(7660);
    expect(parseDuration('2m59.56s')).toBeCloseTo(179_560);
    expect(parseDuration('1h2m3s')).toBe(3_723_000);
    expect(parseDuration('250ms')).toBe(250);
    expect(parseDuration('12')).toBe(12_000);
    for (const bad of ['', '  ', 'soon', '-3s', '1x', 'm', 's', null, undefined])
      expect(parseDuration(bad)).toBeNull();
  });
  it('parses the six rate headers plus retry-after; garbage becomes null', () => {
    const h = parseRateHeaders(
      H({
        'x-ratelimit-limit-tokens': '8000',
        'x-ratelimit-remaining-tokens': '7500',
        'x-ratelimit-reset-tokens': '3.5s',
        'x-ratelimit-limit-requests': '1000',
        'x-ratelimit-remaining-requests': 'lots',
        'retry-after': '2',
      }),
    );
    expect(h).toMatchObject({
      limit_tokens: 8000,
      remaining_tokens: 7500,
      reset_tokens_ms: 3500,
      limit_requests: 1000,
      remaining_requests: null,
      retry_after_ms: 2000,
    });
  });
});

describe('Pacer (fake clock)', () => {
  it('TPM exhaustion: the request that does not fit waits until the oldest tokens leave the minute window', async () => {
    const c = fake();
    const p = new Pacer(cfg(), c);
    await p.acquire(400);
    await p.acquire(400);
    expect(c.sleeps).toEqual([]); // 800 of 1000 fits
    await p.acquire(400); // 1200 would not
    expect(c.sleeps).toEqual([60_000]);
    expect(p.pausedMs).toBe(60_000);
    expect(c.t).toBe(60_000);
  });

  it('TPM: real usage replaces the estimate (a small real call frees room)', async () => {
    const c = fake();
    const p = new Pacer(cfg(), c);
    const s = await p.acquire(900);
    p.settle(s, { status: 200, usageTokens: 100 });
    await p.acquire(800); // 100 + 800 fits
    expect(c.sleeps).toEqual([]);
  });

  it('TPM: a failed (429) call keeps its full estimate, conservatively', async () => {
    const c = fake();
    const p = new Pacer(cfg(), c);
    const s = await p.acquire(900);
    p.settle(s, { status: 429, usageTokens: 100 });
    await p.acquire(800);
    expect(c.sleeps).toEqual([60_000]);
  });

  it('TPM: a request bigger than the whole allowance is sent once the window is empty, not waited on forever', async () => {
    const c = fake();
    const p = new Pacer(cfg(), c);
    await p.acquire(5000);
    expect(c.sleeps).toEqual([]);
  });

  it('RPM exhaustion: the request over the per-minute count waits for a slot', async () => {
    const c = fake();
    const p = new Pacer(cfg({ rpm: 3, tpm: 1_000_000 }), c);
    for (let i = 0; i < 3; i++) await p.acquire(1);
    expect(c.sleeps).toEqual([]);
    await p.acquire(1);
    expect(c.sleeps).toEqual([60_000]);
  });

  it('header-directed waiting: remaining tokens below the next request wait for the reset, not a whole minute', async () => {
    const c = fake();
    const p = new Pacer(cfg({ tpm: 100_000 }), c);
    const s = await p.acquire(10);
    p.settle(s, {
      status: 200,
      usageTokens: 10,
      headers: H({ 'x-ratelimit-remaining-tokens': '100', 'x-ratelimit-reset-tokens': '7.66s' }),
    });
    await p.acquire(50); // fits in what the header says is left
    expect(c.sleeps).toEqual([]);
    await p.acquire(500); // does not
    expect(c.sleeps).toHaveLength(1);
    expect(c.sleeps[0]).toBeCloseTo(7660, -1);
    expect(p.summary()).toMatchObject({ header_samples: 1, min_remaining_tokens: 100 });
  });

  it('header-directed waiting: a 429 with Retry-After blocks the next send (the adapter retry) until then', async () => {
    const c = fake();
    const p = new Pacer(cfg({ tpm: 1_000_000 }), c);
    const s = await p.acquire(10);
    p.settle(s, { status: 429, headers: H({ 'retry-after': '12' }) });
    await p.acquire(10);
    expect(c.sleeps).toEqual([12_000]);
  });

  it('missing headers: nothing is blocked by them, and the local windows still pace', async () => {
    const c = fake();
    const p = new Pacer(cfg(), c);
    const s = await p.acquire(600);
    p.settle(s, { status: 200, usageTokens: 600, headers: H({}) });
    const s2 = await p.acquire(300);
    p.settle(s2, { status: 200, usageTokens: 300, headers: H({}) });
    expect(c.sleeps).toEqual([]);
    await p.acquire(300); // 1200 > 1000: still paced
    expect(c.sleeps).toEqual([60_000]);
  });

  it('malformed headers never throw and are not trusted', async () => {
    const c = fake();
    const p = new Pacer(cfg(), c);
    const s = await p.acquire(10);
    expect(() =>
      p.settle(s, {
        status: 200,
        headers: H({
          'x-ratelimit-remaining-tokens': 'NaN',
          'x-ratelimit-reset-tokens': 'soon',
          'x-ratelimit-remaining-requests': '-1',
          'retry-after': 'tomorrow',
        }),
      }),
    ).not.toThrow();
    await p.acquire(10);
    expect(c.sleeps).toEqual([]);
  });

  it('a wait over the cap is refused (a daily limit must not park the run), and nothing is sent', async () => {
    const c = fake();
    const p = new Pacer(cfg({ tpm: 1_000_000, maxWaitMs: 30_000 }), c);
    const s = await p.acquire(1);
    p.settle(s, {
      status: 200,
      headers: H({ 'x-ratelimit-remaining-requests': '0', 'x-ratelimit-reset-requests': '5m' }),
    });
    await expect(p.acquire(1)).rejects.toThrow(/pacing refused/);
    expect(p.requests).toBe(1);
  });

  it('budget enforcement: the guard is checked before sending and again after a wait, so a stop during the wait sends nothing', async () => {
    const c = fake();
    const p = new Pacer(cfg(), c);
    await p.acquire(900);
    let stop: string | null = null;
    p.guard = () => stop;
    const origSleep = c.sleep;
    c.sleep = async (ms) => {
      await origSleep(ms);
      stop = 'list cost reached INR 100'; // the budget ran out while we were waiting
    };
    await expect(p.acquire(900)).rejects.toThrow(
      /pacing stopped before sending: list cost reached/,
    );
    expect(p.requests).toBe(1);
  });
});

describe('pacedFetch: every provider request, retries included, goes through the same limiter', () => {
  const ok = (usage: number) =>
    new Response(JSON.stringify({ usage: { total_tokens: usage } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });

  it('a 429 and the adapter retry that follows are two paced requests; the second honours Retry-After and RPM', async () => {
    const c = fake();
    const p = new Pacer(cfg({ rpm: 1, tpm: 1_000_000 }), c);
    let n = 0;
    const real = (async () =>
      n++ === 0
        ? new Response('{}', { status: 429, headers: { 'retry-after': '2' } })
        : ok(40)) as unknown as typeof fetch;
    const f = pacedFetch(real, p);
    expect((await f('https://x', { method: 'POST', body: '{}' })).status).toBe(429);
    expect((await f('https://x', { method: 'POST', body: '{}' })).status).toBe(200);
    expect(p.requests).toBe(2);
    expect(c.sleeps).toEqual([60_000]); // rpm 1 spaces the retry a full minute from the first
  });

  it('end to end through the adapter: its own retry after a real 429 passes the limiter (2 requests, 1 retry, no fallback)', async () => {
    const c = fake();
    const p = new Pacer(cfg({ rpm: 1, tpm: 1_000_000 }), c);
    let n = 0;
    const completion = {
      id: 'c',
      object: 'chat.completion',
      created: 1,
      model: 'm',
      choices: [
        { index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' },
      ],
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
    };
    const real = (async () =>
      n++ === 0
        ? new Response('{"error":{"message":"rate"}}', {
            status: 429,
            headers: { 'content-type': 'application/json' },
          })
        : new Response(JSON.stringify(completion), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })) as unknown as typeof fetch;
    const saved = globalThis.fetch;
    globalThis.fetch = pacedFetch(real, p);
    try {
      const records: { retries: number; ok: boolean }[] = [];
      const llm = createLlm({
        ...llmConfigFromEnv({ LLM_CHAIN: 'groq:openai/gpt-oss-120b', GROQ_API_KEY: 'k' }),
        sleep: async () => {},
        onRecord: (r) => records.push(r),
      });
      const { result } = await llm.generate({ prompt: 'ping' });
      expect(result.text).toBe('pong');
      expect(records[0]).toMatchObject({ ok: true, retries: 1 });
      expect(p.requests).toBe(2);
      expect(p.pausedMs).toBeGreaterThanOrEqual(60_000);
    } finally {
      globalThis.fetch = saved;
    }
  });
});

describe('runner: pacing is excluded from gate 6 and the budget still holds', () => {
  const usage = {
    inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: 5, text: 5, reasoning: undefined },
  };
  const run = async (maxInr: number, rpm = 1) => {
    const c = fake();
    const pacer = new Pacer(cfg({ rpm, tpm: 1_000_000 }), c);
    const model = new MockLanguageModelV4({
      doGenerate: (async () => {
        await pacer.acquire(10); // what pacedFetch does for each request
        return {
          content: [{ type: 'text', text: 'ok' }],
          finishReason: { unified: 'stop', raw: 'stop' },
          usage,
          warnings: [],
        };
      }) as never,
    });
    const cand = await runCandidate(
      { provider: 'groq', model: 'openai/gpt-oss-120b' },
      {
        repeats: 1,
        maxInr,
        maxTurns: 2,
        pacer,
        now: c.now,
        makeLlm: (e, onRecord) =>
          createLlm({ chain: [e], maxOutputTokens: 64, model: () => model, onRecord, now: c.now }),
      },
    );
    return { cand, pacer };
  };

  it('a 60 s pacing wait inside a turn does not count toward model latency; the raw figure and the delay are reported separately', async () => {
    const { cand, pacer } = await run(100);
    expect(cand.turns).toBe(2);
    expect(cand.latency_raw_p95_ms).toBeGreaterThanOrEqual(60_000);
    expect(cand.latency_p95_ms).toBeLessThan(10_000);
    expect(cand.gates[5]).toMatchObject({ n: 6, pass: true });
    expect(cand.pacing_delay_ms).toBe(pacer.pausedMs);
    expect(cand.pacing_delay_ms).toBeGreaterThanOrEqual(60_000);
    expect(cand.wall_clock_ms).toBeGreaterThanOrEqual(cand.pacing_delay_ms);
    expect(cand.rate_limit?.requests).toBeGreaterThanOrEqual(2);
  });

  it('gate 6 still fails when the MODEL is slow (the threshold is untouched)', async () => {
    const c = fake();
    const pacer = new Pacer(cfg(), c);
    const model = new MockLanguageModelV4({
      doGenerate: (async () => {
        c.t += 10_001; // the model itself takes 10.001 s
        return {
          content: [{ type: 'text', text: 'ok' }],
          finishReason: { unified: 'stop', raw: 'stop' },
          usage,
          warnings: [],
        };
      }) as never,
    });
    const cand = await runCandidate(
      { provider: 'groq', model: 'openai/gpt-oss-120b' },
      {
        repeats: 1,
        maxInr: 100,
        maxTurns: 2,
        pacer,
        now: c.now,
        makeLlm: (e, onRecord) =>
          createLlm({ chain: [e], maxOutputTokens: 64, model: () => model, onRecord, now: c.now }),
      },
    );
    expect(cand.gates[5]).toMatchObject({ n: 6, pass: false });
  });

  it('budget enforcement while pacing: a zero budget stops the run before any paced request is made', async () => {
    const { cand, pacer } = await run(0);
    expect(cand.status).toBe('over_budget');
    expect(pacer.requests).toBe(0);
  });
});

describe('Sarvam pacing: 40 requests/minute, no token limit, streams included', () => {
  it('the defaults: sarvam and sarvam-v2 at 40 rpm with no token limit; Groq keeps its own 6000 tpm / 20 rpm', () => {
    expect(PACE_DEFAULTS['sarvam-v2']).toMatchObject({ rpm: 40, tpm: 0 });
    expect(PACE_DEFAULTS.sarvam).toMatchObject({ rpm: 40, tpm: 0 });
    expect(PACE_DEFAULTS.groq).toEqual({ tpm: 6000, rpm: 20, outTokens: 300 });
  });
  it('request 41 within a minute waits for the window, whether the earlier ones were JSON or SSE streams; no token wait ever', async () => {
    const c = fake();
    const p = new Pacer({ ...PACE_DEFAULTS['sarvam-v2']!, maxWaitMs: 120_000 }, c);
    const stream = () =>
      new Response('data: [DONE]\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    const f = pacedFetch((async () => stream()) as unknown as typeof fetch, p);
    // a huge body must not trigger a token wait when tpm is 0
    const big = JSON.stringify({ m: 'x'.repeat(2_000_000) });
    for (let i = 0; i < 40; i++)
      await f('https://x', { method: 'POST', body: i === 0 ? big : '{}' });
    expect(c.sleeps).toEqual([]);
    await f('https://x', { method: 'POST', body: '{}' });
    expect(c.sleeps).toEqual([60_000]);
    expect(p.requests).toBe(41);
  });
  it('a zero rpm is refused (a limiter that never lets anything through is a mistake)', () => {
    expect(() => new Pacer({ tpm: 0, rpm: 0, outTokens: 0 })).toThrow(/rpm/);
  });
});
