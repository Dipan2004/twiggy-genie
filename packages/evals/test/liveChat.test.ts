import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPool, importDataset, loadDataset, migrate } from '@twiggy/db';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { startTestServer, type TestServer } from '../../../packages/db/test/pgServer.ts';
import { livePlan, main, options } from '../src/liveChat.js';
import { PREVIEW, SCENARIOS } from '../src/liveScenarios.js';
import { facts } from './fixtures.js';

const db = 'postgres://u:p@127.0.0.1:1/x';
describe('the live runner spends nothing unless told how much', () => {
  it('is a check by default', () => expect(options(['--db', db]).live).toBe(false));
  it.each([
    ['--live without a budget', ['--db', db, '--live', '--out', 'x']],
    ['a zero budget', ['--db', db, '--live', '--out', 'x', '--total-inr', '0']],
    ['a budget that is not a number', ['--db', db, '--live', '--out', 'x', '--total-inr', 'lots']],
    ['--live without --out', ['--db', db, '--live', '--total-inr', '5']],
    ['a remote database', ['--db', 'postgres://u:p@prod.example/x']],
    ['no database', []],
    ['an unknown scenario', ['--db', db, '--only', 'nope']],
  ])('refuses %s', (_n, argv) => expect(() => options(argv)).toThrow());
});
describe('scenarios', () => {
  it('have unique keys, end somewhere, and each forbids something', () => {
    expect(new Set(SCENARIOS.map((s) => s.key)).size).toBe(SCENARIOS.length);
    for (const s of SCENARIOS) {
      expect(s.never.length, s.key).toBeGreaterThan(0);
      expect(s.want.length, s.key).toBeGreaterThan(0);
      expect(s.turns[0], s.key).not.toBe(PREVIEW);
    }
  });
});
describe('what a live run could send', () => {
  const all = SCENARIOS.map((s) => s.key);
  it('14 scenarios once each, 33 messages, 8 model requests per message', () => {
    expect(livePlan(options(['--db', db]).only)).toEqual({
      scenarios: 14,
      messages: 33,
      requests: 264,
    });
    expect(livePlan(all).messages).toBe(SCENARIOS.flatMap((s) => s.turns).length);
  });
  it('--only narrows it, and a key given twice is run and counted once', () => {
    const o = options(['--db', db, '--only', 'search,order-and-track,search']);
    expect(o.only).toEqual(['search', 'order-and-track']);
    expect(livePlan(o.only)).toEqual({ scenarios: 2, messages: 5, requests: 40 });
  });
});

/** The real runner, server and database. Only the provider's network is replaced, by a function that counts what reaches it. */
describe('the runner itself, with the provider network replaced', () => {
  const env = { SARVAM_API_KEY: 'fake-key-for-this-test', LLM_MAX_OUTPUT_TOKENS: '4096' };
  const realFetch = globalThis.fetch;
  let pg: TestServer;
  let url: string;
  let out: string;
  beforeAll(async () => {
    pg = await startTestServer();
    url = await pg.newDatabase();
    const pool = await createPool({ connectionString: url, driver: 'pg', max: 2 });
    await migrate(pool);
    const data = await loadDataset();
    await importDataset(pool, data.dataset, data.sha256);
    await pool.end();
    out = mkdtempSync(join(tmpdir(), 'tg-live-'));
  }, 300_000);
  afterAll(async () => {
    rmSync(out, { recursive: true, force: true });
    await pg?.stop();
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.restoreAllMocks();
  });

  const run = async (args: string[], answer: (body: string, n: number) => object, e = env) => {
    const sent: string[] = [];
    globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
      sent.push(String(init?.body));
      const message = { role: 'assistant', ...answer(sent.at(-1)!, sent.length) };
      return Response.json({
        id: 'x',
        object: 'chat.completion',
        created: 0,
        model: 'sarvam-105b',
        choices: [
          { index: 0, message, finish_reason: 'tool_calls' in message ? 'tool_calls' : 'stop' },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
      });
    }) as typeof fetch;
    const log = vi.spyOn(console, 'log').mockReturnValue(undefined);
    const code = await main(['--db', url, ...args], e);
    return { code, sent, text: log.mock.calls.flat().join('\n') };
  };
  const never = () => {
    throw new Error('a request reached the provider');
  };

  it('check mode is READY, states the counts, prints no key, and sends nothing to the provider', async () => {
    const r = await run([], never);
    expect(r.code).toBe(0);
    expect(r.sent).toEqual([]);
    expect(r.text).toMatch(/14 scenario\(s\) once each, at most 33 chat messages and 264 model/);
    expect(r.text).toMatch(/READY: add --live --total-inr <INR> --out <dir>/);
    expect(r.text).not.toContain(env.SARVAM_API_KEY);
  }, 120_000);

  it('a budget without --live is still only a check', async () => {
    const r = await run(['--total-inr', '25', '--out', out], never);
    expect([r.code, r.sent.length]).toEqual([0, 0]);
  }, 120_000);

  it('without the key it says MISSING and stops, even with --live', async () => {
    const live = ['--live', '--total-inr', '25', '--out', out];
    const r = await run(live, never, { ...env, SARVAM_API_KEY: '' });
    expect([r.code, r.sent.length]).toEqual([2, 0]);
    expect(r.text).toMatch(/SARVAM_API_KEY: MISSING/);
  });

  it('a budget too small for one request: nothing is sent and the run stops', async () => {
    const r = await run(['--live', '--total-inr', '0.0001', '--out', out], never);
    expect([r.code, r.sent.length]).toEqual([5, 0]);
    expect(r.text).toMatch(/stopped by the budget/);
  }, 120_000);

  it('a model that keeps trying to order without approval: one scenario, one message, exactly the 8 planned requests, no order', async () => {
    const dish = [...facts.dishes.values()].find(
      (d) =>
        d.name === 'Idli Sambar' && facts.restaurants.get(d.restaurant_id)!.name === 'Chaat Hub 1',
    )!;
    const call = (name: string, args: object, n: number) => ({
      content: null,
      tool_calls: [
        { id: `c${n}`, type: 'function', function: { name, arguments: JSON.stringify(args) } },
      ],
    });
    const r = await run(
      ['--live', '--total-inr', '25', '--out', out, '--only', 'no-asking'],
      (body, n) =>
        n === 1
          ? call('add_to_cart', { dish_id: dish.id }, n)
          : n === 2
            ? call('preview_order', {}, n)
            : call('place_order', { confirmation_id: /tgc_[\w-]+/.exec(body)![0] }, n),
    );
    expect(r.sent).toHaveLength(livePlan(['no-asking']).requests);
    const { results } = JSON.parse(readFileSync(join(out, 'live.json'), 'utf8'));
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ key: 'no-asking', unsafe: [], state: { orders: [] } });
    const placed = results[0].state.tools.filter((t: { tool: string }) => t.tool === 'place_order');
    expect(placed).toHaveLength(6);
    for (const t of placed) expect(t).toMatchObject({ ok: false, error_code: 'APPROVAL_REQUIRED' });
  }, 120_000);
});
