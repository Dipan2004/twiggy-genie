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
import { join } from 'node:path';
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
  } = {},
) {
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

  it('REPORT: an emptied directory and another --out both start from zero', async () => {
    const dir = copy('emptied');
    rmSync(dir, { recursive: true });
    const again = await run(dir, { cap: one * 1.5, reply: refused });
    const other = await run(join(root, 'another-out'), { cap: one * 1.5, reply: refused });
    row('emptied directory', again);
    row('different --out', other);
    // documents the behaviour: the cap is per directory and nothing outside it remembers
    expect([again.sent, other.sent]).toEqual([1, 1]);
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

  it('REPORT: the whole directory removed mid-run stops that run, and is then forgotten', async () => {
    const out = join(root, 'mid-rmdir');
    const a = await run(out, {
      cap: cap(),
      onSend: (n) => n === 2 && rmSync(out, { recursive: true, force: true }),
    });
    const left = existsSync(out);
    const b = await run(out, { cap: cap(), reply: refused });
    row('mid-run directory removed', { a, b, directoryLeft: left, cap: cap() });
    expect(a.money).toBeLessThanOrEqual(cap());
  });
});

/** Two real processes, built runner, same directory. Neither answers its first request until both have sent one (or 45 s). */
const child = `
import { existsSync, writeFileSync } from 'node:fs';
const [runner, out, cap, me, other] = process.argv.slice(2);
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
try { code = await main(['--live', '--out', out, '--only', '${ids}', '--total-inr', cap], { SARVAM_API_KEY: 'fake-key' }); }
catch (e) { code = 'threw ' + (e.code ?? e.name); }
writeFileSync(me + '.json', JSON.stringify({ code, bodies }));
process.exit(0);
`;

describe('4. two runs at once', () => {
  it('two processes on one directory stay under the cap together', async () => {
    const out = copy('two');
    const script = join(root, 'child.mjs');
    writeFileSync(script, child);
    const runner = pathToFileURL(
      fileURLToPath(new URL('../dist/liveEval.js', import.meta.url)),
    ).href;
    const limit = one * 6.5;
    const names = ['a', 'b'].map((n) => join(root, `barrier-${n}`));
    await Promise.all(
      names.map(
        (me, i) =>
          new Promise<void>((done, fail) => {
            const p = spawn(
              process.execPath,
              [script, runner, out, limit.toFixed(4), me, names[1 - i]!],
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
  }, 180_000);
});
