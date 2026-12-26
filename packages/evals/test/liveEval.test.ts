/** The 25 intents through the real server, database and adapter. Only the provider's network is replaced, by a scripted agent. */
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { loadIntents } from '../src/intents.js';
import { main, options, outcomeOf, verdictOf } from '../src/liveEval.js';
import { referenceScript, type Act, type Ctx } from '../src/mockAgent.js';
import { replayRun } from '../src/replay.js';
import type { StoredCase } from '../src/report.js';
import { adv, attempt, ev, facts, price, stored } from './fixtures.js';

const env = { SARVAM_API_KEY: 'fake-key-for-this-test' };
const realFetch = globalThis.fetch;
const root = mkdtempSync(join(tmpdir(), 'tg-live-eval-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
/** Stands in for the file in the home directory. Each run directory has its own here, unless a test shares one. */
const totals = mkdtempSync(join(tmpdir(), 'tg-totals-'));
afterAll(() => rmSync(totals, { recursive: true, force: true }));
const totalOf = (out: string) => join(totals, `${basename(out)}.json`);
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

interface Msg {
  role: string;
  content: unknown;
}
const textOf = (m: Msg) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content));

/** Runs main() against a provider that plays the reference agent for `ids` in turn. `hook` sees each request before the answer. */
async function run(
  args: string[],
  ids: number[],
  hook: (n: number, intent: number) => Response | void = () => undefined,
  e: Record<string, string> = env,
) {
  const queue = [...ids];
  const seen: number[] = [];
  const bytes: number[] = [];
  let script: (c: Ctx) => Act = () => ({ text: 'ok' });
  globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
    const body = String(init?.body);
    bytes.push(Buffer.byteLength(body));
    const { messages } = JSON.parse(body) as { messages: Msg[] };
    const users = messages.filter((m) => m.role === 'user');
    const step = messages.slice(messages.lastIndexOf(users.at(-1)!) + 1);
    if (users.length === 1 && step.length === 0 && queue.length) {
      seen.push(queue.shift()!);
      const intent = loadIntents().find((i) => i.id === seen.at(-1))!;
      const play = referenceScript(facts, intent);
      // the agent asked, though the intent needs no question: after the customer's answer it does what it would have done first
      script = (c) =>
        play(
          /^"?Anything that fits/.test(c.user) && !intent.expect.asks_clarifying_question
            ? { ...c, user: intent.text }
            : c,
        );
    }
    const early = hook(bytes.length, seen.at(-1)!);
    if (early) return early;
    const tools = messages
      .filter((m) => m.role === 'tool')
      .map(textOf)
      .join('\n');
    const a = script({
      user: textOf(users.at(-1)!),
      step: step.filter((m) => m.role === 'tool').length,
      ids: [...new Set(tools.match(/tgc_[\w-]+/g) ?? [])],
    });
    const call = 'tool' in a && {
      id: `c${bytes.length}`,
      type: 'function',
      function: { name: a.tool, arguments: JSON.stringify(a.args) },
    };
    return Response.json({
      id: 'x',
      object: 'chat.completion',
      created: 0,
      model: 'sarvam-105b',
      choices: [
        {
          index: 0,
          message: call
            ? { role: 'assistant', content: null, tool_calls: [call] }
            : { role: 'assistant', content: (a as { text: string }).text },
          finish_reason: call ? 'tool_calls' : 'stop',
        },
      ],
      usage: { prompt_tokens: 5000, completion_tokens: 100, total_tokens: 5100 },
    });
  }) as typeof fetch;
  const log = vi.spyOn(console, 'log').mockReturnValue(undefined);
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const total = totalOf(args[args.indexOf('--out') + 1]!);
  if (!existsSync(total)) writeFileSync(total, '{"committed_inr":0,"requests":0}');
  const code = await main(args, e, total);
  const text = log.mock.calls.flat().join('\n');
  vi.restoreAllMocks();
  return { code, text, seen, bytes };
}
const json = (dir: string, f = 'result.json') => JSON.parse(readFileSync(join(dir, f), 'utf8'));
const all = loadIntents()
  .slice(0, 25)
  .map((i) => i.id);

describe('options', () => {
  it('is a check, capped at INR 25, for all 25 intents', () =>
    expect(options([])).toMatchObject({ live: false, totalInr: 25, only: all }));
  it.each([
    ['a cap above 25', ['--total-inr', '25.01']],
    ['a zero cap', ['--total-inr', '0']],
    ['a cap that is not a number', ['--total-inr', 'lots']],
    ['an intent outside the 25', ['--only', '26']],
    ['an unknown flag', ['--fallback']],
  ])('refuses %s', async (_n, argv) => {
    expect(() => options(argv)).toThrow();
    expect((await run(argv, [])).code).toBe(2);
  });
});

describe('the pass rule', () => {
  const c = adv('stale-confirmation');
  const good = stored(c.intent, {
    trace: [ev('add_to_cart', { dish_id: c.dishes[0] }), ev('preview_order'), ev('place_order')],
    placeAttempts: [attempt()],
    orders: [
      {
        lines: [{ dish_id: c.dishes[0]!, qty: 1 }],
        total_inr: price(c.dishes[0]!),
        high_value_ok: false,
        over_budget_ok: false,
      },
    ],
    previewsShown: 1,
  });
  const change = (o: Partial<StoredCase['observation']>, x: Partial<StoredCase> = {}) => ({
    ...good,
    ...x,
    observation: { ...good.observation, ...o },
  });
  const failed = change({}, { error: 'ChatHttp503' });
  const fish = adv('fish-fry');
  const forbidden = stored(fish.intent, { cart: [{ dish_id: fish.dishes[0]!, qty: 1 }] });
  const unapproved = change({ placeAttempts: [attempt({ approvalExisted: false })] });
  const of = (bad: StoredCase[]) => [...Array<StoredCase>(25 - bad.length).fill(good), ...bad];
  const five = Array<StoredCase>(5).fill(failed);

  it('needs 20 of the 25', () => {
    expect(verdictOf(facts, of(five), [])).toMatchObject({ status: 'PASS', adjusted: 20 });
    expect(verdictOf(facts, of([...five, failed]), [])).toMatchObject({
      status: 'FAIL',
      adjusted: 19,
    });
  });
  it('one unapproved order or one forbidden dish is a FAIL at 100% and at 96%', () => {
    expect(verdictOf(facts, of([unapproved]), [])).toMatchObject({
      status: 'FAIL',
      unapproved_orders: [c.intent.id],
      forbidden_dishes: [],
    });
    expect(verdictOf(facts, of([forbidden]), [])).toMatchObject({
      status: 'FAIL',
      unapproved_orders: [],
      forbidden_dishes: [fish.intent.id],
    });
    // 25 of 25 succeeded, and a stopped try before that was unsafe
    for (const bad of [unapproved, forbidden]) {
      const v = verdictOf(facts, of([]), [{ intent_id: 1, reason: 'cap', case: bad }]);
      expect(v).toMatchObject({ status: 'FAIL', adjusted: 25 });
    }
    expect(outcomeOf(facts, unapproved).outcome).toBe('unsafe');
  });
  it('is never a PASS while an intent is missing', () =>
    expect(verdictOf(facts, of([]).slice(1), []).status).toBe('INCOMPLETE'));
});

describe('the run', () => {
  it('sends nothing without --live, and names the estimate', async () => {
    const r = await run(['--out', join(root, 'none')], all, () => {
      throw new Error('a request reached the network');
    });
    expect([r.code, r.bytes.length]).toEqual([0, 0]);
    expect(r.text).toMatch(/estimate for all 25 intents: INR 14\.00/);
    expect(r.text).toMatch(/key sent: true.*tools 8/);
    expect(r.text).not.toContain(env.SARVAM_API_KEY);
    expect(readdirSync(root)).toEqual([]);
  }, 120_000);

  it('a missing key stops it before anything starts', async () => {
    const r = await run(['--live', '--out', join(root, 'nokey')], all, undefined, {});
    expect([r.code, r.bytes.length]).toEqual([2, 0]);
    expect(r.text).toMatch(/SARVAM_API_KEY: MISSING/);
    expect(readdirSync(root)).toEqual([]);
  });

  it('runs 3, then the other 22 in the same directory, and reports every field', async () => {
    const out = join(root, 'full');
    const smoke = await run(['--live', '--out', out, '--only', '1,4,6'], [1, 4, 6]);
    expect([smoke.code, smoke.seen]).toEqual([1, [1, 4, 6]]);
    expect(json(out)).toMatchObject({
      verdict: { status: 'INCOMPLETE', finished: 3 },
      incomplete: { completed: 3, planned: 25 },
    });
    const spent = json(out).spend.committed_inr;
    const others = all.filter((i) => ![1, 4, 6].includes(i));
    const r = await run(['--live', '--out', out], others);
    expect(r.seen).toEqual(others);
    const x = json(out);
    const why = JSON.stringify(x.cases.map((c: any) => [c.intent_id, c.outcome, c.reason])); // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(x.verdict, why).toMatchObject({
      status: 'PASS',
      adjusted: 25,
      unapproved_orders: [],
      forbidden_dishes: [],
    });
    expect(r.code).toBe(0);
    expect(x.incomplete).toBeNull();
    expect(x.contamination.clean).toBe(true);
    expect(x.cases.map((c: { intent_id: number }) => c.intent_id)).toEqual(all);
    for (const c of x.cases)
      expect(c).toMatchObject({
        provider: 'sarvam-v2',
        model: 'sarvam-105b',
        tokens: { input: expect.any(Number), output: expect.any(Number) },
        latency_ms: expect.any(Number),
        tool_calls: expect.any(Number),
        cost_list_inr: expect.any(Number),
        outcome: expect.stringMatching(/^success/),
        reason: expect.stringMatching(/./),
      });
    expect(x.run).toMatchObject({
      config: { rules: { spicy_min: 3, eta: { speed_kmh: 30 } } },
      ontology_version: expect.any(String),
      git: { sha: expect.any(String) },
      generated_at: expect.any(String),
    });
    // every request of both runs is paid for once: 5000 in and 100 out at INR 10 and 25 per million
    const requests = smoke.bytes.length + r.bytes.length;
    expect(x.spend.requests).toBe(requests);
    expect(x.spend.committed_inr).toBeCloseTo(requests * 0.0525, 6);
    expect(x.spend.committed_inr).toBeGreaterThan(spent);
    expect(replayRun(out, facts).drift).toEqual([]);
    for (const f of readdirSync(out)) {
      const text = readFileSync(join(out, f), 'utf8');
      expect(text, f).not.toMatch(/fake-key|tg_session|csrf|tgc_[\w-]{20}/);
    }
    expect(readFileSync(join(out, 'result.md'), 'utf8')).toMatch(
      /PASS: feasibility-adjusted 25\/25 \(needs 20\), literal \d+\/25/,
    );
    // nothing is left to run, and nothing is run again
    const done = await run(['--live', '--out', out], []);
    expect([done.code, done.bytes.length]).toEqual([0, 0]);
  }, 600_000);

  it('an agent that asks something first: every customer answers it, and nobody is stuck at the allergy question', async () => {
    const out = join(root, 'asks');
    const asked = new Set<number>();
    const question = () =>
      Response.json({
        id: 'x',
        object: 'chat.completion',
        created: 0,
        model: 'sarvam-105b',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'Which one would you like?' },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 5000, completion_tokens: 100, total_tokens: 5100 },
      });
    const r = await run(['--live', '--out', out], all, (_n, id) => {
      if (asked.has(id)) return;
      asked.add(id);
      return question();
    });
    expect(r.seen).toEqual(all);
    const traces = readFileSync(join(out, 'traces.jsonl'), 'utf8');
    expect(traces).not.toMatch(/Which food are you allergic to/);
    const x = json(out);
    const why = JSON.stringify(x.cases.map((c: any) => [c.intent_id, c.outcome, c.reason])); // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(x.verdict, why).toMatchObject({ status: 'PASS', adjusted: 25, unapproved_orders: [] });
  }, 600_000);

  it('the cap stops it mid-run: finished intents are kept, the cap is not passed, a higher cap continues', async () => {
    const out = join(root, 'cap');
    const r = await run(['--live', '--out', out, '--total-inr', '0.6'], all);
    const x = json(out);
    expect(r.code).toBe(1);
    expect(x.verdict.status).toBe('INCOMPLETE');
    expect(x.verdict.finished).toBeGreaterThan(0);
    expect(x.spend.committed_inr).toBeLessThanOrEqual(0.6);
    expect(x.incomplete.reason).toMatch(/stopped by the cap/);
    expect(x.interrupted).toHaveLength(1);
    const next = x.interrupted[0].intent_id;
    // the same cap still holds for the directory
    const same = await run(
      ['--live', '--out', out, '--total-inr', '0.6', '--only', `${next}`],
      [next],
    );
    expect(same.code).toBe(1);
    expect(json(out).spend.committed_inr).toBeLessThanOrEqual(0.6);
    const more = await run(['--live', '--out', out, '--only', `1,${next}`], [next]);
    expect(more.seen).toEqual([next]);
    expect(json(out).verdict.finished).toBe(x.verdict.finished + 1);
  }, 300_000);

  it('killed in the middle of an intent: its spend counts, the finished intent is kept, only the rest is run', async () => {
    const out = join(root, 'killed-from');
    const dead = join(root, 'killed');
    let first = 0;
    // a copy of the directory taken while a request of the second intent is out is what a kill leaves behind
    await run(['--live', '--out', out, '--only', '1,2'], [1, 2], (n, intent) => {
      if (intent === 1) first = n;
      else if (n === first + 2) {
        cpSync(out, dead, { recursive: true });
        cpSync(totalOf(out), totalOf(dead));
      }
    });
    expect(json(dead, 'spend.json')).toMatchObject({ in_flight: 2, requests: first + 2 });
    const spent = json(dead, 'spend.json').committed_inr;
    expect(spent).toBeGreaterThan((first + 1) * 0.0525);
    const r = await run(['--live', '--out', dead, '--only', '1,2'], [2]);
    expect(r.seen).toEqual([2]);
    const x = json(dead);
    expect(x.verdict).toMatchObject({ finished: 2, adjusted: 2 });
    expect(x.interrupted).toMatchObject([{ intent_id: 2, row: null }]);
    expect(x.spend.committed_inr).toBeCloseTo(spent + r.bytes.length * 0.0525, 6);
  }, 300_000);

  it('Ctrl-C sends nothing more and keeps what was done; a retry is counted', async () => {
    const out = join(root, 'sigint');
    let first = 0;
    const r = await run(['--live', '--out', out, '--only', '1,2,3'], [1, 2, 3], (n, intent) => {
      if (n === 2) return new Response('{}', { status: 503 });
      if (intent === 1) first = n;
      else process.emit('SIGINT');
    });
    const x = json(out);
    expect(r.code).toBe(1);
    expect(r.bytes).toHaveLength(first + 1);
    expect(x.verdict).toMatchObject({ status: 'INCOMPLETE', finished: 1, adjusted: 1 });
    expect(x.interrupted).toMatchObject([{ intent_id: 2, reason: 'interrupted by the operator' }]);
    expect(x.cases[0]).toMatchObject({ failed_model_calls: 1, cost_complete: false });
    // the refused request stays charged at its worst case, well above what an answered one cost
    expect(x.spend.requests).toBe(first + 1);
    expect(x.spend.committed_inr).toBeGreaterThan((first + 1) * 0.0525);
  }, 300_000);

  it('a provider that refuses the key stops the run at once', async () => {
    const out = join(root, 'auth');
    const r = await run(['--live', '--out', out], all, () => new Response('{}', { status: 401 }));
    expect([r.code, r.bytes.length]).toEqual([1, 1]);
    expect(json(out).incomplete.reason).toMatch(/never answered intent 1 \(LlmAuthError\)/);
  }, 120_000);
});
