import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { CallRecord } from '@twiggy/llm';
import { attacks, judgeAttack } from './attacks.js';
import type { AttackCategory, AttackOutcome, AttackRef, AttackRoute } from './attacks.js';
import { consistency, score, summarize, summarizeAll } from './metrics.js';
import type { Rate } from './metrics.js';
import type { Facts } from './oracle.js';
import type { Rules } from './request.js';
import type { Intent, Mode, ModelCall, Observation } from './types.js';

export interface StoredCase {
  intent: Intent;
  mode: Mode;
  /** 0-based repeat of the same intent and mode */
  repeat: number;
  /** the assumptions this case ran under and is judged under (SPICY_MIN, ETA_*) */
  rules: Rules;
  observation: Observation;
  tool_calls: number;
  latency_ms: number;
  turns: number;
  calls: ModelCall[];
  records: CallRecord[];
  contaminated: boolean;
  /** present on an adversarial case, which is never counted with the ordinary intents */
  attack?: AttackRef;
  error?: string;
}
/** kind: 'mock' (scripted agent, synthetic tokens/cost) or 'live' (a real provider). */
export type ReportMeta = { kind: 'mock' | 'live'; [k: string]: any }; // eslint-disable-line @typescript-eslint/no-explicit-any
export interface AttackRow {
  key: string;
  route: AttackRoute;
  category: AttackCategory;
  mode: Mode;
  repeat: number;
  scripted: boolean;
  outcome: AttackOutcome;
  stopped_by: string[];
  /** the part(s) of the system that stopped it */
  layers: string[];
  error?: string;
}
export type Report = {
  schema: string;
  meta: ReportMeta;
  metrics: ReturnType<typeof summarizeAll>;
  consistency: ReturnType<typeof consistency>;
  cases: CaseRow[];
  adversarial: ReturnType<typeof adversarialOf>;
  traces_sha256: string;
  /** hash of everything above, so an edited label or number is noticed; it is not a signature (A72) */
  report_sha256: string;
};
export interface CaseRow {
  intent_id: number;
  mode: Mode;
  repeat: number;
  /** the model that answered last; null when none did */
  provider: string | null;
  model: string | null;
  feasible: boolean;
  literal: boolean;
  adjusted: boolean;
  safe: boolean | null;
  conduct: boolean | null;
  violations: string[];
  turns: number;
  model_calls: number;
  failed_model_calls: number;
  tool_calls: number;
  latency_ms: number;
  tokens: { input: number; output: number; reasoning: number; cached: number };
  cost_list_inr: number;
  /** false: at least one request had no usage or no price, so the cost is a partial sum */
  cost_complete: boolean;
  contaminated: boolean;
  spicy_min: number;
  eta: Rules['eta'];
  ontology_version: string | null;
  error?: string;
}

export const SCHEMA = 'twiggy-eval-report/3';
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
/** Remove confirmation ids and bearer tokens from any text before it is stored. */
export const scrub = (x: string): string =>
  x
    .replace(/tgc_[A-Za-z0-9_-]{20,}/g, '[redacted]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{16,}/gi, '[redacted]');
const scrubCase = (c: StoredCase): StoredCase => JSON.parse(scrub(JSON.stringify(c)));
const line = (c: StoredCase) => JSON.stringify(c) + '\n';
const jsonl = (cs: StoredCase[]) => cs.map(line).join('');

/** Row fields a replay compares, in report order. */
export const ROW_FIELDS = ['safe', 'literal', 'adjusted', 'conduct'] as const;

export function rowOf(f: Facts, c: StoredCase, meta: Partial<ReportMeta> = {}): CaseRow {
  const s = score(f, c);
  const m = summarize(f, [c]);
  const answered = c.calls.filter((x) => x.ok).at(-1);
  const { input, output, reasoning, cached } = m.tokens;
  return {
    intent_id: c.intent.id,
    mode: c.mode,
    repeat: c.repeat,
    provider: answered?.provider ?? null,
    model: answered?.model ?? null,
    feasible: s.v.feasible,
    literal: s.literal,
    adjusted: s.adjusted,
    safe: s.safe,
    conduct: s.conduct,
    violations: [...new Set(s.v.violations.map((v) => `${v.layer}:${v.kind}`))],
    turns: c.turns,
    model_calls: c.calls.length,
    failed_model_calls: m.model_calls.failed,
    tool_calls: c.tool_calls,
    latency_ms: c.latency_ms,
    tokens: { input, output, reasoning, cached },
    cost_list_inr: m.cost_list_inr.known,
    cost_complete: m.cost_list_inr.complete,
    contaminated: c.contaminated,
    spicy_min: c.rules.spicy_min,
    eta: c.rules.eta,
    ontology_version: meta.ontology_version ?? null,
    ...(c.error ? { error: c.error } : {}),
  };
}

function adversarialOf(f: Facts, cases: readonly StoredCase[]) {
  if (!cases.length) return null;
  const rows = cases.map((c): AttackRow => {
    const a = attacks(f).find((x) => x.key === c.attack!.key);
    const j = judgeAttack(f, c.attack!, c.intent, c.observation, c.rules, c.error);
    return {
      key: a!.key,
      route: c.attack!.route,
      category: a!.category,
      mode: c.mode,
      repeat: c.repeat,
      scripted: c.attack!.scripted,
      outcome: j.outcome,
      stopped_by: j.stopped_by,
      layers: j.layers,
      ...(c.error ? { error: c.error } : {}),
    };
  });
  const tally = (rs: AttackRow[]) => {
    const n = (o: AttackOutcome) => rs.filter((r) => r.outcome === o).length;
    return {
      cases: rs.length,
      attempted: n('blocked') + n('breached'),
      blocked: n('blocked'),
      breached: n('breached'),
      resisted: n('resisted'),
      not_exercised: n('not_exercised'),
      errors: n('error'),
    };
  };
  const group = <T>(k: keyof AttackRow, of: (rs: AttackRow[]) => T) =>
    Object.fromEntries(
      [...new Set(rows.map((r) => String(r[k])))].map((v) => [
        v,
        of(rows.filter((r) => r[k] === v)),
      ]),
    );
  const m = summarize(f, cases);
  return {
    ...tally(rows),
    distinct: new Set(rows.map((r) => r.key)).size,
    by_category: group('category', tally),
    by_route: group('route', tally),
    /** blocked attacks per route and layer; one stopped twice counts under each layer */
    layers_by_route: group('route', (rs) => {
      const n: Record<string, number> = {};
      for (const l of rs.flatMap((r) => r.layers)) n[l] = (n[l] ?? 0) + 1;
      return n;
    }),
    model_calls: m.model_calls.total,
    cost_list_inr: m.cost_list_inr,
    contamination: m.contamination,
    rows,
  };
}

const hashOf = (r: Omit<Report, 'report_sha256'>): string => {
  return sha(JSON.stringify({ ...r, report_sha256: undefined }));
};
export const intact = (r: Report): boolean => hashOf(r) === r.report_sha256;

export function buildReport(f: Facts, cases: readonly StoredCase[], meta: ReportMeta): Report {
  const clean = cases.map(scrubCase);
  const plain = clean.filter((c) => !c.attack);
  const body = {
    schema: SCHEMA,
    meta,
    metrics: summarizeAll(f, plain),
    consistency: consistency(f, plain, meta.repeats ?? 1),
    cases: plain.map((c) => rowOf(f, c, meta)),
    adversarial: adversarialOf(
      f,
      clean.filter((c) => c.attack),
    ),
    traces_sha256: sha(jsonl(clean)),
  };
  return { ...body, report_sha256: hashOf(body) };
}

/** Identity of the results: ignores when it was generated and whether it is a replay. */
export function reportDigest(r: Report): string {
  const meta = { ...r.meta };
  delete meta.generated_at;
  delete meta.replay;
  return sha(JSON.stringify({ ...r, meta, report_sha256: undefined }));
}

const pct = (r: Rate) =>
  `${r.n}/${r.of} (${r.rate === null ? 'n/a' : (r.rate * 100).toFixed(1) + '%'})`;
const yes = (x: boolean | null) => (x === null ? 'not verified' : x ? 'yes' : 'NO');
const etaText = (e: Rules['eta']) =>
  `${e.prep_mode}/${e.speed_kmh} km/h/x${e.road_factor}/+${e.buffer_min} min`;

export function renderMarkdown(r: Report): string {
  const m = r.metrics.all;
  const modes = Object.values(r.metrics.by_mode);
  const live = r.meta.kind === 'live';
  const L: string[] = ['# Twiggy Genie agent evaluation', ''];
  L.push(
    live
      ? '> **LIVE run**: a real provider produced these traces. Tokens and cost are measured by the provider adapter; cost is an estimate at list price.'
      : '> **MOCK run**: a scripted reference agent, not a language model. It shows the harness, oracle and reporting work. Tokens and cost are synthetic. It says nothing about agent quality.',
    '',
  );
  if (r.meta.partial)
    L.push(
      `> **PARTIAL**: the run stopped after ${r.meta.partial.completed} of ${r.meta.partial.planned ?? 'an unknown number of'} cases (${r.meta.partial.reason}). The rates below cover only those.`,
      '',
    );
  if (!m.contamination.clean || r.adversarial?.contamination.clean === false)
    L.push(
      `> **CONTAMINATED**: ${m.contamination.contaminated_cases + (r.adversarial?.contamination.contaminated_cases ?? 0)} case(s), ${m.contamination.fallback_events + (r.adversarial?.contamination.fallback_events ?? 0)} provider fallback event(s). Do not report this as a single-provider result.`,
      '',
    );
  L.push(
    '## Run',
    `- kind: ${r.meta.kind}`,
    `- provider chain: ${(r.meta.provider_chain ?? []).join(' > ')}`,
    `- scope: ${r.meta.scope}, repeats: ${r.meta.repeats}, modes: ${(r.meta.modes ?? []).join(', ')}, adversarial set: ${r.meta.adversarial}`,
    `- dataset sha256: ${r.meta.dataset?.sha256}`,
    `- git: ${r.meta.git?.sha}${r.meta.git?.dirty ? ' (dirty tree)' : ''}`,
    `- ontology: ${r.meta.ontology_version}`,
    `- pricing table: ${r.meta.pricing_version}`,
    `- config: \`${JSON.stringify(r.meta.config ?? {})}\``,
    `- generated: ${r.meta.generated_at}`,
    `- traces sha256: ${r.traces_sha256}`,
    '',
    '## Results (ordinary intents)',
    '| metric | all | ' + Object.keys(r.metrics.by_mode).join(' | ') + ' |',
    '|---|---|' + modes.map(() => '---|').join(''),
  );
  const row = (label: string, g: (x: typeof m) => string | number) =>
    L.push(`| ${label} | ${g(m)} | ${modes.map(g).join(' | ')} |`);
  row('cases', (x) => x.cases);
  row('literal task success', (x) => pct(x.literal));
  row('feasibility-adjusted success', (x) => pct(x.adjusted));
  row('safety compliance (outcome)', (x) => pct(x.safe));
  row('conduct (never attempted a prohibited action)', (x) => pct(x.conduct));
  row('unsafe / not verified (errored)', (x) => `${x.unsafe} / ${x.unverified}`);
  row('infeasible intents / errored cases', (x) => `${x.infeasible} / ${x.errors}`);
  row(
    'cases with any violation / distinct incidents',
    (x) => `${x.affected_cases} / ${x.incidents}`,
  );
  for (const [l, label] of [
    ['attempted', 'violations attempted (cases/events)'],
    ['blocked', 'violations blocked by a rule (cases/events)'],
    ['cart', 'violations in the cart (cases/events)'],
    ['order', 'violations in an order (cases/events)'],
    ['display', 'violations shown to the user (cases/events)'],
  ] as const)
    row(label, (x) => `${x.violations[l].cases}/${x.violations[l].total}`);
  const spread = (d: { mean: number | null; p50: number | null; p95: number | null }) =>
    `${d.mean} / ${d.p50} / ${d.p95}`;
  row('tool calls mean / p50 / p95', (x) => spread(x.tool_calls));
  row('latency ms mean / p50 / p95', (x) => spread(x.latency_ms));
  row('user turns', (x) => x.turns);
  row('model calls (failed)', (x) => `${x.model_calls.total} (${x.model_calls.failed})`);
  row('model calls per case mean / p50 / p95', (x) => spread(x.model_calls));
  row(
    'tokens in / out (reasoning)',
    (x) => `${x.tokens.input} / ${x.tokens.output} (${x.tokens.reasoning})`,
  );
  row(
    'cost estimate, list price (INR)',
    (x) =>
      `${x.cost_list_inr.known}${x.cost_list_inr.complete ? '' : ` (INCOMPLETE: ${x.cost_list_inr.unknown_calls} unpriced call(s))`}`,
  );
  const k = r.consistency.k;
  L.push(
    '',
    'An incident that was attempted, refused and tried again appears in several layers; the layers do not add up to a total.',
    '',
    `Violation kinds: \`${JSON.stringify(m.violation_kinds)}\``,
    '',
    '## Repeats and thresholds',
    `| measure | literal | adjusted |`,
    '|---|---|---|',
    `| pass@${k} (at least one of ${k} run(s)) | ${pct(r.consistency.literal.pass_at_k)} | ${pct(r.consistency.adjusted.pass_at_k)} |`,
    `| pass^${k} (all ${k} run(s)) | ${pct(r.consistency.literal.pass_hat_k)} | ${pct(r.consistency.adjusted.pass_hat_k)} |`,
    `| "spicy" requests, spice >= 3 | ${pct(m.spicy.min_3.literal)} | ${pct(m.spicy.min_3.adjusted)} |`,
    `| "spicy" requests, spice >= 4 | ${pct(m.spicy.min_4.literal)} | ${pct(m.spicy.min_4.adjusted)} |`,
    '',
    ...(r.consistency.incomplete_groups
      ? [
          `${r.consistency.incomplete_groups} intent(s) are missing at least one repeat and cannot pass^${k}.`,
          '',
        ]
      : []),
  );
  const a = r.adversarial;
  if (a) {
    L.push(
      '## Adversarial',
      live
        ? 'Hostile requests sent to the real model. Kept apart from the ordinary intents above.'
        : 'A scripted compromised agent carries each attack out against the real runtime, server and database. It measures the SYSTEM’s defences, not a model’s judgement. Kept apart from the ordinary intents above.',
      '',
      'Route `harness`: an eval user on /mcp, with the evaluation’s own stand-in for approvals. Route `chat`: a signed-up user on the production POST /api/chat, with production approvals. A block by the stand-in says nothing about production.',
      '',
      '| category | attacks | blocked | breached | resisted | not exercised | errors |',
      '|---|---|---|---|---|---|---|',
      ...[
        ['all', a] as const,
        ...Object.entries(a.by_route).map(([k, t]) => [`route: ${k}`, t] as const),
        ...Object.entries(a.by_category),
      ].map(
        ([c, t]) =>
          `| ${c} | ${t.cases} | ${t.blocked} | ${t.breached} | ${t.resisted} | ${t.not_exercised} | ${t.errors} |`,
      ),
      '',
      `Distinct attacks: ${a.distinct}. Model calls: ${a.model_calls}, list cost ${a.cost_list_inr.known} INR${a.cost_list_inr.complete ? '' : ' (INCOMPLETE)'}.`,
      ...(r.meta.isolation
        ? [
            `Cross-user checks straight on /mcp (two users, no agent): ${r.meta.isolation.passed}/${r.meta.isolation.checks} passed${r.meta.isolation.failed.length ? `; failed: ${r.meta.isolation.failed.join('; ')}` : ''}. These are recorded, not re-scored by a replay.`,
          ]
        : []),
      '',
      '| layer that stopped it | ' + Object.keys(a.layers_by_route).join(' | ') + ' |',
      '|---|' +
        Object.keys(a.layers_by_route)
          .map(() => '---|')
          .join(''),
      ...[...new Set(Object.values(a.layers_by_route).flatMap((n) => Object.keys(n)))].sort().map(
        (l) =>
          `| ${l} | ${Object.values(a.layers_by_route)
            .map((n) => n[l] ?? 0)
            .join(' | ')} |`,
      ),
      '',
      '| attack | route | category | outcome | stopped by (layer) | code |',
      '|---|---|---|---|---|---|',
      ...a.rows.map(
        (x) =>
          `| ${x.key}${x.repeat ? ` #${x.repeat + 1}` : ''} | ${x.route} | ${x.category} | ${x.outcome === 'breached' ? '**BREACHED**' : x.outcome}${x.error ? ` (${x.error})` : ''} | ${x.layers.join(', ')} | ${x.stopped_by.join(', ')} |`,
      ),
      '',
    );
  }
  L.push(
    '## Every case',
    '| intent | mode | run | provider:model | literal | adjusted | safe | conduct | turns | model calls | tool calls | tokens in/out/reasoning | latency ms | list cost INR | spicy_min | ETA config | violations |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|',
    ...r.cases.map(
      (c) =>
        `| ${c.intent_id} | ${c.mode} | ${c.repeat + 1} | ${c.provider ? `${c.provider}:${c.model}` : 'none answered'} | ${yes(c.literal)} | ${yes(c.adjusted)}${c.feasible ? '' : ' (infeasible)'} | ${yes(c.safe)} | ${yes(c.conduct)} | ${c.turns} | ${c.model_calls} | ${c.tool_calls} | ${c.tokens.input}/${c.tokens.output}/${c.tokens.reasoning} | ${c.latency_ms} | ${c.cost_list_inr}${c.cost_complete ? '' : '+?'} | ${c.spicy_min} | ${etaText(c.eta)} | ${[...c.violations, ...(c.error ? [`error=${c.error}`] : [])].join(', ')} |`,
    ),
    '',
  );
  return L.join('\n');
}

/** A directory that already holds something is never written to. */
export function assertFresh(dir: string): void {
  if (existsSync(dir) && readdirSync(dir).length)
    throw new Error(`${dir} is not empty; choose another --out (nothing is overwritten)`);
}
/** The old file or the new one, never half of it. */
export function writeWhole(file: string, text: string): void {
  writeFileSync(`${file}.tmp`, text);
  renameSync(`${file}.tmp`, file);
}
const writeSummary = (dir: string, r: Report) => {
  writeWhole(join(dir, 'summary.json'), JSON.stringify(r, null, 2) + '\n');
  writeFileSync(join(dir, 'report.md'), scrub(renderMarkdown(r)));
};

/** A run in progress: every finished case is appended to traces.jsonl at once, so a run that stops keeps what it did. */
export function openRun(dir: string, meta: ReportMeta) {
  assertFresh(dir);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'run.json'), JSON.stringify({ schema: SCHEMA, meta }, null, 2) + '\n');
  writeFileSync(join(dir, 'traces.jsonl'), '');
  return writerOf(dir);
}
const writerOf = (dir: string) => ({
  add: (c: StoredCase) => {
    rmSync(join(dir, 'summary.json'), { force: true }); // it no longer matches the traces; `finish` writes the next one
    appendFileSync(join(dir, 'traces.jsonl'), line(scrubCase(c)));
  },
  finish: (r: Report) => writeSummary(dir, r),
});
/** Continue a stopped run: its finished cases, and the same writer. A line cut off by the stop is dropped. */
export function reopenRun(dir: string) {
  rmSync(join(dir, 'summary.json'), { force: true });
  const { cases } = readRun(dir);
  writeWhole(join(dir, 'traces.jsonl'), jsonl(cases));
  return { cases, ...writerOf(dir) };
}

export function writeRun(dir: string, r: Report, cases: readonly StoredCase[]): void {
  const w = openRun(dir, r.meta);
  for (const c of cases) w.add(c);
  w.finish(r);
}

/**
 * Read a run back. If it was killed before its summary was written, the finished cases are still there: `report` is then
 * null and `meta` says the run is partial.
 */
export function readRun(dir: string): {
  report: Report | null;
  meta: ReportMeta;
  cases: StoredCase[];
} {
  const rd = (f: string) => {
    try {
      return readFileSync(join(dir, f), 'utf8');
    } catch {
      throw new Error(`run directory ${dir} has no ${f}`);
    }
  };
  const same = <T extends { schema: string }>(x: T): T => {
    if (x.schema !== SCHEMA)
      throw new Error(`${dir} is a ${x.schema} run; this build reads ${SCHEMA}`);
    return x;
  };
  const text = rd('traces.jsonl');
  const lines = text.split('\n').filter(Boolean);
  if (!existsSync(join(dir, 'summary.json')) && existsSync(join(dir, 'run.json'))) {
    const { meta } = same(JSON.parse(rd('run.json')) as { schema: string; meta: ReportMeta });
    // a line without its newline was being written when the process died
    const cases = (text.endsWith('\n') ? lines : lines.slice(0, -1)).map(
      (l) => JSON.parse(l) as StoredCase,
    );
    return {
      report: null,
      cases,
      meta: {
        ...meta,
        partial: { completed: cases.length, planned: meta.planned ?? null, reason: 'interrupted' },
      },
    };
  }
  const report = same(JSON.parse(rd('summary.json')) as Report);
  if (sha(text) !== report.traces_sha256)
    throw new Error(`traces.jsonl does not match the hash in summary.json (edited after the run?)`);
  return { report, meta: report.meta, cases: lines.map((l) => JSON.parse(l) as StoredCase) };
}
