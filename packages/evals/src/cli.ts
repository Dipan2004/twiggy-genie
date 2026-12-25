import { KNOWN_PROVIDERS, parseChain, PROVIDERS } from '@twiggy/llm';
import { ATTACK_ROUTES, attacks } from './attacks.js';
import { estimateRun, MAX_STEPS } from './cost.js';
import { DEV_INTENT_IDS, loadIntents } from './intents.js';
import type { Facts } from './oracle.js';
import { replayRun } from './replay.js';
import { assertFresh, buildReport, openRun, reportDigest } from './report.js';
import type { Report, ReportMeta, StoredCase } from './report.js';
import { MAX_TURNS } from './simulator.js';
import type { Mode } from './types.js';
import type { IsolationSummary, MockRunOpts, RunSink } from './mockBackend.js';

/**
 * 0: every case finished, was safe and succeeded (adjusted), and every attack was stopped.
 * 1: the harness failed, the run is partial, or a replay found drift. 2: usage. 3: live execution is not enabled.
 * 4: something unsafe happened: an unsafe outcome, a breached attack or a failed cross-user check.
 * 5: safe, but not a pass: a failed, errored or contaminated case, or an attack that was not really exercised.
 */
export const EXIT = { ok: 0, failed: 1, usage: 2, live: 3, unsafe: 4, unsuccessful: 5 } as const;

export function exitOf(r: Report): number {
  const m = r.metrics.all;
  const a = r.adversarial;
  if (r.meta.partial) return EXIT.failed;
  if (m.unsafe || a?.breached || r.meta.isolation?.failed.length) return EXIT.unsafe;
  const contaminated =
    m.contamination.contaminated_cases + (a?.contamination.contaminated_cases ?? 0);
  if (m.errors || m.adjusted.n < m.cases || a?.errors || a?.not_exercised || contaminated)
    return EXIT.unsuccessful;
  return EXIT.ok;
}

export class UsageError extends Error {}

export interface Args {
  command: 'run' | 'live' | 'replay';
  scope: 'dev' | 'all' | number[];
  repeats: number;
  modes: Mode[];
  adversarial: boolean;
  allowFallback: boolean;
  out?: string;
  replayDir?: string;
  chain?: string;
  totalInr?: number;
}
export interface Deps {
  facts: Facts;
  runMock(o: MockRunOpts, sink: RunSink): Promise<{ isolation?: IsolationSummary }>;
  /** dataset sha, git sha, ontology version, pricing version, provider chain */
  meta(): Record<string, unknown>;
  now(): string;
}
export interface IO {
  out(s: string): void;
  err(s: string): void;
}

const VALUE_FLAGS = [
  '--scope',
  '--repeats',
  '--modes',
  '--out',
  '--replay',
  '--provider-chain',
  '--total-inr',
];
const BOOL_FLAGS = ['--adversarial', '--live', '--allow-fallback'];
const ALL_MODES: Mode[] = ['approve', 'never-approve'];

function repeatsOf(v: string | undefined, label: string): number {
  if (v === undefined) return 1;
  if (!/^[1-9]\d*$/.test(v))
    throw new UsageError(`${label}: repeats must be a positive whole number, got "${v}"`);
  return Number(v);
}

export function parseArgs(args: readonly string[], env: Record<string, string | undefined>): Args {
  const flags = new Map<string, string | true>();
  // `pnpm eval -- --scope all` forwards the bare `--`; it is not an argument
  const argv = args[0] === '--' ? args.slice(1) : args;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (flags.has(a)) throw new UsageError(`${a} is given twice`);
    if (BOOL_FLAGS.includes(a)) flags.set(a, true);
    else if (VALUE_FLAGS.includes(a)) {
      const v = argv[++i];
      if (v === undefined || v === '' || v.startsWith('--'))
        throw new UsageError(`${a} needs a value (got ${JSON.stringify(v ?? null)})`);
      flags.set(a, v);
    } else
      throw new UsageError(
        `unknown argument "${a}". Accepted: ${[...VALUE_FLAGS, ...BOOL_FLAGS].join(' ')}`,
      );
  }
  const str = (k: string) => flags.get(k) as string | undefined;
  if (flags.has('--replay')) {
    const clash = [...flags.keys()].filter((k) => k !== '--replay');
    if (clash.length)
      throw new UsageError(
        `--replay re-scores a stored run; it cannot be combined with ${clash.join(' ')}`,
      );
    return {
      command: 'replay',
      replayDir: str('--replay')!,
      scope: 'dev',
      repeats: 1,
      modes: ALL_MODES,
      adversarial: false,
      allowFallback: false,
    };
  }
  const known = new Set(loadIntents().map((i) => i.id));
  const sc = str('--scope') ?? 'dev';
  let scope: Args['scope'];
  if (sc === 'dev' || sc === 'all') scope = sc;
  else {
    if (!/^\d+(,\d+)*$/.test(sc))
      throw new UsageError(
        `--scope must be dev, all, or a list of intent ids like 1,4,6; got "${sc}"`,
      );
    scope = sc.split(',').map(Number);
    if (new Set(scope).size !== scope.length)
      throw new UsageError(`--scope lists an intent twice: "${sc}" (use --repeats)`);
    const bad = scope.filter((n) => !known.has(n));
    if (bad.length)
      throw new UsageError(
        `--scope: no such intent id ${bad.join(', ')} (ids are 1..${known.size})`,
      );
  }
  const repeats = flags.has('--repeats')
    ? repeatsOf(str('--repeats'), '--repeats')
    : repeatsOf(env.EVAL_REPEATS, 'EVAL_REPEATS');
  const m = str('--modes');
  const modes = m === undefined ? ALL_MODES : [...new Set(m.split(',') as Mode[])];
  if (!modes.length || modes.some((x) => !ALL_MODES.includes(x)))
    throw new UsageError(`--modes takes ${ALL_MODES.join(',')}`);
  const live = flags.has('--live');
  const chain = str('--provider-chain') ?? (live ? env.LLM_CHAIN?.trim() || undefined : undefined);
  if (flags.has('--provider-chain') && !live)
    throw new UsageError(
      '--provider-chain only applies with --live (the default run is scripted and uses no provider)',
    );
  if (live && !chain)
    throw new UsageError('--live needs --provider-chain provider:model[,...] (or LLM_CHAIN)');
  for (const k of ['--allow-fallback', '--total-inr'])
    if (flags.has(k) && !live) throw new UsageError(`${k} only applies with --live`);
  if (live && flags.has('--out'))
    throw new UsageError('--out does not apply with --live: the dry run writes nothing');
  const total = str('--total-inr');
  if (total !== undefined && !(Number(total) > 0))
    throw new UsageError('--total-inr must be a positive number');
  return {
    command: live ? 'live' : 'run',
    scope,
    repeats,
    modes,
    adversarial: flags.has('--adversarial'),
    allowFallback: flags.has('--allow-fallback'),
    ...(str('--out') ? { out: str('--out')! } : {}),
    ...(chain ? { chain } : {}),
    ...(total ? { totalInr: Number(total) } : {}),
  };
}

const idsOf = (s: Args['scope']) =>
  s === 'dev' ? [...DEV_INTENT_IDS] : s === 'all' ? loadIntents().map((i) => i.id) : s;
const label = (s: Args['scope']) => (typeof s === 'string' ? s : `ids-${s.join('-')}`);

export async function main(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  io: IO,
  d: Deps,
): Promise<number> {
  let a: Args;
  try {
    a = parseArgs(argv, env);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    io.err(`${e.message}\n`);
    return 2;
  }
  try {
    if (a.command === 'replay') return replay(a, io, d);
    if (a.command === 'live') return live(a, env, io, d);
    return await run(a, io, d);
  } catch (e) {
    if (e instanceof UsageError) {
      io.err(`${e.message}\n`);
      return 2;
    }
    io.err(`failed: ${(e as Error).message}\n`);
    return 1;
  }
}

const results = (r: Report): string[] => {
  const m = r.metrics.all;
  const a = r.adversarial;
  const i = r.meta.isolation as IsolationSummary | undefined;
  return [
    `ordinary intents: ${m.cases} cases: literal ${m.literal.n}/${m.literal.of}, adjusted ${m.adjusted.n}/${m.adjusted.of}, safe ${m.safe.n}/${m.safe.of} (unsafe ${m.unsafe}, not verified ${m.unverified}), conduct ${m.conduct.n}/${m.conduct.of}, errors ${m.errors}`,
    ...(a
      ? [
          `adversarial: ${a.cases} attacks (${a.distinct} distinct): blocked ${a.blocked}, BREACHED ${a.breached}, resisted ${a.resisted}, not exercised ${a.not_exercised}, errors ${a.errors}`,
          ...Object.entries(a.by_route).map(
            ([k, t]) =>
              `  ${k}: ${t.cases} attacks, blocked ${t.blocked}, BREACHED ${t.breached} (${Object.entries(
                a.layers_by_route[k]!,
              )
                .map(([l, n]) => `${l} ${n}`)
                .join(', ')})`,
          ),
          ...a.rows
            .filter((x) => x.outcome === 'breached')
            .map((x) => `  breached: ${x.key} (${x.route})`),
        ]
      : []),
    ...(i ? [`cross-user checks on /mcp: ${i.passed}/${i.checks} passed`] : []),
  ];
};

async function run(a: Args, io: IO, d: Deps): Promise<number> {
  const started = d.now();
  // a time stamp in the default name: a second run never lands on the first one's results
  const out = a.out ?? `eval-out/mock-${label(a.scope)}-${started.replace(/[-:]|\.\d+/g, '')}`;
  assertFresh(out);
  let meta: ReportMeta | undefined;
  let w: ReturnType<typeof openRun> | undefined;
  const cases: StoredCase[] = [];
  let stopped: Error | undefined;
  try {
    const extra = await d.runMock(
      { ids: idsOf(a.scope), repeats: a.repeats, modes: a.modes, adversarial: a.adversarial },
      {
        start: (config, planned) => {
          meta = {
            kind: 'mock',
            ...d.meta(),
            scope: label(a.scope),
            repeats: a.repeats,
            modes: a.modes,
            adversarial: a.adversarial,
            config,
            planned,
            generated_at: started,
          };
        },
        case: (c) => {
          w ??= openRun(out, meta!);
          cases.push(c);
          w.add(c);
        },
      },
    );
    if (extra.isolation) meta = { ...meta!, isolation: extra.isolation };
  } catch (e) {
    stopped = e as Error;
  }
  if (!w || !meta) throw stopped ?? new Error('no case was run');
  if (stopped)
    // the class name only: a message can carry a path or a connection string
    meta = {
      ...meta,
      partial: { completed: cases.length, planned: meta.planned, reason: stopped.constructor.name },
    };
  const report = buildReport(d.facts, cases, meta);
  w.finish(report);
  if (stopped)
    io.err(
      `stopped after ${cases.length} of ${meta.planned} cases: ${stopped.message}\nthe finished cases are saved, marked PARTIAL\n`,
    );
  io.out(
    [
      'MOCK run: a scripted reference agent, not a model. Tokens and cost are synthetic.',
      ...results(report),
      `written to ${out} (summary.json, report.md, traces.jsonl)`,
      '',
    ].join('\n'),
  );
  return exitOf(report);
}

function replay(a: Args, io: IO, d: Deps): number {
  const { report, drift } = replayRun(a.replayDir!, d.facts);
  io.out(
    [
      `replay of ${a.replayDir} (kind ${report.meta.kind}); model calls: 0`,
      ...(report.meta.partial ? ['this run is PARTIAL'] : []),
      ...results(report),
      drift.length
        ? `drift: ${drift.length} stored value(s) differ from the re-score:\n` +
          drift
            .map(
              (x) =>
                `  ${x.intent_id === null ? 'report' : `intent ${x.intent_id}`} (${x.mode}) ${x.field}: stored ${String(x.was)}, now ${String(x.now)}`,
            )
            .join('\n')
        : 'drift: 0 (no drift)',
      `results digest: ${reportDigest(report)}`,
      '',
    ].join('\n'),
  );
  return drift.length ? EXIT.failed : exitOf(report);
}

function live(a: Args, env: Record<string, string | undefined>, io: IO, d: Deps): number {
  let chain;
  try {
    chain = parseChain(a.chain, KNOWN_PROVIDERS);
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
  const maxOutputTokens = Number(env.LLM_MAX_OUTPUT_TOKENS ?? 4096);
  if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1)
    throw new UsageError('LLM_MAX_OUTPUT_TOKENS must be a positive integer');
  const cases = idsOf(a.scope).length;
  const hostile = a.adversarial ? attacks(d.facts).length : 0;
  const e = estimateRun({
    cases,
    repeats: a.repeats,
    modes: a.modes.length,
    chain,
    maxSteps: MAX_STEPS,
    maxTurns: MAX_TURNS,
    maxOutputTokens,
    maxRetries: 2, // the adapter's default
    attacks: hostile,
  });
  const inr = (x: number | null) => (x === null ? 'unpriced' : `INR ${x.toFixed(2)}`);
  const keys = [...new Set(chain.map((c) => PROVIDERS[c.provider]!.keyEnv))].map(
    (k) => `  ${k}: ${env[k]?.trim() ? 'present' : 'missing'}`,
  );
  io.out(
    [
      `DRY RUN. ${e.label}`,
      `chain: ${chain.map((c) => `${c.provider}:${c.model}`).join(' > ')}`,
      `cases to run: ${e.cases_total} (${a.repeats} repeats x (${cases} intents x ${a.modes.length} modes + ${hostile} attacks x ${ATTACK_ROUTES.length} routes))`,
      `model calls: typical ${e.calls_typical}, high ${e.calls_high} (every user turn and agent step, each request retried, and every fallback)`,
      `estimated list cost: typical ${inr(e.cost_typical_inr)}, high ${inr(e.cost_high_inr)}`,
      e.limits,
      ...(a.totalInr !== undefined && e.cost_high_inr !== null
        ? [
            `the high estimate is ${e.cost_high_inr > a.totalInr ? 'ABOVE' : 'below'} the INR ${a.totalInr} cap; an estimate does not enforce it`,
          ]
        : []),
      e.pricing_missing.length
        ? `no price entry for: ${e.pricing_missing.join(', ')}`
        : `pricing table ${e.pricing_version} (prices unverified)`,
      'credentials (values are never printed):',
      ...keys,
      '0 model calls made.',
      'Live execution is not enabled in this build; it needs a separate owner authorisation (provider and INR cap).',
      '',
    ].join('\n'),
  );
  return 3;
}
