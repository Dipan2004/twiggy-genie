/** T13: the provider adapter, offline, against mock models (no network, no keys). P0-50 (record fields), P0-51 (contamination). */
import { APICallError } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import {
  createLlm,
  costListInr,
  isContaminated,
  LlmAuthError,
  LlmCallError,
  LlmChainExhausted,
  llmConfigFromEnv,
  parseChain,
  PRICING,
  type CallRecord,
  type LlmConfig,
  type PricingTable,
} from '../src/index.ts';

const usage = (input: number, output: number, o: { cached?: number; reasoning?: number } = {}) => ({
  inputTokens: {
    total: input,
    noCache: input - (o.cached ?? 0),
    cacheRead: o.cached,
    cacheWrite: undefined,
  },
  outputTokens: { total: output, text: output - (o.reasoning ?? 0), reasoning: o.reasoning },
});
const answer = (text: string, u = usage(100, 20), finish: 'stop' | 'length' = 'stop') => ({
  content: [{ type: 'text' as const, text }],
  finishReason: { unified: finish, raw: finish },
  usage: u,
  warnings: [],
});
const http = (status: number, headers?: Record<string, string>) =>
  new APICallError({
    message: `HTTP ${status}: provider echoed the key sk-do-not-leak-this-value-0123456789`,
    url: 'https://provider.example/v1',
    requestBodyValues: { secret: 'sk-do-not-leak-this-value-0123456789' },
    statusCode: status,
    ...(headers ? { responseHeaders: headers } : {}),
  });
const timeout = () => new DOMException('The operation timed out.', 'TimeoutError');

type Step = ReturnType<typeof answer> | Error;
/** A mock model that plays `steps` in order, one per call; the last step repeats. */
function mock(steps: Step[]) {
  let i = 0;
  const m = new MockLanguageModelV4({
    doGenerate: async () => {
      const s = steps[Math.min(i++, steps.length - 1)]!;
      if (s instanceof Error) throw s;
      return s;
    },
  });
  return m;
}

const ENTRIES = {
  a: { provider: 'groq', model: 'openai/gpt-oss-120b' },
  b: { provider: 'gemini', model: 'gemini-2.5-flash' },
  c: { provider: 'sarvam', model: 'sarvam-105b' },
};
function setup(
  steps: Record<'a' | 'b' | 'c', Step[]>,
  chain: ('a' | 'b' | 'c')[],
  over: Partial<LlmConfig> = {},
) {
  const models = { a: mock(steps.a), b: mock(steps.b), c: mock(steps.c) };
  const built: string[] = [];
  const records: CallRecord[] = [];
  const sleeps: number[] = [];
  let clock = 0;
  const llm = createLlm({
    chain: chain.map((k) => ENTRIES[k]),
    maxOutputTokens: 1234,
    model: (e) => {
      built.push(`${e.provider}:${e.model}`);
      return models[
        (Object.keys(ENTRIES) as ('a' | 'b' | 'c')[]).find(
          (k) => ENTRIES[k].provider === e.provider,
        )!
      ];
    },
    sleep: async (ms) => void sleeps.push(ms),
    now: () => (clock += 10),
    onRecord: (r) => records.push(r),
    ...over,
  });
  return { llm, models, built, records, sleeps };
}
const ask = { prompt: 'hello' };
const none: Step[] = [answer('unused')];

describe('LLM_CHAIN', () => {
  const known = ['groq', 'gemini', 'sarvam'];
  it('is explicit and ordered; models may contain slashes and colons', () => {
    expect(parseChain(' groq:openai/gpt-oss-120b , gemini:gemini-2.5-flash ', known)).toEqual([
      { provider: 'groq', model: 'openai/gpt-oss-120b' },
      { provider: 'gemini', model: 'gemini-2.5-flash' },
    ]);
    expect(parseChain('sarvam:a:b', known)).toEqual([{ provider: 'sarvam', model: 'a:b' }]);
  });
  it('refuses an empty chain, a missing model, an unknown provider and a duplicate', () => {
    for (const bad of [
      undefined,
      '',
      ' , ',
      'groq',
      'groq:',
      ':m',
      'openai:gpt-5',
      'groq:m,groq:m',
    ])
      expect(() => parseChain(bad, known), String(bad)).toThrow();
  });
  it('llmConfigFromEnv: max tokens explicit (default 4096), fallback flag, free providers', () => {
    const c = llmConfigFromEnv({ LLM_CHAIN: 'groq:openai/gpt-oss-120b' });
    expect(c.maxOutputTokens).toBe(4096);
    expect(c.allowFallback).toBe(false);
    expect(c.freeProviders).toEqual(['groq', 'gemini']);
    expect(
      llmConfigFromEnv({
        LLM_CHAIN: 'groq:m',
        LLM_MAX_OUTPUT_TOKENS: '777',
        LLM_ALLOW_FALLBACK: 'true',
      }),
    ).toMatchObject({ maxOutputTokens: 777, allowFallback: true });
    for (const v of ['0', '-1', '1.5', 'x'])
      expect(() => llmConfigFromEnv({ LLM_CHAIN: 'groq:m', LLM_MAX_OUTPUT_TOKENS: v })).toThrow(
        /LLM_MAX_OUTPUT_TOKENS/,
      );
    expect(() => llmConfigFromEnv({})).toThrow(/LLM_CHAIN/);
  });
  it('a model whose key is missing fails with the variable name, never with a key', () => {
    expect(() =>
      llmConfigFromEnv({ LLM_CHAIN: 'groq:m' }).model!({ provider: 'groq', model: 'm' }),
    ).toThrow(/GROQ_API_KEY is not set/);
  });
});

describe('the record of one call (P0-50)', () => {
  it('has provider, model, tokens incl. reasoning and cached, latency, retries, fallbacks, list and billed cost', async () => {
    const { llm, records } = setup(
      { a: [answer('hi', usage(1000, 500, { cached: 200, reasoning: 120 }))], b: none, c: none },
      ['a'],
    );
    const { result, record } = await llm.generate(ask);
    expect(result.text).toBe('hi');
    expect(records).toEqual([record]);
    expect(record).toMatchObject({
      ok: true,
      provider: 'groq',
      model: 'openai/gpt-oss-120b',
      finish_reason: 'stop',
      input_tokens: 1000,
      output_tokens: 500,
      reasoning_tokens: 120,
      cached_tokens: 200,
      attempts: 1,
      retries: 0,
      fallback_events: [],
      contaminated: false,
      max_output_tokens: 1234,
      pricing_version: PRICING.version,
      pricing_missing: false,
      error_class: null,
    });
    expect(record.latency_ms).toBeGreaterThan(0);
    expect(record.cost_list_inr).toBeGreaterThan(0); // a free tier still has a list price: the number is not zero
    expect(record.cost_billed_inr).toBe(record.cost_list_inr); // no free provider declared => billed = list
  });
  it('a free-tier provider bills 0 but keeps its list cost', async () => {
    const { llm } = setup({ a: [answer('x', usage(2000, 1000))], b: none, c: none }, ['a'], {
      freeProviders: ['groq'],
    });
    const { record } = await llm.generate(ask);
    expect(record.cost_billed_inr).toBe(0);
    expect(record.cost_list_inr).toBeGreaterThan(0);
  });
  it('max_tokens is always set explicitly, and a caller cannot override it', async () => {
    const { llm, models } = setup({ a: [answer('x')], b: none, c: none }, ['a']);
    await llm.generate({ ...ask, maxOutputTokens: 999_999 } as never);
    expect(models.a.doGenerateCalls[0]!.maxOutputTokens).toBe(1234);
    expect(() => createLlm({ chain: [ENTRIES.a], maxOutputTokens: undefined as never })).toThrow(
      /maxOutputTokens/,
    );
    expect(() => createLlm({ chain: [ENTRIES.a], maxOutputTokens: 0 })).toThrow(/maxOutputTokens/);
  });
  it('an unknown model has no price: cost is null and flagged, never 0', async () => {
    const { llm } = setup({ a: [answer('x')], b: none, c: none }, ['a'], {
      pricing: { ...PRICING, models: {} },
    });
    const { record } = await llm.generate(ask);
    expect(record).toMatchObject({
      cost_list_inr: null,
      cost_billed_inr: null,
      pricing_missing: true,
    });
  });
});

describe('retry and fallback', () => {
  it('429 is retried with backoff, then the chain moves on; the record keeps the evidence (P0-51)', async () => {
    const { llm, models, sleeps } = setup(
      { a: [http(429)], b: [answer('from b', usage(10, 5))], c: none },
      ['a', 'b'],
    );
    const { result, record } = await llm.generate(ask);
    expect(result.text).toBe('from b');
    expect(models.a.doGenerateCalls).toHaveLength(3); // 1 + 2 retries
    expect(sleeps).toEqual([500, 1000]);
    expect(record).toMatchObject({
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      attempts: 4,
      retries: 2,
      contaminated: true,
    });
    expect(record.fallback_events).toEqual([
      {
        provider: 'groq',
        model: 'openai/gpt-oss-120b',
        reason: 'rate_limit',
        status: 429,
        attempts: 3,
      },
    ]);
    expect(isContaminated([record])).toBe(true);
  });
  it('allowFallback keeps the events but the run is not contaminated', async () => {
    const { llm } = setup({ a: [http(503)], b: [answer('b')], c: none }, ['a', 'b'], {
      allowFallback: true,
    });
    const { record } = await llm.generate(ask);
    expect(record.fallback_events).toHaveLength(1);
    expect(record.fallback_events[0]!.reason).toBe('unavailable');
    expect(record.contaminated).toBe(false);
  });
  it('a transient failure that clears is a retry, not a fallback', async () => {
    const { llm, models, sleeps } = setup(
      { a: [http(503), timeout(), answer('ok')], b: none, c: none },
      ['a', 'b'],
    );
    const { record } = await llm.generate(ask);
    expect(record).toMatchObject({
      provider: 'groq',
      attempts: 3,
      retries: 2,
      fallback_events: [],
      contaminated: false,
    });
    expect(models.b.doGenerateCalls).toHaveLength(0);
    expect(sleeps).toHaveLength(2);
  });
  it('honours Retry-After (capped)', async () => {
    const { llm, sleeps } = setup(
      { a: [http(429, { 'retry-after': '3' }), answer('ok')], b: none, c: none },
      ['a'],
      { retryMaxMs: 8000 },
    );
    await llm.generate(ask);
    expect(sleeps).toEqual([3000]);
    const capped = setup(
      { a: [http(429, { 'retry-after': '600' }), answer('ok')], b: none, c: none },
      ['a'],
      { retryMaxMs: 8000 },
    );
    await capped.llm.generate(ask);
    expect(capped.sleeps).toEqual([8000]);
  });
  it('a timeout is retried and then falls back', async () => {
    const { llm, models } = setup({ a: [timeout()], b: [answer('b')], c: none }, ['a', 'b'], {
      maxRetries: 1,
    });
    const { record } = await llm.generate(ask);
    expect(models.a.doGenerateCalls).toHaveLength(2);
    expect(record.fallback_events[0]).toMatchObject({ reason: 'timeout', attempts: 2 });
  });
  it('402 falls back at once, with no retry', async () => {
    const { llm, models, sleeps } = setup({ a: [http(402)], b: [answer('b')], c: none }, [
      'a',
      'b',
    ]);
    const { record } = await llm.generate(ask);
    expect(models.a.doGenerateCalls).toHaveLength(1);
    expect(sleeps).toEqual([]);
    expect(record.fallback_events[0]).toMatchObject({
      reason: 'payment_required',
      status: 402,
      attempts: 1,
    });
  });
  it('finish_reason=length falls back to the next model', async () => {
    const { llm } = setup(
      { a: [answer('cut', usage(10, 1234), 'length')], b: [answer('whole')], c: none },
      ['a', 'b'],
    );
    const { result, record } = await llm.generate(ask);
    expect(result.text).toBe('whole');
    expect(record.fallback_events[0]).toMatchObject({ provider: 'groq', reason: 'length' });
  });
  it.each([401, 403])(
    'HTTP %i is an auth error: no retry, no fallback, the next model is never built',
    async (status) => {
      const { llm, models, built, records } = setup(
        { a: [http(status)], b: [answer('b')], c: none },
        ['c', 'a', 'b'],
      );
      // c (sarvam) first: a Sarvam 403 must not silently fall through to a free tier
      models.c.doGenerate = async () => {
        throw http(status);
      };
      const err = await llm.generate(ask).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(LlmAuthError);
      expect((err as LlmAuthError).status).toBe(status);
      expect(built).toEqual(['sarvam:sarvam-105b']);
      expect(models.a.doGenerateCalls).toHaveLength(0);
      expect(records.at(-1)).toMatchObject({
        ok: false,
        error_class: 'LlmAuthError',
        provider: 'sarvam',
      });
    },
  );
  it('anything outside the closed list (400, 500, 502) is surfaced, not retried, not replaced, and leaks nothing', async () => {
    for (const status of [400, 500, 502, 504]) {
      const { llm, models } = setup({ a: [http(status)], b: [answer('b')], c: none }, ['a', 'b']);
      const err = await llm.generate(ask).catch((e: unknown) => e);
      expect(err, String(status)).toBeInstanceOf(LlmCallError);
      expect((err as Error).message).not.toContain('sk-do-not-leak');
      expect(models.a.doGenerateCalls).toHaveLength(1);
      expect(models.b.doGenerateCalls).toHaveLength(0);
    }
  });
  it('no implicit fallback: a one-model chain just fails, and no other model is built', async () => {
    const { llm, built, records } = setup({ a: [http(429)], b: [answer('b')], c: [answer('c')] }, [
      'a',
    ]);
    const err = await llm.generate(ask).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmChainExhausted);
    expect(built).toEqual(['groq:openai/gpt-oss-120b']);
    expect(records.at(-1)).toMatchObject({
      ok: false,
      error_class: 'LlmChainExhausted',
      retries: 2,
    });
  });
  it('the whole chain failing is one explicit error listing every reason; length on the last model also counts', async () => {
    const { llm } = setup({ a: [http(429)], b: [answer('cut', usage(1, 1), 'length')], c: none }, [
      'a',
      'b',
    ]);
    const err = (await llm.generate(ask).catch((e: unknown) => e)) as LlmChainExhausted;
    expect(err).toBeInstanceOf(LlmChainExhausted);
    expect(err.events.map((e) => e.reason)).toEqual(['rate_limit', 'length']);
  });
});

describe('streaming', () => {
  const stream = (parts: unknown[]) => ({
    stream: new ReadableStream({
      start(c) {
        for (const p of parts) c.enqueue(p);
        c.close();
      },
    }),
  });
  const okParts = (text: string, u = usage(30, 7)) => [
    { type: 'stream-start', warnings: [] },
    { type: 'text-start', id: '1' },
    { type: 'text-delta', id: '1', delta: text },
    { type: 'text-end', id: '1' },
    { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: u },
  ];
  const streamModel = (variants: ('ok' | Error)[]) => {
    let i = 0;
    return new MockLanguageModelV4({
      doStream: (async () => {
        const v = variants[Math.min(i++, variants.length - 1)]!;
        if (v instanceof Error) throw v;
        return stream(okParts('streamed'));
      }) as never,
    });
  };
  it('streams, and the record settles with usage when the stream is done', async () => {
    const records: CallRecord[] = [];
    const llm = createLlm({
      chain: [ENTRIES.a],
      maxOutputTokens: 50,
      model: () => streamModel(['ok']),
      onRecord: (r) => records.push(r),
    });
    const { result, record } = await llm.stream(ask);
    expect(await result.text).toBe('streamed');
    const r = await record;
    expect(r).toMatchObject({
      ok: true,
      input_tokens: 30,
      output_tokens: 7,
      max_output_tokens: 50,
      fallback_events: [],
    });
    expect(records).toEqual([r]);
  });
  it('a model that fails before its first part is replaced by the next one', async () => {
    const llm = createLlm({
      chain: [ENTRIES.a, ENTRIES.b],
      maxOutputTokens: 50,
      maxRetries: 0,
      model: (e) => streamModel(e.provider === 'groq' ? [http(503)] : ['ok']),
    });
    const { result, record } = await llm.stream(ask);
    expect(await result.text).toBe('streamed');
    const r = await record;
    expect(r.provider).toBe('gemini');
    expect(r.fallback_events[0]).toMatchObject({ provider: 'groq', reason: 'unavailable' });
  });
  it('an auth error on a stream is surfaced', async () => {
    const llm = createLlm({
      chain: [ENTRIES.c, ENTRIES.a],
      maxOutputTokens: 50,
      model: () => streamModel([http(403)]),
    });
    await expect(llm.stream(ask)).rejects.toBeInstanceOf(LlmAuthError);
  });
});

describe('list-price cost', () => {
  const table: PricingTable = {
    version: 't',
    usd_inr: { rate: 80 },
    models: {
      'p:usd': { currency: 'USD', input: 1, cached_input: 0.1, output: 4, verified: true },
      'p:inr': { currency: 'INR', input: 10, cached_input: null, output: 25, verified: true },
    },
  };
  it('input minus cached at the input rate, cached at the cached rate, output (reasoning included) at the output rate', () => {
    // USD: (600k*1 + 400k*0.1 + 500k*4)/1e6 = 2.64 USD = 211.2 INR
    expect(
      costListInr('p', 'usd', { input: 1_000_000, cached: 400_000, output: 500_000 }, table),
    ).toBeCloseTo(211.2, 6);
    // INR without a cached price: cached bills at the input rate: (1M*10 + 1M*25)/1e6 = 35
    expect(
      costListInr('p', 'inr', { input: 1_000_000, cached: 500_000, output: 1_000_000 }, table),
    ).toBeCloseTo(35, 6);
    expect(
      costListInr('p', 'usd', { input: 1_000_000, cached: 0, output: 0 }, table, 100),
    ).toBeCloseTo(100, 6); // rate override
  });
  it('is null, never 0, for an unknown model or unreported tokens', () => {
    expect(costListInr('p', 'nope', { input: 1, cached: 0, output: 1 }, table)).toBeNull();
    expect(costListInr('p', 'usd', { input: null, cached: null, output: 5 }, table)).toBeNull();
  });
  it('the shipped pricing.json is versioned, covers the three candidates, and says plainly that it is unverified', () => {
    expect(PRICING.version).toMatch(/^\d{4}-\d{2}-\d{2}\.\d+$/);
    for (const k of ['groq:openai/gpt-oss-120b', 'gemini:gemini-2.5-flash', 'sarvam:sarvam-105b']) {
      const p = PRICING.models[k]!;
      expect(p, k).toBeTruthy();
      expect(p.input).toBeGreaterThan(0);
      expect(p.output).toBeGreaterThan(0);
      expect(p.verified, `${k}: not confirmed against the provider's page`).toBe(false);
    }
  });
});

describe('on the wire (fetch stubbed: no network)', () => {
  const completion = {
    id: 'c1',
    object: 'chat.completion',
    created: 1,
    model: 'm',
    choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
    usage: {
      prompt_tokens: 1000,
      completion_tokens: 300,
      total_tokens: 1300,
      prompt_tokens_details: { cached_tokens: 250 },
      completion_tokens_details: { reasoning_tokens: 90 },
    },
  };
  async function viaFetch(env: Record<string, string>) {
    const seen: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] =
      [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      seen.push({
        url: String(url),
        headers: Object.fromEntries(new Headers(init?.headers).entries()),
        body: JSON.parse(String(init?.body)),
      });
      return new Response(JSON.stringify(completion), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      const llm = createLlm(llmConfigFromEnv(env));
      const { result, record } = await llm.generate({ prompt: 'ping' });
      return { seen: seen[0]!, result, record };
    } finally {
      globalThis.fetch = real;
    }
  }
  it('groq: bearer key, chat/completions, max_tokens set explicitly; cached and reasoning tokens reach the record', async () => {
    const { seen, result, record } = await viaFetch({
      LLM_CHAIN: 'groq:openai/gpt-oss-120b',
      GROQ_API_KEY: 'gsk_test_key_value',
      LLM_MAX_OUTPUT_TOKENS: '777',
    });
    expect(seen.url).toBe('https://api.groq.com/openai/v1/chat/completions');
    expect(seen.headers.authorization).toBe('Bearer gsk_test_key_value');
    expect(seen.body.model).toBe('openai/gpt-oss-120b');
    expect(seen.body.max_tokens).toBe(777);
    expect(result.text).toBe('pong');
    expect(record).toMatchObject({
      input_tokens: 1000,
      output_tokens: 300,
      cached_tokens: 250,
      reasoning_tokens: 90,
      max_output_tokens: 777,
    });
    expect(record.cost_list_inr).toBeGreaterThan(0);
    expect(JSON.stringify(record)).not.toContain('gsk_test_key_value'); // the record never carries a key
  });
  it('sarvam: the key goes in api-subscription-key, not as a bearer token', async () => {
    const { seen } = await viaFetch({
      LLM_CHAIN: 'sarvam:sarvam-105b',
      SARVAM_API_KEY: 'sarvam_test_key',
    });
    expect(seen.url).toBe('https://api.sarvam.ai/v1/chat/completions');
    expect(seen.headers['api-subscription-key']).toBe('sarvam_test_key');
    expect(seen.headers.authorization).toBeUndefined();
    expect(seen.body.max_tokens).toBe(4096); // LLM_MAX_OUTPUT_TOKENS default
  });
  it('gemini: its OpenAI-compatible endpoint', async () => {
    const { seen } = await viaFetch({
      LLM_CHAIN: 'gemini:gemini-2.5-flash',
      GEMINI_API_KEY: 'gem_key',
    });
    expect(seen.url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    );
    expect(seen.headers.authorization).toBe('Bearer gem_key');
  });
});
