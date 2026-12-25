import { describe, expect, it } from 'vitest';
import { estimateRun } from '../src/cost.js';

const pricing = {
  version: 't',
  usd_inr: { rate: 80 },
  models: {
    'p:m': { currency: 'INR', input: 100, cached_input: null, output: 200, verified: false },
    'u:m': { currency: 'USD', input: 1, cached_input: null, output: 2, verified: false },
  },
};
const base = {
  cases: 25,
  repeats: 1,
  modes: 2,
  chain: [{ provider: 'p', model: 'm' }],
  maxSteps: 8,
  maxTurns: 6,
  maxOutputTokens: 1000,
  maxRetries: 2,
  assume: {
    callsPerCase: 8,
    inputTokensPerCall: 6000,
    outputTokensPerCall: 400,
    heavyInputTokensPerCall: 12000,
  },
  pricing,
};

describe('dry-run cost estimate (before any live execution)', () => {
  it('typical: cases x repeats x modes x calls, at the assumed tokens and the list price', () => {
    const e = estimateRun(base);
    expect(e.cases_total).toBe(50);
    expect(e.calls_typical).toBe(50 * 8);
    // 400 calls x (6000 in x 100/M + 400 out x 200/M) = 400 x (0.6 + 0.08)
    expect(e.cost_typical_inr).toBeCloseTo(400 * 0.68, 6);
  });

  it('high scenario: every turn, every step, every retry, each call at the assumed heavy tokens', () => {
    const e = estimateRun(base);
    // 2 retries = 3 attempts of a whole turn
    expect(e.calls_high).toBe(50 * 6 * 8 * 3);
    expect(e.cost_high_inr).toBeCloseTo(7200 * 1.4, 6);
    expect(e.cost_high_inr).toBeGreaterThan(e.cost_typical_inr);
  });

  it('a billed fallback is added, not swapped in: every member of the chain may be walked', () => {
    const two = { ...base, chain: [...base.chain, { provider: 'u', model: 'm' }] };
    const e = estimateRun(two);
    expect(e.calls_high).toBe(7200 * 2);
    expect(e.cost_high_inr).toBeCloseTo(7200 * 1.4 + 7200 * ((12000 + 2000) / 1e6) * 80, 4);
  });

  it('it never claims to be an upper bound, and says why', () => {
    const e = estimateRun(base);
    expect(e).not.toHaveProperty('cost_max_inr');
    expect(e.limits).toMatch(/not an upper bound/i);
    expect(e.limits).toMatch(/history/i);
  });

  it('attacks run in one mode each', () => {
    expect(estimateRun({ ...base, single_mode_cases: 46, repeats: 2 }).cases_total).toBe(
      2 * (50 + 46),
    );
  });

  it('repeats and modes scale it linearly', () => {
    const one = estimateRun({ ...base, repeats: 1, modes: 1 });
    const six = estimateRun({ ...base, repeats: 3, modes: 2 });
    expect(six.calls_typical).toBe(one.calls_typical * 6);
    expect(six.cost_high_inr).toBeCloseTo(one.cost_high_inr * 6, 6);
  });

  it('a USD price is converted at the table rate', () => {
    const e = estimateRun({ ...base, chain: [{ provider: 'u', model: 'm' }] });
    expect(e.cost_typical_inr).toBeCloseTo(400 * ((6000 * 1 + 400 * 2) / 1e6) * 80, 6);
  });

  it('a model with no price: the cost is null and flagged, never 0', () => {
    const e = estimateRun({ ...base, chain: [{ provider: 'x', model: 'nope' }] });
    expect(e.cost_typical_inr).toBeNull();
    expect(e.cost_high_inr).toBeNull();
    expect(e.pricing_missing).toEqual(['x:nope']);
  });

  it('the typical figure prices a chain at its dearest member, wherever it stands', () => {
    const e = estimateRun({
      ...base,
      chain: [
        { provider: 'u', model: 'm' },
        { provider: 'p', model: 'm' },
      ],
    });
    expect(e.cost_typical_inr).toBeCloseTo(estimateRun(base).cost_typical_inr, 6);
  });

  it('it is labelled an estimate with its assumptions, and says it made no call', () => {
    const e = estimateRun(base);
    expect(e.label).toMatch(/estimate/i);
    expect(e.assumptions).toMatchObject({ callsPerCase: 8, inputTokensPerCall: 6000 });
    expect(e.model_calls_made).toBe(0);
  });
});
