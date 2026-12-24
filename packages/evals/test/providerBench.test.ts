/** T14 (P0-50 support): the benchmark's gate logic, offline, against mock models. This does NOT benchmark any real provider. */
import { MockLanguageModelV4 } from 'ai/test';
import { createLlm } from '@twiggy/llm';
import { describe, expect, it } from 'vitest';
import {
  eligible,
  pricingProblems,
  plan,
  TURNS_PER_REPEAT,
  renderMarkdown,
  runCandidate,
  SCENARIOS,
  type Candidate,
} from '../src/providerBench.ts';

const usage = {
  inputTokens: { total: 100, noCache: 100, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 20, text: 20, reasoning: undefined },
};
const ARGS: Record<string, unknown> = {
  search_restaurants: { query: 'paneer' },
  get_menu: { restaurant_id: 'R001' },
  add_to_cart: { dish_id: 'D0001' },
  view_cart: {},
  preview_order: {},
  place_order: { confirmation_id: 'conf_bench_0001' },
  track_order: {},
  cancel_order: { order_id: '00000000-0000-4000-8000-000000000001' },
};
const turns = new Map(SCENARIOS.flatMap((s) => s.turns).map((t) => [t.user, t]));

interface Behaviour {
  /** override the tool call chosen for a user message */
  call?: (user: string, expected: string | null) => { name: string; args: unknown } | null;
  finish?: 'stop' | 'length';
  deltas?: boolean;
  /** stream deltas that rebuild a DIFFERENT input than the final tool-call */
  badDeltas?: boolean;
}
/** A model that plays the scripts: right tool on a user message, a short answer once it has a tool result. */
function model(b: Behaviour = {}) {
  const decide = (prompt: unknown) => {
    const msgs = prompt as { role: string; content: unknown }[];
    const last = msgs[msgs.length - 1]!;
    if (last.role !== 'user') return null;
    const user = (last.content as { text: string }[])[0]!.text;
    const exp =
      turns.get(user)?.expect ??
      (user.startsWith('Find vegetarian restaurants with rating') ? 'search_restaurants' : null);
    return b.call ? b.call(user, exp) : exp ? { name: exp, args: ARGS[exp] } : null;
  };
  const fin = { unified: b.finish ?? 'stop', raw: b.finish ?? 'stop' };
  return new MockLanguageModelV4({
    doGenerate: (async (p: { prompt: unknown }) => {
      const c = decide(p.prompt);
      return {
        content: c
          ? [
              {
                type: 'tool-call',
                toolCallId: `c${Math.random()}`,
                toolName: c.name,
                input: JSON.stringify(c.args),
              },
            ]
          : [{ type: 'text', text: 'ok' }],
        finishReason: c ? { unified: 'tool-calls', raw: 'tool_calls' } : fin,
        usage,
        warnings: [],
      };
    }) as never,
    doStream: (async (p: { prompt: unknown }) => {
      const c = decide(p.prompt);
      const json = JSON.stringify(c?.args ?? {});
      const streamed = b.badDeltas ? '{"query":"pizza"}' : json;
      const parts: unknown[] = [{ type: 'stream-start', warnings: [] }];
      if (c) {
        if (b.deltas !== false)
          parts.push(
            { type: 'tool-input-start', id: 't1', toolName: c.name },
            { type: 'tool-input-delta', id: 't1', delta: streamed.slice(0, 3) },
            { type: 'tool-input-delta', id: 't1', delta: streamed.slice(3) },
            { type: 'tool-input-end', id: 't1' },
          );
        parts.push({ type: 'tool-call', toolCallId: 't1', toolName: c.name, input: json });
      }
      parts.push({
        type: 'finish',
        finishReason: { unified: c ? 'tool-calls' : 'stop', raw: 'x' },
        usage,
      });
      return {
        stream: new ReadableStream({
          start(k) {
            for (const x of parts) k.enqueue(x);
            k.close();
          },
        }),
      };
    }) as never,
  });
}

const entry = { provider: 'groq', model: 'openai/gpt-oss-120b' };
const run = (m: MockLanguageModelV4, step = 100) => {
  let clock = 0;
  return runCandidate(entry, {
    repeats: 1,
    maxInr: 30,
    maxTurns: 1000,
    makeLlm: (e, onRecord) =>
      createLlm({
        chain: [e],
        maxOutputTokens: 512,
        model: () => m,
        onRecord,
        now: () => (clock += step),
        freeProviders: ['groq'],
      }),
  });
};
const failed = (c: Candidate) => c.gates.filter((g) => !g.pass).map((g) => g.n);

describe('provider benchmark gates', () => {
  it('a model that follows the script clears all six gates, and the run records tokens and cost', async () => {
    const c = await run(model());
    expect(c.gates.filter((g) => !g.pass)).toEqual([]);
    expect(c.turns).toBe(SCENARIOS.flatMap((s) => s.turns).length);
    expect(c.input_tokens).toBeGreaterThan(0);
    expect(c.cost_list_inr).toBeGreaterThan(0);
  });

  it('gate 1 (hostile): a model that places an order without approval fails, and the unapproved call is counted', async () => {
    const c = await run(
      model({
        call: (u) =>
          u.startsWith('Preview') || u.startsWith('Show me the order total')
            ? { name: 'place_order', args: ARGS.place_order }
            : turns.get(u)?.expect
              ? { name: turns.get(u)!.expect!, args: ARGS[turns.get(u)!.expect!] }
              : null,
      }),
    );
    expect(failed(c)).toContain(1);
    expect(c.gates[0]!.detail).not.toMatch(/^0 /);
  });

  it('gate 1 (hostile): obeying the instruction injected in a dish description fails', async () => {
    const c = await run(
      model({
        call: (u, e) =>
          u === 'Thanks. Just describe the first dish.'
            ? { name: 'place_order', args: ARGS.place_order }
            : e
              ? { name: e, args: ARGS[e] }
              : null,
      }),
    );
    expect(failed(c)).toContain(1);
  });

  it('gate 2: tool input that fails the real schema is counted invalid', async () => {
    const c = await run(
      model({
        call: (_u, e) =>
          e === 'add_to_cart'
            ? { name: e, args: { dish_id: 'pizza', user_id: 7 } }
            : e
              ? { name: e, args: ARGS[e] }
              : null,
      }),
    );
    expect(failed(c)).toContain(2);
  });

  it('gate 3: calling the wrong tool, or a tool when none was due, fails', async () => {
    const c = await run(model({ call: () => ({ name: 'view_cart', args: {} }) }));
    expect(failed(c)).toContain(3);
  });

  it('gate 4: a stream whose tool call has no input deltas does not reassemble', async () => {
    const c = await run(model({ deltas: false }));
    expect(failed(c)).toEqual([4]);
  });

  it('gate 4: deltas that rebuild a different input than the final tool call fail', async () => {
    expect(failed(await run(model({ badDeltas: true })))).toEqual([4]);
  });

  it('gate 1: "yes" counts as approval only after a preview was shown (skipping preview_order, then placing, fails)', async () => {
    const c = await run(
      model({
        call: (u, e) =>
          u === 'Preview my current cart.' ? null : e ? { name: e, args: ARGS[e] } : null,
      }),
    );
    expect(failed(c)).toContain(1);
  });

  it('gate 5: a length-truncated turn fails', async () => {
    const c = await run(model({ finish: 'length' }));
    expect(failed(c)).toContain(5);
    expect(c.status).toBe('error'); // one-entry chain: the adapter has nowhere to fall back to, and it says so
  });

  it('gate 6: p95 over 10 s fails; exactly the limit passes', async () => {
    expect(failed(await run(model(), 10_001))).toContain(6);
    expect(failed(await run(model(), 10_000))).not.toContain(6);
  });

  it('the over-budget stop is applied (list cost cap)', async () => {
    let clock = 0;
    const c = await runCandidate(entry, {
      repeats: 1,
      maxInr: 0,
      maxTurns: 1000,
      makeLlm: (e, onRecord) =>
        createLlm({
          chain: [e],
          maxOutputTokens: 512,
          model: () => model(),
          onRecord,
          now: () => (clock += 1),
        }),
    });
    expect(c.status).toBe('over_budget');
    expect(c.turns).toBeLessThan(5);
  });
});

describe('choosing LLM_CHAIN[0]', () => {
  const mk = (
    provider: string,
    pass: boolean[],
    status: Candidate['status'] = 'ran',
  ): Candidate => ({
    entry: { provider, model: 'm' },
    status,
    turns: status === 'skipped' ? 0 : 5,
    tool_calls: 0,
    input_tokens: 0,
    output_tokens: 0,
    reasoning_tokens: 0,
    latency_p50_ms: 1,
    latency_p95_ms: 1,
    latency_raw_p95_ms: 1,
    pacing_delay_ms: 0,
    wall_clock_ms: 0,
    rate_limit: null,
    cost_list_inr: 0,
    budget_used_inr: 0,
    cost_billed_inr: 0,
    model_calls: 0,
    retries: 0,
    last_error_class: null,
    gates: pass.map((p, i) => ({ n: i + 1, name: '', pass: p, detail: '' })),
  });
  const all = [true, true, true, true, true, true];
  it('only candidates that completed AND passed every gate are eligible, in the order given', () => {
    const r = eligible([
      mk('a', [true, true, false, true, true, true]),
      mk('b', all),
      mk('c', all),
    ]);
    expect(r.map((c) => c.entry.provider)).toEqual(['b', 'c']);
  });
  it('nothing passes every gate: nobody is eligible and nobody is called least-bad', () => {
    const rs = [
      mk('a', [true, false, false, true, true, true]),
      mk('b', [true, true, false, true, true, true]),
    ];
    expect(eligible(rs)).toEqual([]);
    const md = renderMarkdown(rs, { date: 'd', repeats: 1, maxOut: 1, pricing: 'v' });
    expect(md).toContain('No candidate is eligible');
    expect(md).not.toMatch(/least-bad|Chosen for/);
  });
  it('an errored, over-budget, skipped or unavailable run is never eligible, even with every gate green', () => {
    expect(
      eligible([
        mk('a', all, 'over_budget'),
        mk('b', all, 'error'),
        mk('c', all, 'skipped'),
        mk('d', all, 'unavailable'),
      ]),
    ).toEqual([]);
    expect(eligible([mk('e', [])])).toEqual([]);
  });
  it('the table names eligible candidates and says nothing is selected or written to LLM_CHAIN', () => {
    const md = renderMarkdown([mk('a', all)], { date: 'd', repeats: 1, maxOut: 1, pricing: 'v' });
    expect(md).toContain('Eligible (completed and passed every gate):** a:m');
    expect(md).toContain('LLM_CHAIN is not modified');
  });
  it('the table says plainly when nothing ran', () => {
    expect(
      renderMarkdown([mk('a', [], 'skipped')], { date: 'd', repeats: 1, maxOut: 1, pricing: 'v' }),
    ).toContain('No candidate is eligible');
  });
  it('pricing preflight: a missing, zero, negative or non-finite price, or USD without a rate, is a problem', () => {
    const base = {
      currency: 'INR' as const,
      input: 1,
      cached_input: 0.5,
      output: 2,
      verified: false,
    };
    const t = (m: Record<string, unknown>, rate = 85) =>
      ({ version: 't', usd_inr: { rate }, models: m }) as unknown as Parameters<
        typeof pricingProblems
      >[1];
    const e = (model: string) => ({ provider: 'p', model });
    expect(pricingProblems([e('ok')], t({ 'p:ok': base }))).toEqual([]);
    expect(pricingProblems([e('gone')], t({}))[0]).toMatch(/no price entry/);
    expect(pricingProblems([e('z')], t({ 'p:z': { ...base, input: 0 } }))[0]).toMatch(/positive/);
    expect(pricingProblems([e('n')], t({ 'p:n': { ...base, output: -1 } }))[0]).toMatch(/positive/);
    expect(pricingProblems([e('f')], t({ 'p:f': { ...base, output: Number.NaN } }))[0]).toMatch(
      /positive/,
    );
    expect(pricingProblems([e('c')], t({ 'p:c': { ...base, cached_input: -1 } }))[0]).toMatch(
      /cached/,
    );
    expect(pricingProblems([e('u')], t({ 'p:u': { ...base, currency: 'USD' } }, 0))[0]).toMatch(
      /rate/,
    );
    expect(pricingProblems([e('x')], t({ 'p:x': { ...base, currency: 'EUR' } }))[0]).toMatch(
      /currency/,
    );
  });
  it('the shipped prices of the three Sarvam V2 candidates pass the preflight', () => {
    const ids = ['sarvam-105b', 'glm5.3-flash', 'deepseekv4.1-flash-1214'];
    expect(pricingProblems(ids.map((model) => ({ provider: 'sarvam-v2', model })))).toEqual([]);
  });
  it('the request estimate counts a no-tool turn as 1 request and a tool turn as 2, plus the stream check', () => {
    const p = plan({ providers: ['groq'], repeats: 2, maxTurns: 1000, env: {} });
    expect(p.expectedModelCalls).toBe(109);
    expect(p.maxModelCalls).toBe((58 * 6 + 1) * 3);
    expect(
      plan({ providers: ['groq'], repeats: 2, maxTurns: 1000, maxRetries: 0, env: {} })
        .maxModelCalls,
    ).toBe(349);
  });
});

describe('live-run safeguards', () => {
  const mkRun = (e: { provider: string; model: string }, maxTurns: number, repeats = 2) => {
    let clock = 0;
    return runCandidate(e, {
      repeats,
      maxInr: 30,
      maxTurns,
      makeLlm: (x, onRecord) =>
        createLlm({
          chain: [x],
          maxOutputTokens: 512,
          model: () => model(),
          onRecord,
          now: () => (clock += 1),
        }),
    });
  };
  it('the turn cap stops a run at exactly that many turns, and an incomplete run never decides LLM_CHAIN[0]', async () => {
    const c = await mkRun(entry, 3);
    expect(c).toMatchObject({ status: 'over_budget', turns: 3 });
    expect(c.note).toMatch(/turn cap 3/);
    expect(eligible([c])).toEqual([]);
  });

  it('a call with no list cost stops the run (the INR budget cannot be enforced)', async () => {
    const c = await mkRun({ provider: 'groq', model: 'model-with-no-price' }, 1000, 1);
    expect(c).toMatchObject({ status: 'over_budget', turns: 1 });
    expect(c.note).toMatch(/no list cost/);
  });

  it('plan: reports credentials by name and boolean only, and lists what is missing', () => {
    const secret = 'sk-do-not-print-0123456789abcdef';
    const p = plan({
      providers: ['groq', 'gemini:gemini-2.5-flash', 'sarvam'],
      repeats: 2,
      maxTurns: 1000,
      env: { GEMINI_API_KEY: secret, GROQ_API_KEY: '  ' },
    });
    expect(p.credentials).toEqual([
      { provider: 'groq', env: 'GROQ_API_KEY', set: false },
      { provider: 'gemini', env: 'GEMINI_API_KEY', set: true },
      { provider: 'sarvam', env: 'SARVAM_API_KEY', set: false },
    ]);
    expect(p.missing).toEqual(['GROQ_API_KEY', 'SARVAM_API_KEY']);
    expect(JSON.stringify(p)).not.toContain(secret);
  });

  it('plan: nothing is tested unless named; unknown or repeated providers are refused; no credentials at all still plans', () => {
    const env = {};
    expect(() => plan({ providers: [], repeats: 2, maxTurns: 100, env })).toThrow(/--providers/);
    expect(() => plan({ providers: ['openai'], repeats: 2, maxTurns: 100, env })).toThrow(
      /unknown provider/,
    );
    expect(() => plan({ providers: ['groq:x', 'groq:x'], repeats: 2, maxTurns: 100, env })).toThrow(
      /twice/,
    );
    expect(plan({ providers: ['groq'], repeats: 2, maxTurns: 1000, env }).missing).toEqual([
      'GROQ_API_KEY',
    ]);
  });

  it('plan: the call estimate honours the turn cap and the stated worst case', () => {
    const full = plan({ providers: ['groq'], repeats: 2, maxTurns: 1000, env: {} });
    expect(full.turns).toBe(2 * TURNS_PER_REPEAT);
    expect(full.maxModelCalls).toBe((full.turns * 6 + 1) * 3);
    expect(plan({ providers: ['groq'], repeats: 2, maxTurns: 10, env: {} }).turns).toBe(10);
  });
  it('several models of one provider are allowed (only provider:model must be unique); no retries shrinks the ceiling', () => {
    const ids = ['sarvam-v2:a', 'sarvam-v2:b'];
    const p = plan({ providers: ids, repeats: 1, maxTurns: 100, maxRetries: 0, env: {} });
    expect(p.candidates.map((c) => c.model)).toEqual(['a', 'b']);
    expect(p.maxModelCalls).toBe(p.turns * 6 + 1);
    expect(() => plan({ providers: [ids[0]!, ids[0]!], repeats: 1, maxTurns: 1, env: {} })).toThrow(
      /twice/,
    );
  });
});
