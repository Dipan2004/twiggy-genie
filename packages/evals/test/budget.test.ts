/** T14 per-request budget protection: stubbed fetch, no network, no real key. */
import { createLlm, costListInr } from '@twiggy/llm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { budgetedFetch, BudgetStop, inputTokensUpper, Ledger } from '../src/budget.ts';
import { runCandidate } from '../src/providerBench.ts';

const entry = { provider: 'sarvam-v2', model: 'sarvam-105b' };
const price = (i: number, o: number) =>
  costListInr(entry.provider, entry.model, { input: i, cached: 0, output: o });
const completion = (
  usage = { prompt_tokens: 1000, completion_tokens: 300, total_tokens: 1300 },
) => ({
  id: 'c',
  object: 'chat.completion',
  created: 1,
  model: 'm',
  choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
  usage,
});
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });

describe('Ledger', () => {
  it('reserves worst case, then swaps it for the actual cost when the call finishes', () => {
    const l = new Ledger(1);
    l.reserve(0.4);
    l.reserve(0.3);
    expect(l.committed).toBeCloseTo(0.7);
    l.settle({ ok: true, cost_list_inr: 0.05 });
    expect(l.charged).toBeCloseTo(0.05);
    expect(l.reserved).toBe(0);
  });
  it('refuses a request whose worst case would pass the limit, before it is added, and says why', () => {
    const l = new Ledger(1);
    l.reserve(0.6);
    expect(() => l.reserve(0.41)).toThrow(BudgetStop);
    expect(l.committed).toBeCloseTo(0.6); // the refused request reserved nothing
    expect(l.stopped).toMatch(/could cost up to INR 0\.4100/);
    l.reserve(0.4); // exactly the limit is allowed
  });
  it('a failed call, or one that reported no usage, stays charged at its reserved worst case', () => {
    const f = new Ledger(10);
    f.reserve(0.5);
    f.settle({ ok: false, cost_list_inr: null });
    expect(f.charged).toBe(0.5);
    const u = new Ledger(10);
    u.reserve(0.5);
    u.settle({ ok: true, cost_list_inr: null });
    expect(u.charged).toBe(0.5);
  });
  it('an estimate that is not a finite non-negative number is refused', () => {
    for (const bad of [Number.NaN, Infinity, -1])
      expect(() => new Ledger(1).reserve(bad)).toThrow(BudgetStop);
  });
});

describe('budgetedFetch', () => {
  it('sizes the reservation from the body and the output ceiling (the larger of the body max_tokens and the configured one)', async () => {
    const l = new Ledger(100);
    const seen: number[][] = [];
    const f = budgetedFetch(
      (async () => json({})) as unknown as typeof fetch,
      l,
      (i, o) => (seen.push([i, o]), 1),
      1000,
    );
    await f('https://x', {
      method: 'POST',
      body: JSON.stringify({ max_tokens: 4096, pad: 'x'.repeat(300) }),
    });
    await f('https://x', { method: 'POST', body: JSON.stringify({ max_tokens: 10 }) });
    await f('https://x', { method: 'POST', body: 'not json' });
    expect(seen[0]![1]).toBe(4096);
    expect(seen[0]![0]).toBeGreaterThanOrEqual(100); // 300+ chars at 3 chars/token
    expect(seen[1]![1]).toBe(1000);
    expect(seen[2]![1]).toBe(1000);
    expect(l.reserved).toBe(3);
  });
  it('does NOT send a request that could pass the budget, or one with no price', async () => {
    let sent = 0;
    const real = (async () => (sent++, json({}))) as unknown as typeof fetch;
    const l = new Ledger(1);
    await expect(
      budgetedFetch(real, l, () => 1.5, 10)('https://x', { method: 'POST', body: '{}' }),
    ).rejects.toThrow(BudgetStop);
    expect(sent).toBe(0);
    const u = new Ledger(1);
    await expect(
      budgetedFetch(real, u, () => null, 10)('https://x', { method: 'POST', body: '{}' }),
    ).rejects.toThrow(/no price/);
    expect(sent).toBe(0);
    expect(u.stopped).toMatch(/no price/);
  });
});

describe('a run through the adapter with the budget in front of fetch', () => {
  const realFetch = globalThis.fetch;
  const key = process.env.SARVAM_API_KEY;
  let sent: number;
  beforeEach(() => {
    sent = 0;
    process.env.SARVAM_API_KEY = 'test-key-not-real';
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    if (key === undefined) delete process.env.SARVAM_API_KEY;
    else process.env.SARVAM_API_KEY = key;
  });
  const run = (respond: () => Response, maxInr: number, p: typeof price = price, ent = entry) => {
    const ledger = new Ledger(maxInr);
    globalThis.fetch = budgetedFetch(
      (async () => (sent++, respond())) as unknown as typeof fetch,
      ledger,
      p,
      4096,
    );
    return runCandidate(ent, {
      repeats: 1,
      maxInr,
      maxTurns: 100,
      ledger,
      makeLlm: (e, onRecord) =>
        createLlm({
          chain: [e],
          maxOutputTokens: 4096,
          maxRetries: 0,
          allowFallback: false,
          onRecord,
        }),
    });
  };

  it('stops BEFORE a request that could exceed the budget even though the actual spend so far is far below it', async () => {
    const c = await run(() => json(completion()), 0.4);
    expect(c.status).toBe('over_budget');
    expect(c.note).toMatch(/stopped before sending/);
    expect(c.turns).toBeGreaterThan(0);
    expect(sent).toBe(c.turns); // one request per turn here, and none was sent after the refusal
    expect(c.cost_list_inr).not.toBeNull();
    expect(c.cost_list_inr!).toBeLessThan(0.4 - 0.1); // the money actually spent would have allowed more: the reservation stopped it // really spent little: the stop came from the worst-case reservation
    expect(c.budget_used_inr).toBeLessThanOrEqual(0.4);
    expect(c.gates.find((g) => g.n === 1)?.pass).toBe(true);
  });
  it('a budget too small for even the first request sends nothing', async () => {
    const c = await run(() => json(completion()), 0.001);
    expect(c).toMatchObject({ status: 'over_budget', turns: 0 });
    expect(sent).toBe(0);
  });
  it('a failed request is charged its reserved worst case, and a 429 is NOT retried', async () => {
    const c = await run(() => json({ error: { message: 'slow down' } }, 429), 50);
    expect(c.status).toBe('error');
    expect(sent).toBe(1); // no automatic retry
    expect(c.retries).toBe(0);
    expect(c.cost_list_inr).toBeNull(); // no usage was reported
    expect(c.budget_used_inr).toBeGreaterThan(0.05); // ~4096 output tokens at INR 25/M plus the input estimate
  });
  it('a model with no price is stopped before any request', async () => {
    const c = await run(
      () => json(completion()),
      50,
      () => null,
      { provider: 'sarvam-v2', model: 'unpriced' },
    );
    expect(c.status).toBe('over_budget');
    expect(c.note).toMatch(/no price/);
    expect(sent).toBe(0);
  });
  it('a response with no usage keeps its reservation and stops the run (cost unknown)', async () => {
    const c = await run(() => json({ ...completion(), usage: undefined }), 50);
    expect(c.status).toBe('over_budget');
    expect(c.budget_used_inr).toBeGreaterThan(0.05);
    expect(sent).toBe(1);
  });
  it('every scripted turn completed but the budget refused the stream check: the run is incomplete, never "ran"', async () => {
    const ledger = new Ledger(50);
    const inner = budgetedFetch(
      (async () => (sent++, json(completion()))) as unknown as typeof fetch,
      ledger,
      price,
      4096,
    );
    globalThis.fetch = (async (u: string | URL | Request, init?: RequestInit) => {
      if (String(init?.body).includes('"stream":true')) {
        ledger.stopped = 'budget used up';
        throw new BudgetStop(ledger.stopped);
      }
      return inner(u, init);
    }) as typeof fetch;
    const c = await runCandidate(entry, {
      repeats: 1,
      maxInr: 50,
      maxTurns: 100,
      ledger,
      makeLlm: (e, onRecord) =>
        createLlm({
          chain: [e],
          maxOutputTokens: 4096,
          maxRetries: 0,
          allowFallback: false,
          onRecord,
        }),
    });
    expect(c.turns).toBe(29);
    expect(c.status).toBe('over_budget');
    expect(c.note).toMatch(/stream check/);
  });
});

describe('input estimate: a byte-based upper bound, not a token count', () => {
  const bodies = {
    ascii: JSON.stringify({ m: 'paneer tikka '.repeat(500) }),
    devanagari: JSON.stringify({ m: 'पनीर टिक्का '.repeat(500) }),
    emoji: JSON.stringify({ m: '🍛🌶️'.repeat(800) }),
    cjk: JSON.stringify({ m: '咖喱鸡饭'.repeat(800) }),
    // JSON with no spaces and a lot of structure: braces, quotes and escapes tokenise badly
    jsonHeavy: JSON.stringify({
      t: Array.from({ length: 400 }, (_, i) => ({ a: [i, { b: `"\\${i}"` }] })),
    }),
    escapedUnicode: JSON.stringify({ m: 'é\u0000\u001f"\\'.repeat(1000) }).replace(
      /[^\x20-\x7e]/g,
      (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
    ),
  };
  for (const [name, body] of Object.entries(bodies))
    it(`${name}: never below the UTF-8 byte length (a token covers at least one byte), plus a margin`, () => {
      const bytes = Buffer.byteLength(body, 'utf8');
      expect(inputTokensUpper(bytes)).toBeGreaterThanOrEqual(bytes * 1.25);
      expect(inputTokensUpper(bytes)).toBeGreaterThanOrEqual(bytes + 256);
    });
  it('counts bytes, not characters: 3-byte and 4-byte characters raise the bound', async () => {
    const seen: number[] = [];
    const f = budgetedFetch(
      (async () => json({})) as unknown as typeof fetch,
      new Ledger(1e9),
      (i) => (seen.push(i), 1),
      1,
    );
    await f('https://x', { method: 'POST', body: 'a'.repeat(900) });
    await f('https://x', { method: 'POST', body: 'अ'.repeat(300) }); // 300 chars, 900 bytes
    await f('https://x', { method: 'POST', body: '🍛'.repeat(225) }); // 225 chars, 900 bytes
    expect(seen[0]).toBe(seen[1]);
    expect(seen[1]).toBe(seen[2]);
    expect(seen[0]).toBe(inputTokensUpper(900));
  });
  it('is several times the ~4 bytes/token that the live Groq run measured (1.29k tokens for ~5.4 kB)', () => {
    expect(inputTokensUpper(5400) / 1290).toBeGreaterThan(4);
  });
  it('a body whose size cannot be known (a stream or a Request) is refused, nothing is sent', async () => {
    let sent = 0;
    const l = new Ledger(1e9);
    const f = budgetedFetch(
      (async () => (sent++, json({}))) as unknown as typeof fetch,
      l,
      () => 1,
      1,
    );
    await expect(
      f('https://x', { method: 'POST', body: new ReadableStream() as unknown as BodyInit }),
    ).rejects.toThrow(/cannot be bounded/);
    await expect(f(new Request('https://x', { method: 'POST', body: '{}' }))).rejects.toThrow(
      BudgetStop,
    );
    expect(sent).toBe(0);
    expect(l.openCount).toBe(0);
  });
  it('bytes bodies are sized by their byte length', async () => {
    const seen: number[] = [];
    const f = budgetedFetch(
      (async () => json({})) as unknown as typeof fetch,
      new Ledger(1e9),
      (i) => (seen.push(i), 1),
      1,
    );
    await f('https://x', { method: 'POST', body: new Uint8Array(1000) });
    expect(seen[0]).toBe(inputTokensUpper(1000));
  });
});

describe('ledger accounting', () => {
  it('a record settles exactly once, even if it is reported twice', () => {
    const l = new Ledger(10);
    const rec = { ok: true, cost_list_inr: 0.2 };
    l.reserve(1);
    l.settle(rec);
    l.settle(rec);
    expect(l.charged).toBeCloseTo(0.2);
  });
  it('overlapping requests: the second is refused while the first has no response, and reservations add up so one balance is never spent twice', async () => {
    let release!: () => void;
    let sent = 0;
    const real = (async () => {
      if (sent++ === 0) await new Promise<void>((r) => (release = r));
      return json({});
    }) as unknown as typeof fetch;
    const l = new Ledger(10);
    const f = budgetedFetch(real, l, () => 4, 1);
    const first = f('https://x', { method: 'POST', body: '{}' });
    await expect(f('https://x', { method: 'POST', body: '{}' })).rejects.toThrow(/overlapping/);
    expect(sent).toBe(1);
    expect(l.reserved).toBe(4); // only the first holds money
    release();
    await first;
    await f('https://x', { method: 'POST', body: '{}' }); // sequential again: allowed
    expect(sent).toBe(2);
    expect(l.reserved).toBe(8);
  });
  it('sequential reservations inside one call add up until the record settles them', async () => {
    const l = new Ledger(10);
    const f = budgetedFetch((async () => json({})) as unknown as typeof fetch, l, () => 4, 1);
    await f('https://x', { method: 'POST', body: '{}' });
    await f('https://x', { method: 'POST', body: '{}' });
    expect(l.committed).toBe(8);
    await expect(f('https://x', { method: 'POST', body: '{}' })).rejects.toThrow(BudgetStop); // 12 > 10
    expect(l.committed).toBe(8);
  });
  it('a request that never answers (fetch rejects) keeps its reservation, and an interrupted stream with no record does too', async () => {
    const l = new Ledger(10);
    const f = budgetedFetch(
      (async () => Promise.reject(new Error('socket hang up'))) as unknown as typeof fetch,
      l,
      () => 3,
      1,
    );
    await expect(f('https://x', { method: 'POST', body: '{}' })).rejects.toThrow(/hang up/);
    expect(l.reserved).toBe(3);
    await expect(f('https://x', { method: 'POST', body: '{}' })).rejects.toThrow(/hang up/); // not overlapping: the first failed
    expect(l.committed).toBe(6);
  });
});

describe('end to end: many steps, failures, interrupted streams and exact exhaustion', () => {
  const realFetch = globalThis.fetch;
  const key = process.env.SARVAM_API_KEY;
  beforeEach(() => {
    process.env.SARVAM_API_KEY = 'test-key-not-real';
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    if (key === undefined) delete process.env.SARVAM_API_KEY;
    else process.env.SARVAM_API_KEY = key;
  });
  const toolCall = (n: number) => ({
    ...completion(),
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: `call_${n}`, type: 'function', function: { name: 'view_cart', arguments: '{}' } },
          ],
        },
        finish_reason: 'tool_calls',
      },
    ],
  });
  /** a complete streamed answer with a usage chunk, as an OpenAI-compatible server sends it */
  const sse = () => {
    const chunk = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;
    const base = { id: 's', object: 'chat.completion.chunk', created: 1, model: 'm' };
    return new Response(
      chunk({
        ...base,
        choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }],
      }) +
        chunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) +
        chunk({
          ...base,
          choices: [],
          usage: { prompt_tokens: 1000, completion_tokens: 300, total_tokens: 1300 },
        }) +
        'data: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    );
  };
  /** installs budget -> stub; returns what the stub saw. Streamed requests get a complete stream unless `ownStreams` */
  function harness(
    respond: (ctx: {
      body: string;
      n: number;
      open: number;
      users: number;
      stepInTurn: number;
    }) => Response,
    maxInr: number,
    ownStreams = false,
  ) {
    const ledger = new Ledger(maxInr);
    const seen = {
      bodies: [] as string[],
      open: [] as number[],
      inputs: [] as number[],
      outs: [] as number[],
    };
    let step = 0;
    globalThis.fetch = budgetedFetch(
      (async (_u: unknown, init?: RequestInit) => {
        const body = String(init?.body);
        const msgs = (JSON.parse(body) as { messages: { role: string }[] }).messages;
        const users = msgs.filter((m) => m.role === 'user').length;
        // a new turn starts when the last message is the user's; otherwise this is another step of the same turn
        const stepInTurn = (step = msgs.at(-1)!.role === 'user' ? 1 : step + 1);
        seen.bodies.push(body);
        seen.open.push(ledger.openCount);
        if (!ownStreams && body.includes('"stream":true')) return sse();
        return respond({ body, n: seen.bodies.length, open: ledger.openCount, users, stepInTurn });
      }) as unknown as typeof fetch,
      ledger,
      (i, o) => (seen.inputs.push(i), seen.outs.push(o), price(i, o)),
      4096,
    );
    const run = (repeats = 1) =>
      runCandidate(entry, {
        repeats,
        maxInr,
        maxTurns: 1000,
        ledger,
        makeLlm: (e, onRecord) =>
          createLlm({
            chain: [e],
            maxOutputTokens: 4096,
            maxRetries: 0,
            allowFallback: false,
            onRecord,
          }),
      });
    return { ledger, seen, run };
  }

  it('three sequential model steps in every turn: each reserves before it is sent, all are held until the turn settles, and the total is the actual cost, not the reservations', async () => {
    const h = harness(({ n, stepInTurn }) => json(stepInTurn < 3 ? toolCall(n) : completion()), 50);
    const c = await h.run();
    expect(c.status).toBe('ran');
    expect(c.turns).toBe(29);
    expect(h.seen.bodies.length).toBe(29 * 3 + 1); // + the stream check (it also answers with text)
    // the reservation count seen by the n-th request of a turn is 1, 2, 3 (this request included): nothing was released early
    expect(h.seen.open.slice(0, 6)).toEqual([1, 2, 3, 1, 2, 3]);
    // actual: 3 steps x (1000 in, 300 out) at INR 10 / 25 per 1M per turn
    const perCall = (1000 * 10 + 300 * 25) / 1e6;
    expect(c.cost_list_inr).toBeCloseTo((29 * 3 + 1) * perCall, 6);
    expect(c.budget_used_inr).toBeCloseTo((29 * 3 + 1) * perCall, 6); // nothing left reserved after a clean run
    expect(h.ledger.openCount).toBe(0);
  });
  it('growing history and large tool schemas: every reservation covers the whole serialized body in UTF-8 bytes', async () => {
    const h = harness(({ n, stepInTurn }) => json(stepInTurn < 2 ? toolCall(n) : completion()), 50);
    await h.run();
    expect(h.seen.inputs.length).toBe(h.seen.bodies.length);
    h.seen.bodies.forEach((b, i) => {
      expect(h.seen.inputs[i]!).toBeGreaterThanOrEqual(Buffer.byteLength(b, 'utf8') * 1.25);
      expect(h.seen.outs[i]!).toBe(4096);
    });
    expect(Buffer.byteLength(h.seen.bodies[0]!, 'utf8')).toBeGreaterThan(4000); // the 8 tool schemas are in the body
    const lastOfScenario = h.seen.bodies.findIndex((b) => b.includes('"role":"user"')) >= 0;
    expect(lastOfScenario).toBe(true);
    // history grows within a scenario: the 2nd turn's first request is larger than the 1st turn's first request
    const firstSizes = h.seen.bodies.filter((_, i) => h.seen.open[i] === 1).map((b) => b.length);
    expect(firstSizes[1]!).toBeGreaterThan(firstSizes[0]!);
  });
  it('a failure in the third step keeps ALL THREE reservations (the first two steps cost money too, but their usage was lost)', async () => {
    const h = harness(
      ({ n, stepInTurn }) =>
        stepInTurn < 3 ? json(toolCall(n)) : json({ error: { message: 'boom' } }, 500),
      50,
    );
    const c = await h.run();
    expect(c.status).toBe('error');
    expect(c.cost_list_inr).toBeNull();
    const reserved3 = h.seen.inputs.slice(0, 3).reduce((s, i) => s + price(i, 4096)!, 0);
    expect(c.budget_used_inr).toBeCloseTo(reserved3, 8);
  });
  it('an interrupted stream (the body errors mid-way) is not charged as free: its reservation stays', async () => {
    const h = harness(
      ({ body, n, stepInTurn }) => {
        if (body.includes('"stream":true')) {
          const enc = new TextEncoder();
          let sent = false;
          return new Response(
            new ReadableStream({
              pull(ctrl) {
                if (!sent) {
                  sent = true;
                  ctrl.enqueue(
                    enc.encode(
                      'data: {"id":"s","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":"par"}}]}\n\n',
                    ),
                  );
                } else ctrl.error(new Error('connection reset'));
              },
            }),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          );
        }
        return json(stepInTurn < 2 ? toolCall(n) : completion());
      },
      50,
      true,
    );
    const c = await h.run();
    expect(c.gates.find((g) => g.n === 4)?.pass).toBe(false);
    const scripted = 29 * 2 * ((1000 * 10 + 300 * 25) / 1e6);
    const streamReservation = price(h.seen.inputs.at(-1)!, 4096)!;
    expect(c.budget_used_inr).toBeGreaterThanOrEqual(scripted + streamReservation * 0.99);
  });
  it('exhaustion exactly before a request: one paisa too little sends nothing, exactly enough sends it, and the next is refused', async () => {
    const probe = harness(() => json(completion()), 50);
    await probe.run();
    const r1 = price(probe.seen.inputs[0]!, 4096)!;
    const tooLittle = harness(() => json(completion()), r1 - 1e-9);
    expect((await tooLittle.run()).turns).toBe(0);
    expect(tooLittle.seen.bodies.length).toBe(0);
    const enough = harness(() => json(completion()), r1 + 1e-9);
    const c = await enough.run();
    expect(enough.seen.bodies.length).toBe(1);
    expect(c).toMatchObject({ status: 'over_budget', turns: 1 });
    expect(c.budget_used_inr).toBeLessThanOrEqual(r1 + 1e-9);
  });
  it('a refused request leaves the ledger consistent: nothing reserved, nothing double-charged', async () => {
    const h = harness(() => json(completion()), 0.5);
    const c = await h.run();
    expect(c.status).toBe('over_budget');
    expect(h.ledger.openCount).toBe(0);
    expect(h.ledger.charged).toBeCloseTo(c.cost_list_inr!, 8);
  });
});
