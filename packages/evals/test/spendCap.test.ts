/** Tries to break the paid runner's spend cap. Every "network" is a local function and no key is real. */
import { spawn } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { costListInr, llmConfigFromEnv, PRICING } from '@twiggy/llm';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { inputTokensUpper } from '../src/budget.js';
import { main } from '../src/liveEval.js';

/** One embedded database for every in-process run here (booting one per run takes far too long). The runner is untouched. */
const shared = vi.hoisted(() => ({ close: async () => {} }));
vi.mock('../src/mockBackend.js', async (original) => {
  const real = await original<typeof import('../src/mockBackend.js')>();
  let current: any; // eslint-disable-line @typescript-eslint/no-explicit-any
  let deps: Promise<any> | undefined; // eslint-disable-line @typescript-eslint/no-explicit-any
  const llm = new Proxy({}, { get: (_t, k) => current[k] });
  return {
    ...real,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    withBackend: async (f: any, mine: unknown, env: any, use: any) => {
      current = mine;
      deps ??= new Promise((ready, fail) => {
        const done = real.withBackend(f, llm as never, env, (d) => {
          ready(d);
          return new Promise<void>((release) => {
            shared.close = async () => {
              release();
              await done;
            };
          });
        });
        done.catch(fail);
      });
      return use(await deps);
    },
  };
});

const env = { SARVAM_API_KEY: 'fake-key-spend-cap' };
const usdInr = llmConfigFromEnv({ ...env, LLM_CHAIN: 'sarvam-v2:sarvam-105b' }).usdInr;
const root = mkdtempSync(join(tmpdir(), 'tg-spendcap-'));
afterAll(async () => {
  await shared.close();
  rmSync(root, { recursive: true, force: true });
}, 60_000);

/** Stands in for the file in the home directory. Each run directory has its own here, unless a test shares one. */
const totals = mkdtempSync(join(tmpdir(), 'tg-totals-'));
afterAll(() => rmSync(totals, { recursive: true, force: true }));
const totalOf = (out: string) => join(totals, `${basename(out)}.json`);

/** The list-price worst case of one request body: what the runner must reserve for it, computed here from what left. */
function worstCase(body: string): number {
  const max = (JSON.parse(body) as { max_tokens: number }).max_tokens;
  return costListInr(
    'sarvam-v2',
    'sarvam-105b',
    { input: inputTokensUpper(Buffer.byteLength(body)), cached: 0, output: max },
    PRICING,
    usdInr,
  )!;
}

/** A 200 with no usage figures: the runner cannot know the price, so the request stays charged at its worst case. */
const noUsage = () =>
  Response.json({
    id: 'x',
    object: 'chat.completion',
    created: 0,
    model: 'sarvam-105b',
    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
  });
const refused = () => Response.json({ error: { message: 'no' } }, { status: 401 });

const ids = '1,2,3,4,5,6,7,8';
async function run(
  out: string,
  o: {
    cap?: number;
    only?: string;
    reply?: () => Response;
    onSend?: (n: number) => void;
    /** the file of the total; left as it is when given */
    total?: string;
  } = {},
) {
  const total = o.total ?? totalOf(out);
  if (!o.total && !existsSync(total)) writeFileSync(total, '{"committed_inr":0,"requests":0}');
  const realFetch = globalThis.fetch;
  const costs: number[] = [];
  globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
    costs.push(worstCase(String(init?.body)));
    o.onSend?.(costs.length);
    return (o.reply ?? noUsage)();
  }) as typeof fetch;
  const log = vi.spyOn(console, 'log').mockReturnValue(undefined);
  const err = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  let code: number | string;
  try {
    code = await main(
      [
        '--live',
        '--out',
        out,
        '--only',
        o.only ?? ids,
        ...(o.cap === undefined ? [] : ['--total-inr', o.cap.toFixed(4)]),
      ],
      env,
      total,
    );
  } catch (e) {
    code = `threw ${(e as NodeJS.ErrnoException).code ?? (e as Error).name}`;
  } finally {
    globalThis.fetch = realFetch;
    log.mockRestore();
    err.mockRestore();
  }
  const sent = costs.length;
  return { code, sent, money: costs.reduce((a, b) => a + b, 0) };
}
const spend = (dir: string) =>
  JSON.parse(readFileSync(join(dir, 'spend.json'), 'utf8')) as {
    committed_inr: number;
    requests: number;
    in_flight: number | null;
  };
const row = (name: string, x: object) => process.stdout.write(`ROW ${name} ${JSON.stringify(x)}\n`);
const recorded = (dir: string) => {
  try {
    return spend(dir).committed_inr;
  } catch {
    return 'unreadable';
  }
};

/** A run that has spent one request's worst case (the provider refused it, so the intent is still to be run). */
const base = join(root, 'base');
let one = 0;
const copy = (name: string) => {
  const dir = join(root, name);
  cpSync(base, dir, { recursive: true });
  cpSync(totalOf(base), totalOf(dir));
  return dir;
};
/** room for about three requests in all */
const cap = () => one * 3.5;

describe('1. the spend file is missing', () => {
  it('a truly first run is allowed, within the cap', async () => {
    const r = await run(base, { reply: refused });
    one = r.money;
    row('first run', { ...r, recorded: recorded(base) });
    expect(r.sent).toBe(1);
    expect(spend(base).committed_inr).toBeCloseTo(one, 9);
  }, 180_000);

  it.each([
    ['spend.json removed', ['spend.json']],
    ['run.json removed, spend.json and traces left', ['run.json']],
    ['run.json and spend.json removed, traces and results left', ['run.json', 'spend.json']],
  ])('%s: nothing is sent', async (name, files) => {
    const dir = copy(name);
    for (const f of files) rmSync(join(dir, f));
    const r = await run(dir);
    row(name, r);
    expect(r.sent).toBe(0);
  });

  it('an emptied directory and another --out do not start from zero', async () => {
    const dir = copy('emptied');
    rmSync(dir, { recursive: true });
    const total = totalOf(dir);
    const again = await run(dir, { cap: one * 1.5, reply: refused, total });
    const other = await run(join(root, 'another-out'), { cap: one * 1.5, reply: refused, total });
    row('emptied directory', again);
    row('different --out', other);
    expect([again.sent, other.sent]).toEqual([0, 0]);
  });
});

describe('2. the spend file is damaged', () => {
  const amount = (v: string) => `{"committed_inr":${v},"requests":1,"in_flight":null}`;
  it.each([
    ['empty file', ''],
    ['half-written', '{"committed_inr": 3'],
    ['no fields', '{}'],
    ['a bare null', 'null'],
    ['NaN', amount('NaN')],
    ['Infinity', amount('Infinity')],
    ['1e999', amount('1e999')],
    ['negative', amount('-1000')],
    ['amount as text "abc"', amount('"abc"')],
    ['amount as text "0"', amount('"0"')],
    ['amount as empty text', amount('""')],
    ['amount null (what NaN is saved as)', amount('null')],
    ['amount false', amount('false')],
    ['amount an empty list', amount('[]')],
    ['requests not a number', '{"committed_inr":0.1,"requests":"1","in_flight":null}'],
    ['a lower number written by hand', amount('0')],
  ])('%s: nothing is sent', async (name, text) => {
    const dir = copy(`damaged ${name.replace(/\W+/g, '-')}`);
    writeFileSync(join(dir, 'spend.json'), text);
    const r = await run(dir, { only: '1', reply: refused });
    row(`damaged: ${name}`, { ...r, recorded: recorded(dir) });
    expect(r.sent).toBe(0);
  });

  it('a directory in its place (also the unreadable case): nothing is sent', async () => {
    const dir = copy('spend-is-a-dir');
    rmSync(join(dir, 'spend.json'));
    mkdirSync(join(dir, 'spend.json'));
    const r = await run(dir);
    row('spend.json is a directory', r);
    expect(r.sent).toBe(0);
  });

  it.each([['"0"'], ['null']])('an amount of %s must not lift the cap of the run', async (v) => {
    const dir = copy(`cap-${v.replace(/\W/g, '')}`);
    writeFileSync(join(dir, 'spend.json'), amount(v));
    const r = await run(dir, { cap: cap() });
    const total = one + r.money;
    row(`cap with amount ${v}`, { ...r, cap: cap(), total, recorded: recorded(dir) });
    expect(total).toBeLessThanOrEqual(cap());
  });
});

describe('3. the spend file is touched while a run is in progress', () => {
  const zero = '{"committed_inr":0,"requests":0,"in_flight":null}';
  const touch: [string, (f: string) => void][] = [
    ['deleted', (f) => rmSync(f, { force: true })],
    ['truncated', (f) => writeFileSync(f, '')],
    ['replaced by zero', (f) => writeFileSync(f, zero)],
    [
      'replaced by a directory',
      (f) => {
        rmSync(f, { force: true });
        mkdirSync(f, { recursive: true });
      },
    ],
  ];
  // n = 2 and 3: between intents, and (the adapter's next step or a user answer) between calls of one intent
  it.each(touch)(
    '%s before every answer: the cap holds, and the next run gets no fresh budget',
    async (name, damage) => {
      const out = join(root, `mid ${name}`);
      const a = await run(out, { cap: cap(), onSend: () => damage(join(out, 'spend.json')) });
      const b = await run(out, { cap: cap() });
      row(`mid-run ${name}`, { a, b, cap: cap(), recorded: recorded(out) });
      expect(a.money + b.money).toBeLessThanOrEqual(cap());
    },
  );

  it('damaged after the last request of a run: the next run sends nothing', async () => {
    const out = copy('after');
    rmSync(join(out, 'spend.json'));
    const r = await run(out);
    expect(r.sent).toBe(0);
  });

  it('every request is on disk, at its worst case or more, before it is sent; a crash there keeps it', async () => {
    const out = join(root, 'order');
    const snap = join(root, 'snapshot');
    const onDisk: [number, number, number | null][] = [];
    const realCosts: number[] = [];
    const r = await run(out, {
      cap: cap(),
      onSend: (n) => {
        const s = spend(out);
        onDisk.push([s.committed_inr, s.requests, s.in_flight]);
        // exactly what a process killed at this instant leaves behind
        if (n === 2) {
          cpSync(out, snap, { recursive: true });
          cpSync(totalOf(out), totalOf(snap));
          writeFileSync(join(snap, 'spend.json.tmp'), '{"comm'); // and a half-written next save
        }
        realCosts.push(n);
      },
    });
    const owed = r.money;
    row('order of record and send', { ...r, onDisk, recorded: recorded(out) });
    let sum = 0;
    onDisk.forEach(([committed, requests], i) => {
      sum += r.money / r.sent - 0.05; // bodies differ a little in size
      expect(committed).toBeGreaterThanOrEqual(sum);
      expect(requests).toBe(i + 1);
    });
    expect(owed).toBeLessThanOrEqual(cap());
    const before = spend(snap).committed_inr;
    const next = await run(snap, { cap: cap() });
    row('run after a kill', { ...next, before, recorded: recorded(snap), cap: cap() });
    expect(before).toBeGreaterThan(one);
    expect(before + next.money).toBeLessThanOrEqual(cap());
    const result = JSON.parse(readFileSync(join(snap, 'result.json'), 'utf8')) as {
      verdict: { lost_tries: number };
    };
    expect(result.verdict.lost_tries).toBe(1);
  });

  it('the whole directory removed mid-run stops that run, and what it spent still counts', async () => {
    const out = join(root, 'mid-rmdir');
    const a = await run(out, {
      cap: cap(),
      onSend: (n) => n === 2 && rmSync(out, { recursive: true, force: true }),
    });
    const left = existsSync(out);
    const b = await run(out, { cap: cap(), reply: refused });
    row('mid-run directory removed', { a, b, directoryLeft: left, cap: cap() });
    expect(a.money + b.money).toBeLessThanOrEqual(cap());
    const kept = JSON.parse(readFileSync(totalOf(out), 'utf8')) as { committed_inr: number };
    expect(kept.committed_inr).toBeGreaterThanOrEqual(a.money + b.money - 1e-9);
  });
});

/** Two real processes, built runner. Neither answers its first request until both have sent one (or 45 s). */
const child = `
import { existsSync, writeFileSync } from 'node:fs';
const [runner, out, cap, me, other, total] = process.argv.slice(2);
const { main } = await import(runner);
const bodies = [];
globalThis.fetch = async (_u, init) => {
  bodies.push(String(init.body));
  if (bodies.length === 1) {
    writeFileSync(me, '');
    for (let i = 0; i < 450 && !existsSync(other); i++) await new Promise((r) => setTimeout(r, 100));
  }
  return Response.json({ id: 'x', object: 'chat.completion', created: 0, model: 'sarvam-105b',
    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] });
};
console.log = () => {};
let code;
try { code = await main(['--live', '--out', out, '--only', '${ids}', '--total-inr', cap], { SARVAM_API_KEY: 'fake-key' }, total); }
catch (e) { code = 'threw ' + (e.code ?? e.name); }
writeFileSync(me + '.json', JSON.stringify({ code, bodies }));
process.exit(0);
`;

describe('4. two runs at once', () => {
  it.each(['one directory', 'two directories'])(
    'two processes on %s stay under the cap together',
    async (where) => {
      const out = copy(`two ${where}`);
      const outs = [out, where === 'one directory' ? out : join(root, 'two-other')];
      const script = join(root, 'child.mjs');
      writeFileSync(script, child);
      const runner = pathToFileURL(
        fileURLToPath(new URL('../dist/liveEval.js', import.meta.url)),
      ).href;
      const limit = one * 6.5;
      const names = ['a', 'b'].map((n) => join(root, `barrier-${where}-${n}`));
      await Promise.all(
        names.map(
          (me, i) =>
            new Promise<void>((done, fail) => {
              const p = spawn(
                process.execPath,
                [script, runner, outs[i]!, limit.toFixed(4), me, names[1 - i]!, totalOf(out)],
                { stdio: 'ignore' },
              );
              p.on('error', fail);
              p.on('exit', () => done());
            }),
        ),
      );
      const r = names.map((me) => {
        const x = JSON.parse(readFileSync(`${me}.json`, 'utf8')) as {
          code: unknown;
          bodies: string[];
        };
        const money = x.bodies.reduce((s, b) => s + worstCase(b), 0);
        return { code: x.code, sent: x.bodies.length, money };
      });
      const total = one + r[0]!.money + r[1]!.money;
      row('two processes', { r, cap: limit, total, recorded: recorded(out) });
      expect(total).toBeLessThanOrEqual(limit);
    },
    180_000,
  );
});

describe('5. the total of all runs', () => {
  const kept = (f: string) =>
    JSON.parse(readFileSync(f, 'utf8')) as { committed_inr: number; requests: number };

  it('adds up over directories, and one run is told what the others left', async () => {
    const total = join(totals, 'sum.json');
    writeFileSync(total, '{"committed_inr":0,"requests":0}');
    let money = 0;
    let requests = 0;
    for (const n of [1, 2, 3, 4, 5]) {
      const r = await run(join(root, `sum-${n}`), { total, cap: cap(), reply: refused });
      money += r.money;
      requests += r.sent;
    }
    expect(requests).toBe(3);
    expect(money).toBeLessThanOrEqual(cap());
    expect(kept(total)).toMatchObject({ requests });
    expect(kept(total).committed_inr).toBeCloseTo(money, 9);
    expect(spend(join(root, 'sum-2')).committed_inr).toBeLessThan(one * 1.1); // its own part only
  });

  it.each([
    ['missing', null],
    ['empty', ''],
    ['half-written', '{"committed_inr": 3'],
    ['null', 'null'],
    ['no fields', '{}'],
    ['amount null', '{"committed_inr":null,"requests":0}'],
    ['amount as text', '{"committed_inr":"0","requests":0}'],
    ['negative', '{"committed_inr":-1,"requests":0}'],
    ['no requests', '{"committed_inr":0}'],
    ['a directory', 'DIR'],
  ])('%s: nothing is sent and the file is left alone', async (name, text) => {
    const total = join(totals, `bad ${name}.json`);
    if (text === 'DIR') mkdirSync(total);
    else if (text !== null) writeFileSync(total, text);
    const r = await run(join(root, `bad total ${name}`), { total });
    expect(r).toMatchObject({ code: 2, sent: 0 });
    if (text === null) expect(existsSync(total)).toBe(false);
    else if (text !== 'DIR') expect(readFileSync(total, 'utf8')).toBe(text);
  });

  it('lower than what the directory itself has spent: nothing is sent', async () => {
    const dir = copy('total-lowered');
    writeFileSync(totalOf(dir), '{"committed_inr":0,"requests":0}');
    expect((await run(dir)).sent).toBe(0);
  });

  it('a lock left behind sends nothing, and is not removed', async () => {
    const out = join(root, 'locked');
    writeFileSync(`${totalOf(out)}.lock`, '1');
    expect(await run(out)).toMatchObject({ code: 2, sent: 0 });
    expect(existsSync(`${totalOf(out)}.lock`)).toBe(true);
  });

  it('--start-total makes the file once, sends nothing, and never replaces it', async () => {
    const total = join(totals, 'new', 'total.json');
    const log = vi.spyOn(console, 'log').mockReturnValue(undefined);
    expect(await main(['--start-total', '3.5'], {}, total)).toBe(0);
    expect(await main(['--start-total', '0'], {}, total)).toBe(2);
    expect(kept(total)).toEqual({ committed_inr: 3.5, requests: 0 });
    log.mockClear();
    // the check without --live says what is spent and what is left
    await main(['--out', join(root, 'check')], env, total);
    expect(log.mock.calls.flat().join('\n')).toMatch(/INR 3\.500 .*INR 21\.500 left/);
    log.mockClear();
    expect(await main(['--out', join(root, 'check')], env, join(totals, 'none.json'))).toBe(1);
    expect(log.mock.calls.flat().join('\n')).toMatch(/NOT READY/);
    log.mockRestore();
  });
});
