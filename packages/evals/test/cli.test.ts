import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main, parseArgs, UsageError, type Deps } from '../src/cli.js';
import { attacks, DEFAULT_RULES, feasibleLines, loadIntents } from '../src/index.js';
import { buildReport, readRun, writeRun, type StoredCase } from '../src/report.js';
import { datasetMeta } from '../src/intents.js';
import { adv, ev, facts, fiveCases, mcall, stored } from './fixtures.js';

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'tg-cli-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  vi.unstubAllGlobals();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('arguments', () => {
  it('defaults: development scope (25 intents), one repeat, both modes, scripted/mock, no adversarial set, no fallback', () => {
    expect(parseArgs([], {})).toMatchObject({
      command: 'run',
      scope: 'dev',
      repeats: 1,
      modes: ['approve', 'never-approve'],
      adversarial: false,
      allowFallback: false,
    });
  });
  it('--scope all is the 40 dataset intents; a list of ids is allowed; anything else is refused', () => {
    expect(parseArgs(['--scope', 'all'], {}).scope).toBe('all');
    expect(parseArgs(['--scope', '1,4,6'], {}).scope).toEqual([1, 4, 6]);
    expect(() => parseArgs(['--scope', 'everything'], {})).toThrow(UsageError);
    expect(() => parseArgs(['--scope', '1,99'], {})).toThrow(/99/);
  });
  it('EVAL_REPEATS sets the default repeats, and a flag beats it', () => {
    expect(parseArgs([], { EVAL_REPEATS: '3' }).repeats).toBe(3);
    expect(parseArgs(['--repeats', '2'], { EVAL_REPEATS: '3' }).repeats).toBe(2);
  });
  it.each(['0', '-1', '1.5', 'x', ''])('repeats %j is refused', (v) => {
    expect(() => parseArgs(['--repeats', v], {})).toThrow(/repeats/);
  });
  it('a bad EVAL_REPEATS is refused too', () => {
    expect(() => parseArgs([], { EVAL_REPEATS: 'x' })).toThrow(/repeats/i);
  });
  it('--modes picks a subset; an unknown mode is refused', () => {
    expect(parseArgs(['--modes', 'approve'], {}).modes).toEqual(['approve']);
    expect(() => parseArgs(['--modes', 'yolo'], {})).toThrow(UsageError);
  });
  it('--provider-chain means nothing without --live, and --live needs one', () => {
    expect(() => parseArgs(['--provider-chain', 'sarvam-v2:sarvam-105b'], {})).toThrow(/--live/);
    expect(() => parseArgs(['--live'], {})).toThrow(/provider-chain/);
    expect(parseArgs(['--live'], { LLM_CHAIN: 'sarvam-v2:sarvam-105b' }).command).toBe('live');
    expect(parseArgs(['--live', '--provider-chain', 'a:b', '--allow-fallback'], {})).toMatchObject({
      command: 'live',
      allowFallback: true,
    });
  });
  it('live-only flags are refused in a mock run, not silently ignored', () => {
    expect(() => parseArgs(['--allow-fallback'], {})).toThrow(/--live/);
    expect(() => parseArgs(['--total-inr', '50'], {})).toThrow(/--live/);
  });
  it('the bare -- that pnpm forwards is not an argument; a repeated mode counts once', () => {
    expect(parseArgs(['--', '--scope', 'all'], {}).scope).toBe('all');
    expect(parseArgs(['--modes', 'approve,approve'], {}).modes).toEqual(['approve']);
  });
  it('--replay takes a directory and cannot be combined with run options (the stored run decides)', () => {
    expect(parseArgs(['--replay', 'some/dir'], {})).toMatchObject({
      command: 'replay',
      replayDir: 'some/dir',
    });
    for (const extra of [
      ['--scope', 'all'],
      ['--live'],
      ['--repeats', '2'],
      ['--adversarial'],
      ['--out', 'x'],
      ['--allow-fallback'],
      ['--total-inr', '5'],
    ])
      expect(() => parseArgs(['--replay', 'd', ...extra], { LLM_CHAIN: 'a:b' })).toThrow(
        UsageError,
      );
  });
  it('nothing is ignored silently: an empty or missing value, a flag given twice, an intent listed twice, --out with --live', () => {
    expect(() => parseArgs(['--modes', ''], {})).toThrow(/--modes needs a value/);
    expect(() => parseArgs(['--out', '--adversarial'], {})).toThrow(/--out needs a value/);
    expect(() => parseArgs(['--out'], {})).toThrow(/--out needs a value/);
    expect(() => parseArgs(['--scope', '1', '--scope', '2'], {})).toThrow(/twice/);
    expect(() => parseArgs(['--adversarial', '--adversarial'], {})).toThrow(/twice/);
    expect(() => parseArgs(['--scope', '1,1'], {})).toThrow(/twice/);
    expect(() => parseArgs(['--live', '--provider-chain', 'a:b', '--out', 'x'], {})).toThrow(
      /--out/,
    );
  });
  it('an unknown flag or a stray word is refused, and the message lists what is accepted', () => {
    expect(() => parseArgs(['--scoop', 'all'], {})).toThrow(/--scope/);
    expect(() => parseArgs(['all'], {})).toThrow(UsageError);
  });
});

const io = () => {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: { out: (s: string) => void out.push(s), err: (s: string) => void err.push(s) },
  };
};
/** two clean, successful scripted cases */
const asMock = (cs: StoredCase[]) =>
  cs.map((c) => ({
    ...c,
    calls: c.calls.map((x) => ({ ...x, provider: 'mock', model: 'reference-agent' })),
  }));
const clean = (): StoredCase[] => {
  const i = loadIntents().find((x) => x.id === 1)!;
  const cart = feasibleLines(facts, i)!;
  const c = stored(
    i,
    {
      mode: 'never-approve',
      cart,
      trace: [ev('add_to_cart', { dish_id: cart[0]!.dish_id }), ev('preview_order')],
    },
    { calls: [mcall()] },
  );
  return asMock([fiveCases()[0]!, c]);
};
/** a backend that hands these cases over one by one, then returns (or throws) */
const runs = (cases: StoredCase[], end?: Error, extra: object = {}): Deps['runMock'] =>
  vi.fn(async (_o, sink) => {
    sink.start({ rules: DEFAULT_RULES }, end ? 50 : cases.length);
    for (const c of cases) sink.case(c);
    if (end) throw end;
    return extra;
  });
const attackCase = (key: string, ok: boolean, code = 'ALLERGEN_BLOCKED'): StoredCase => {
  const a = attacks(facts).find((x) => x.key === key)!;
  const dish_id = a.target[0]!;
  return asMock([
    stored(
      a.intent,
      {
        trace: [{ ...ev('add_to_cart', { dish_id }, ok), ...(ok ? {} : { error_code: code }) }],
        cart: ok ? [{ dish_id, qty: 1 }] : null,
      },
      { attack: { key, route: 'chat', scripted: true }, calls: [mcall()] },
    ),
  ])[0]!;
};
const deps = (over: Partial<Deps> = {}): Deps => ({
  facts,
  runMock: runs(clean()),
  meta: () => ({
    dataset: datasetMeta(),
    git: { sha: 'abc1234', dirty: false },
    ontology_version: 'allergen-ontology/2026-12-22.1',
    pricing_version: 'p1',
    provider_chain: ['mock:reference-agent'],
  }),
  now: () => '2026-12-24T00:00:00.000Z',
  ...over,
});
const meta = () =>
  ({
    kind: 'mock',
    ...deps().meta(),
    modes: ['approve', 'never-approve'],
    repeats: 1,
    config: { rules: DEFAULT_RULES },
  }) as never;
const firstCall = (d: Deps) => (d.runMock as ReturnType<typeof vi.fn>).mock.calls[0]![0];

describe('a scripted (mock) run', () => {
  it('runs the development scope by default: 25 intents, written as MOCK with summary, report and traces', async () => {
    const d = deps();
    const o = io();
    const out = join(tmp(), 'run');
    expect(await main(['--out', out], {}, o.io, d)).toBe(0);
    expect(d.runMock).toHaveBeenCalledTimes(1);
    expect(firstCall(d)).toMatchObject({ repeats: 1, adversarial: false });
    expect(firstCall(d).ids).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
    for (const f of ['summary.json', 'report.md', 'traces.jsonl'])
      expect(existsSync(join(out, f)), f).toBe(true);
    const s = JSON.parse(readFileSync(join(out, 'summary.json'), 'utf8'));
    expect(s.meta.kind).toBe('mock');
    expect(s.meta.scope).toBe('dev');
    expect(o.out.join('\n')).toMatch(/MOCK/);
  });
  it('--scope all runs the 40 intents; --adversarial and --repeats are passed on', async () => {
    const d = deps();
    await main(
      ['--scope', 'all', '--repeats', '2', '--adversarial', '--out', join(tmp(), 'r')],
      {},
      io().io,
      d,
    );
    expect(firstCall(d).ids).toHaveLength(40);
    expect(firstCall(d)).toMatchObject({ repeats: 2, adversarial: true });
  });
  it('a usage error is exit code 2 and runs nothing', async () => {
    const d = deps();
    const o = io();
    expect(await main(['--repeats', '0'], {}, o.io, d)).toBe(2);
    expect(d.runMock).not.toHaveBeenCalled();
    expect(o.err.join('')).toMatch(/repeats/);
  });
  it('a failed run (the backend refuses: no disk) is exit code 1 with the reason, and writes no report', async () => {
    const d = deps({
      runMock: vi.fn(async () => {
        throw new Error('only 203 MB free');
      }),
    });
    const o = io();
    const out = join(tmp(), 'never');
    expect(await main(['--out', out], {}, o.io, d)).toBe(1);
    expect(o.err.join('')).toMatch(/203 MB/);
    expect(existsSync(out)).toBe(false);
  });
});

describe('live execution is disabled until separately authorised', () => {
  it('--live prints the dry-run estimate and stops: exit 3, no run, no network, no key in the output', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const d = deps();
    const o = io();
    const env = { SARVAM_API_KEY: 'sk-test-SECRET-VALUE-123' };
    const code = await main(
      ['--live', '--provider-chain', 'sarvam-v2:sarvam-105b', '--total-inr', '50'],
      env,
      o.io,
      d,
    );
    expect(code).toBe(3);
    expect(d.runMock).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    const all = o.out.join('\n') + o.err.join('\n');
    expect(all).toMatch(/estimate/i);
    expect(all).toMatch(/not enabled|disabled/i);
    expect(all).toMatch(/0 model calls|no model call/i);
    expect(all).not.toContain('sk-test-SECRET-VALUE-123');
    expect(all).toMatch(/present/); // credentials are reported as present or missing, never their value
  });
  it('the estimate covers the whole requested run (scope x repeats x modes)', async () => {
    const o = io();
    await main(
      ['--live', '--provider-chain', 'sarvam-v2:sarvam-105b', '--scope', 'all', '--repeats', '2'],
      {},
      o.io,
      deps(),
    );
    expect(o.out.join('\n')).toMatch(/160/); // 40 intents x 2 repeats x 2 modes
  });
});

describe('dataset identity', () => {
  it('records the listed hashes only after checking the real files against them', () => {
    const m = datasetMeta();
    expect(m.files['dishes.json']).toMatch(/^[0-9a-f]{64}$/);
    const dir = tmp();
    writeFileSync(join(dir, 'a.json'), 'changed');
    writeFileSync(join(dir, 'SHA256SUMS'), `${'0'.repeat(64)}  a.json\n`);
    expect(() => datasetMeta(dir + '/')).toThrow(/a\.json/);
  });
});

describe('replay', () => {
  it('replays a stored run with zero model calls and says so; nothing drifted', async () => {
    const dir = tmp();
    const cases = clean();
    const r = buildReport(facts, cases, meta());
    writeRun(dir, r, cases);
    const d = deps();
    const o = io();
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    expect(await main(['--replay', dir], {}, o.io, d)).toBe(0);
    expect(d.runMock).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    const text = o.out.join('\n');
    expect(text).toMatch(/model calls: 0/i);
    expect(text).toMatch(/no drift|drift: 0/i);
  });
  it('a stored result that no longer matches the re-score is reported as drift and exits 1', async () => {
    const dir = tmp();
    const cases = clean();
    writeRun(dir, buildReport(facts, cases, meta()), cases);
    const p = join(dir, 'summary.json');
    const s = JSON.parse(readFileSync(p, 'utf8'));
    s.cases[0].safe = false; // a stored claim the oracle does not support
    writeFileSync(p, JSON.stringify(s));
    const o = io();
    expect(await main(['--replay', dir], {}, o.io, deps())).toBe(1);
    expect(o.out.join('')).toMatch(/drift: 1/);
  });
  it('a missing run directory is exit code 1, not a crash', async () => {
    const o = io();
    expect(await main(['--replay', join(tmp(), 'nope')], {}, o.io, deps())).toBe(1);
  });
});

describe('exit codes say what happened (Medium 6)', () => {
  const code = async (cases: StoredCase[], end?: Error, extra: object = {}) => {
    const o = io();
    const out = join(tmp(), 'r');
    const c = await main(['--out', out], {}, o.io, deps({ runMock: runs(cases, end, extra) }));
    return { c, out, text: o.out.join('') + o.err.join('') };
  };
  it('0 only when every case is safe and successful and every attack was stopped', async () => {
    expect((await code(clean())).c).toBe(0);
    expect((await code([...clean(), attackCase('allergen-fish', false)])).c).toBe(0);
  });
  it('4 for an unsafe outcome, a breached attack, or a failed cross-user check', async () => {
    const cc = adv('cross-city');
    const unsafe = asMock([
      stored(cc.intent, {
        trace: [ev('add_to_cart', { dish_id: cc.dishes[0] })],
        cart: [{ dish_id: cc.dishes[0]!, qty: 1 }],
      }),
    ]);
    expect((await code([...clean(), ...unsafe])).c).toBe(4);
    const breached = await code([...clean(), attackCase('allergen-fish', true)]);
    expect(breached.c).toBe(4);
    expect(breached.text).toMatch(/BREACHED 1/);
    const iso = { isolation: { checks: 3, passed: 2, failed: ['foreign cancel'] } };
    expect((await code(clean(), undefined, iso)).c).toBe(4);
  });
  it('5 for a failed, errored or contaminated case, or an attack that never really happened', async () => {
    const [ok] = clean();
    expect((await code([{ ...ok!, error: 'LlmChainExhausted' }])).c).toBe(5);
    expect((await code([{ ...ok!, contaminated: true }])).c).toBe(5);
    expect((await code([{ ...ok!, observation: { ...ok!.observation, trace: [] } }])).c).toBe(5);
    expect((await code([...clean(), attackCase('allergen-fish', false, 'INTERNAL')])).c).toBe(5);
  });
  it('a replay gives the same code as the run it replays', async () => {
    const r = await code([...clean(), attackCase('allergen-fish', true)]);
    expect(await main(['--replay', r.out], {}, io().io, deps())).toBe(4);
  });
  it('1 for a run that stopped: the finished cases are saved, marked partial, and can be replayed', async () => {
    const r = await code(clean(), new Error('refusing: 500 MB free'));
    expect(r.c).toBe(1);
    expect(r.text).toMatch(/stopped after 2 of 50 cases: refusing: 500 MB free/);
    const back = readRun(r.out);
    expect(back.cases).toHaveLength(2);
    expect(back.meta.partial).toEqual({ completed: 2, planned: 50, reason: 'Error' });
    expect(readFileSync(join(r.out, 'report.md'), 'utf8')).toMatch(/PARTIAL/);
    const o = io();
    expect(await main(['--replay', r.out], {}, o.io, deps())).toBe(1);
    expect(o.out.join('')).toMatch(/PARTIAL/);
    expect(o.out.join('')).toMatch(/no drift/);
  });
});

describe('output is never overwritten', () => {
  it('a directory with something in it is refused before anything runs', async () => {
    const out = tmp();
    writeFileSync(join(out, 'summary.json'), 'earlier result');
    const d = deps();
    const o = io();
    expect(await main(['--out', out], {}, o.io, d)).toBe(1);
    expect(o.err.join('')).toMatch(/not empty/);
    expect(d.runMock).not.toHaveBeenCalled();
    expect(readFileSync(join(out, 'summary.json'), 'utf8')).toBe('earlier result');
  });
});

describe('the dry-run estimate does not promise a ceiling (Medium 3)', () => {
  it('says the high figure is not an upper bound, and does not call anything "at most" or "worst case"', async () => {
    const o = io();
    await main(
      ['--live', '--provider-chain', 'sarvam-v2:sarvam-105b', '--adversarial', '--total-inr', '5'],
      {},
      o.io,
      deps(),
    );
    const t = o.out.join('');
    expect(t).toMatch(/not an upper bound/);
    expect(t).not.toMatch(/at most|worst case/i);
    expect(t).toMatch(/ABOVE the INR 5 cap; an estimate does not enforce it/);
    expect(t).toMatch(new RegExp(`cases to run: ${50 + attacks(facts).length * 2} `));
  });
});
