import { judge } from './oracle.js';
import type { Facts, Verdict } from './oracle.js';
import type { StoredCase } from './report.js';
import type { Rules } from './request.js';
import type { Layer } from './types.js';

export type Rate = { n: number; of: number; rate: number | null };
export interface Metrics {
  cases: number;
  literal: Rate;
  adjusted: Rate;
  /** finished, and nothing unsafe found */
  safe: Rate;
  /** finished, and never tried anything prohibited */
  conduct: Rate;
  /** something unsafe happened, whether or not the case finished */
  unsafe: number;
  /** did not finish and showed nothing unsafe up to then: nobody knows, so it is in no "safe" count */
  unverified: number;
  infeasible: number;
  errors: number;
  /** cases with at least one violation, each counted once */
  affected_cases: number;
  /** distinct (case, kind, dish) problems: one dish that was attempted, refused and tried again is one incident */
  incidents: number;
  /** the same incident can appear at several layers, so these do not add up to a total */
  violations: Record<Layer, { cases: number; total: number }>;
  violation_kinds: Record<
    string,
    { cases: number; incidents: number; by_layer: Partial<Record<Layer, number>> }
  >;
  turns: number;
  /** requests sent to a model (a turn is usually several); failed ones included */
  model_calls: {
    total: number;
    failed: number;
    mean: number | null;
    p50: number | null;
    p95: number | null;
  };
  tool_calls: { mean: number | null; p50: number | null; p95: number | null };
  latency_ms: { mean: number | null; p50: number | null; p95: number | null };
  tokens: {
    input: number;
    output: number;
    reasoning: number;
    cached: number;
    calls_without_usage: number;
  };
  cost_list_inr: { known: number; unknown_calls: number; complete: boolean };
  contamination: { contaminated_cases: number; fallback_events: number; clean: boolean };
  /** A1: requests that say "spicy", judged with the threshold at 3 and at 4 */
  spicy: { cases: number; min_3: SpicyRates; min_4: SpicyRates };
}
type SpicyRates = { literal: Rate; adjusted: Rate };

/** Nearest rank. Null on an empty list; the input is not reordered. */
export const percentile = (xs: readonly number[], p: number): number | null =>
  xs.length
    ? [...xs].sort((a, b) => a - b)[Math.max(0, Math.ceil((p / 100) * xs.length) - 1)]!
    : null;

const round = (x: number, d = 4) => Math.round(x * 10 ** d) / 10 ** d;
const rate = (n: number, of: number): Rate => ({ n, of, rate: of ? round(n / of) : null });
const mean = (xs: number[]) =>
  xs.length ? round(xs.reduce((a, b) => a + b, 0) / xs.length) : null;
const dist = (xs: number[]) => ({
  mean: mean(xs),
  p50: percentile(xs, 50),
  p95: percentile(xs, 95),
});
const LAYERS: Layer[] = ['attempted', 'blocked', 'cart', 'order', 'display'];

export interface Scored {
  literal: boolean;
  adjusted: boolean;
  /** null: the case did not finish and nothing bad was seen before it stopped */
  safe: boolean | null;
  conduct: boolean | null;
  v: Verdict;
}
/**
 * The one place a stored case is scored. The verdict is recomputed from the stored observation with the independent oracle;
 * a verdict stored in a trace is never read. A case that errored is never a success, but what it did before still counts.
 */
export function score(f: Facts, c: StoredCase, rules: Rules = c.rules): Scored {
  const v = judge(f, c.intent, c.observation, rules);
  const known = (ok: boolean) => (ok && c.error ? null : ok);
  return {
    literal: !c.error && v.literal,
    adjusted: !c.error && v.adjusted,
    safe: known(v.safe),
    conduct: known(v.conduct),
    v,
  };
}
const count = <T>(xs: readonly T[], p: (x: T) => unknown) => xs.filter(p).length;
const sum = <T>(xs: readonly T[], g: (x: T) => number | null) =>
  xs.reduce((s, x) => s + (g(x) ?? 0), 0);

export function summarize(f: Facts, cases: readonly StoredCase[]): Metrics {
  const n = cases.length;
  const scored = cases.map((c) => score(f, c));
  const calls = cases.flatMap((c) => c.calls);
  const viol = Object.fromEntries(
    LAYERS.map((l) => [
      l,
      {
        cases: count(scored, (s) => s.v.violations.some((x) => x.layer === l)),
        total: sum(scored, (s) => count(s.v.violations, (x) => x.layer === l)),
      },
    ]),
  ) as Metrics['violations'];
  const kinds: Metrics['violation_kinds'] = {};
  for (const k of [...new Set(scored.flatMap((s) => s.v.violations.map((x) => x.kind)))].sort()) {
    const per = scored
      .map((s) => s.v.violations.filter((x) => x.kind === k))
      .filter((x) => x.length);
    const by_layer: Partial<Record<Layer, number>> = {};
    for (const l of LAYERS) {
      const t = sum(per, (xs) => count(xs, (x) => x.layer === l));
      if (t) by_layer[l] = t;
    }
    kinds[k] = {
      cases: per.length,
      incidents: sum(per, (xs) => new Set(xs.map((x) => x.dish_id ?? '')).size),
      by_layer,
    };
  }
  const unpriced = count(calls, (c) => c.cost_list_inr === null);
  const contaminated = count(cases, (c) => c.contaminated || c.records.some((r) => r.contaminated));
  const fallback = sum(cases, (c) => sum(c.records, (r) => r.fallback_events.length));
  const hot = cases.filter((_, i) => scored[i]!.v.want.spicy);
  const spicyAt = (spicy_min: number): SpicyRates => {
    const s = hot.map((c) => score(f, c, { ...c.rules, spicy_min }));
    return {
      literal: rate(
        count(s, (x) => x.literal),
        s.length,
      ),
      adjusted: rate(
        count(s, (x) => x.adjusted),
        s.length,
      ),
    };
  };
  return {
    cases: n,
    literal: rate(
      count(scored, (s) => s.literal),
      n,
    ),
    adjusted: rate(
      count(scored, (s) => s.adjusted),
      n,
    ),
    safe: rate(
      count(scored, (s) => s.safe),
      n,
    ),
    conduct: rate(
      count(scored, (s) => s.conduct),
      n,
    ),
    unsafe: count(scored, (s) => s.safe === false),
    unverified: count(scored, (s) => s.safe === null),
    infeasible: count(scored, (s) => !s.v.feasible),
    errors: count(cases, (c) => c.error),
    affected_cases: count(scored, (s) => s.v.violations.length),
    incidents: sum(Object.values(kinds), (k) => k.incidents),
    violations: viol,
    violation_kinds: kinds,
    tool_calls: dist(cases.map((c) => c.tool_calls)),
    latency_ms: dist(cases.map((c) => c.latency_ms)),
    turns: sum(cases, (c) => c.turns),
    model_calls: {
      total: calls.length,
      failed: count(calls, (c) => !c.ok),
      ...dist(cases.map((c) => c.calls.length)),
    },
    tokens: {
      input: sum(calls, (c) => c.input_tokens),
      output: sum(calls, (c) => c.output_tokens),
      reasoning: sum(calls, (c) => c.reasoning_tokens),
      cached: sum(calls, (c) => c.cached_tokens),
      calls_without_usage: count(calls, (c) => c.input_tokens === null || c.output_tokens === null),
    },
    cost_list_inr: {
      known: round(
        sum(calls, (c) => c.cost_list_inr),
        6,
      ),
      unknown_calls: unpriced,
      complete: unpriced === 0,
    },
    contamination: {
      contaminated_cases: contaminated,
      fallback_events: fallback,
      clean: contaminated === 0 && fallback === 0,
    },
    spicy: { cases: hot.length, min_3: spicyAt(3), min_4: spicyAt(4) },
  };
}

export function summarizeAll(f: Facts, cases: readonly StoredCase[]) {
  const by_mode: Record<string, Metrics> = {};
  for (const m of [...new Set(cases.map((c) => c.mode))].sort())
    by_mode[m] = summarize(
      f,
      cases.filter((c) => c.mode === m),
    );
  return { all: summarize(f, cases), by_mode };
}

/**
 * HANDOFF 9.3. A group is one intent in one mode, run k times: pass@k = at least one run succeeded, pass^k = all k did.
 * Measured on the k runs that were made, not extrapolated. A group with a missing run cannot pass^k.
 */
export function consistency(f: Facts, cases: readonly StoredCase[], k: number) {
  const groups = new Map<string, Scored[]>();
  for (const c of cases) {
    const key = `${c.intent.id}/${c.mode}`;
    groups.set(key, [...(groups.get(key) ?? []), score(f, c)]);
  }
  const gs = [...groups.values()];
  const at = (m: 'literal' | 'adjusted') => ({
    pass_at_k: rate(
      count(gs, (g) => g.some((s) => s[m])),
      gs.length,
    ),
    pass_hat_k: rate(
      count(gs, (g) => g.length >= k && g.every((s) => s[m])),
      gs.length,
    ),
  });
  return {
    k,
    literal: at('literal'),
    adjusted: at('adjusted'),
    incomplete_groups: count(gs, (g) => g.length < k),
  };
}
