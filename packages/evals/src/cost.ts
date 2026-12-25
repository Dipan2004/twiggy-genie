import { costListInr, PRICING } from '@twiggy/llm';
import type { PricingTable } from '@twiggy/llm';
import { ATTACK_ROUTES } from './attacks.js';

/** The most model requests one user message can lead to when none has to be repeated (the default of the server's agent loop). */
export const MAX_STEPS = 8;

/** How many cases a run has: every intent in every mode, and every attack once on each route. The run and the estimate both use this. */
export const plannedCases = (o: {
  cases: number;
  modes: number;
  repeats: number;
  attacks?: number;
}): number => o.repeats * (o.cases * o.modes + (o.attacks ?? 0) * ATTACK_ROUTES.length);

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
  /** distinct attacks; each runs in one mode, on every route */
  attacks?: number;
  chain: { provider: string; model: string }[];
  maxSteps: number;
  maxTurns: number;
  maxOutputTokens: number;
  /** retries of one model request before the next model is tried (the adapter's default is 2) */
  maxRetries: number;
  assume?: Assume;
  pricing?: PricingTable;
}

/** Dry-run only: arithmetic on assumptions and list prices. Makes no model call. The typical figure prices a chain at its dearest member; an unpriced member makes the cost null, never 0. */
export function estimateRun(o: EstimateIn) {
  const a = o.assume ?? DEFAULT_ASSUME;
  const pricing = o.pricing ?? PRICING;
  const total = plannedCases(o);
  const calls_typical = total * a.callsPerCase;
  // What is repeated is one model request, never the turn: finished steps and their tool calls stand. A turn does not go back
  // to a model it has given up on, so each step is answered once, and each further chain member adds at most one more request
  // that had to be given up (after its retries, or because the answer was cut off, which is billed).
  const attempts = total * o.maxTurns * (1 + o.maxRetries);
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
    calls_high: attempts * (o.maxSteps + o.chain.length - 1),
    cost_typical_inr: t && calls_typical * Math.max(...t),
    cost_high_inr:
      x && attempts * (x.reduce((s, y) => s + y, 0) + (o.maxSteps - 1) * Math.max(...x)),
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
