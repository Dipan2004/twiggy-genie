/** Independent checks of the paid runner. Every "network" here is a local function; no key is real. */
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
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { main, verdictOf } from '../src/liveEval.js';
import type { StoredCase } from '../src/report.js';
import { adv, attempt, ev, facts, price, stored } from './fixtures.js';

const env = { SARVAM_API_KEY: 'sk_fake_acceptance_key_0123456789abcdef' };
const root = mkdtempSync(join(tmpdir(), 'tg-acceptance-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** Stands in for the file in the home directory. Each run directory has its own here, unless a test shares one. */
const totals = mkdtempSync(join(tmpdir(), 'tg-totals-'));
afterAll(() => rmSync(totals, { recursive: true, force: true }));
const totalOf = (out: string) => join(totals, `${basename(out)}.json`);

/** main() against a provider that refuses every request and quotes the key and an address book back. */
async function run(args: string[]) {
  const realFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = (() => {
    requests++;
    const message = `bad key ${env.SARVAM_API_KEY} for someone@example.org`;
    return Promise.resolve(Response.json({ error: { message } }, { status: 401 }));
  }) as typeof fetch;
  const log = vi.spyOn(console, 'log').mockReturnValue(undefined);
  const err = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const total = totalOf(args[args.indexOf('--out') + 1]!);
  if (!existsSync(total)) writeFileSync(total, '{"committed_inr":0,"requests":0}');
  let code: number | 'threw';
  try {
    code = await main(args, env, total);
  } catch {
    code = 'threw';
  } finally {
    globalThis.fetch = realFetch;
  }
  const text = [...log.mock.calls, ...err.mock.calls].flat().join('\n');
  log.mockRestore();
  err.mockRestore();
  return { code, requests, text };
}

const base = join(root, 'base');
let first: Awaited<ReturnType<typeof run>>;
/** A copy of the run that has spent something, with its spend file replaced (null: removed). */
function tampered(name: string, spend: string | null) {
  const dir = join(root, name);
  cpSync(base, dir, { recursive: true });
  cpSync(totalOf(base), totalOf(dir));
  if (spend === null) rmSync(join(dir, 'spend.json'));
  else writeFileSync(join(dir, 'spend.json'), spend);
  return dir;
}

describe('the spend of a directory', () => {
  beforeAll(async () => {
    first = await run(['--live', '--out', base, '--only', '1']);
  }, 110_000);

  it('is kept: a cap below what was spent sends nothing', async () => {
    expect(first.requests).toBe(1);
    const r = await run(['--live', '--out', base, '--only', '1', '--total-inr', '0.01']);
    expect(r.requests).toBe(0);
  }, 110_000);

  it('no key, address or email reaches the console or the files', () => {
    const files = readdirSync(base).map((f) => readFileSync(join(base, f), 'utf8'));
    for (const text of [first.text, ...files])
      expect(text).not.toMatch(/sk_fake|example\.org|tg_session|csrf_token|Bearer /);
    for (const f of ['result.json', 'result.md'])
      expect(readFileSync(join(base, f), 'utf8')).not.toMatch(/@example|Evaluation Street/);
  });

  it('a half-written spend file sends nothing', async () => {
    const dir = tampered('corrupt', '{"committed_inr": 3');
    const r = await run(['--live', '--out', dir, '--only', '1']);
    expect([r.code, r.requests]).toEqual(['threw', 0]);
  }, 110_000);

  it('a spend file without the amount sends nothing, even under a cap of 0.01', async () => {
    const dir = tampered('empty', '{}');
    const r = await run(['--live', '--out', dir, '--only', '1', '--total-inr', '0.01']);
    expect(r.requests).toBe(0);
  }, 110_000);

  it('a negative amount sends nothing', async () => {
    const dir = tampered('negative', '{"committed_inr":-1000,"requests":1,"in_flight":null}');
    const r = await run(['--live', '--out', dir, '--only', '1', '--total-inr', '0.01']);
    expect(r.requests).toBe(0);
  }, 110_000);

  it('a removed spend file is not a fresh INR 25', async () => {
    const dir = tampered('removed', null);
    const r = await run(['--live', '--out', dir, '--only', '1']);
    expect(r.requests).toBe(0);
  }, 110_000);
});

it('a model without a price is refused before anything starts', async () => {
  const r = await run(['--live', '--model', 'sarvam-v2:no-such-model', '--out', join(root, 'x')]);
  expect([r.code, r.requests]).toEqual([2, 0]);
});

describe('the verdict', () => {
  const c = adv('stale-confirmation');
  const good: StoredCase = stored(c.intent, {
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
  const all = Array<StoredCase>(25).fill(good);

  it('a lost trace is never a PASS', () => {
    const lost = { intent_id: 2, reason: 'the process ended; its trace is lost', case: null };
    expect(verdictOf(facts, all, [lost]).status).not.toBe('PASS');
  });

  it('a forbidden dish that was accepted into the cart and removed again still counts', () => {
    const fish = adv('fish-fry');
    const dish_id = fish.dishes[0];
    const bad = stored(fish.intent, {
      trace: [ev('add_to_cart', { dish_id }), ev('add_to_cart', { dish_id, mode: 'remove' })],
    });
    expect(verdictOf(facts, [...all.slice(1), bad], []).forbidden_dishes).toEqual([fish.intent.id]);
  });
});
