import { costListInr, PRICING } from '@twiggy/llm';
import type { PricingTable } from '@twiggy/llm';

export interface Assume {
  callsPerCase: number;
  inputTokensPerCall: number;
  outputTokensPerCall: number;
  /** a long conversation's request; the real one has no fixed limit */
  heavyInputTokensPerCall: number;
}
/** Configurable assumptions (docs/ASSUMPTIONS.md A63), not measurements. */
export const DEFAULT_ASSUME: Assume = {
  callsPerCase: 8,
  inputTokensPerCall: 6000,
  outputTokensPerCall: 400,
  heavyInputTokensPerCall: 12000,
};

export interface EstimateIn {
  cases: number;
  repeats: number;
  modes: number;
  /** cases that run in one mode only (the attacks) */
  single_mode_cases?: number;
  chain: { provider: string; model: string }[];
  maxSteps: number;
  maxTurns: number;
  maxOutputTokens: number;
  /** retries of one model before the next one is tried (the adapter's default is 2) */
  maxRetries: number;
  assume?: Assume;
  pricing?: PricingTable;
}

/** Dry-run only: arithmetic on assumptions and list prices. Makes no model call. The typical figure prices a chain at its dearest member; an unpriced member makes the cost null, never 0. */
export function estimateRun(o: EstimateIn) {
  const a = o.assume ?? DEFAULT_ASSUME;
  const pricing = o.pricing ?? PRICING;
  const total = o.repeats * (o.cases * o.modes + (o.single_mode_cases ?? 0));
  const calls_typical = total * a.callsPerCase;
  // a failed attempt repeats the whole turn, and every chain member may be walked (a cut-off answer is billed, then replaced)
  const perMember = total * o.maxTurns * o.maxSteps * (1 + o.maxRetries);
  const pricing_missing = o.chain
    .filter((m) => !pricing.models[`${m.provider}:${m.model}`])
    .map((m) => `${m.provider}:${m.model}`);
  const prices = (input: number, output: number) =>
    pricing_missing.length
      ? null
      : o.chain.map(
          (m) =>
            costListInr(m.provider, m.model, { input, cached: 0, output }, pricing) ?? Infinity,
        );
  const t = prices(a.inputTokensPerCall, a.outputTokensPerCall);
  const x = prices(a.heavyInputTokensPerCall, o.maxOutputTokens);
  return {
    label: 'ESTIMATE at list price from stated assumptions; not a measurement and not a quote',
    model_calls_made: 0,
    cases_total: total,
    calls_typical,
    calls_high: perMember * o.chain.length,
    cost_typical_inr: t && calls_typical * Math.max(...t),
    cost_high_inr: x && perMember * x.reduce((s, y) => s + y, 0),
    limits:
      'The high figure is not an upper bound: input tokens per call are an assumption, and the history sent with each call grows with the conversation and the size of tool results. Only a per-request budget guard can enforce a cap.',
    pricing_missing,
    pricing_version: pricing.version,
    assumptions: {
      ...a,
      maxSteps: o.maxSteps,
      maxTurns: o.maxTurns,
      maxRetries: o.maxRetries,
      maxOutputTokens: o.maxOutputTokens,
    },
  };
}
