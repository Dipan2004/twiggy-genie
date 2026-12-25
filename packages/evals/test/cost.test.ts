import { describe, expect, it } from 'vitest';
import { attacks } from '../src/attacks.js';
import { estimateRun, plannedCases } from '../src/cost.js';
import { facts } from './fixtures.js';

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
    // 2 retries = 3 attempts of every request
    expect(e.calls_high).toBe(50 * 6 * 8 * 3);
    expect(e.cost_high_inr).toBeCloseTo(7200 * 1.4, 6);
    expect(e.cost_high_inr).toBeGreaterThan(e.cost_typical_inr);
  });

  it('a second model adds one more request per turn, not a second whole turn: a model given up on is not used again', () => {
    const two = { ...base, chain: [...base.chain, { provider: 'u', model: 'm' }] };
    const e = estimateRun(two);
    expect(e.calls_high).toBe(50 * 6 * 3 * (8 + 1));
    // INR 1.4 per request of p:m, 1.12 of u:m: the dearest answers all 8 steps, the other is given up once
    expect(e.cost_high_inr).toBeCloseTo(900 * (8 * 1.4 + 1.12), 4);
  });

  it('it never claims to be an upper bound, and says why', () => {
    const e = estimateRun(base);
    expect(e).not.toHaveProperty('cost_max_inr');
    expect(e.limits).toMatch(/not an upper bound/i);
    expect(e.limits).toMatch(/history/i);
  });

  it('an attack runs in one mode, once on each of the two routes', () => {
    expect(estimateRun({ ...base, attacks: 46, repeats: 2 }).cases_total).toBe(2 * (50 + 46 * 2));
    const n = attacks(facts).length;
    expect(plannedCases({ cases: 25, modes: 2, repeats: 1, attacks: n })).toBe(148);
    expect(plannedCases({ cases: 40, modes: 2, repeats: 1, attacks: n })).toBe(178);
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
