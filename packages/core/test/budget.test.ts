import { describe, expect, it } from 'vitest';
import {
  DEFAULT_HIGH_VALUE_THRESHOLD_INR,
  checkConfirmations,
  classifyCapChange,
  evaluateBudget,
  formatInr,
  highValueThresholdFromEnv,
} from '../src/index.js';

type Row = [string, number, number | null, number | null, Record<string, unknown>];
// [name, total, L1 profile, L2 order cap, expected]
const rows: Row[] = [
  [
    'no budgets, small',
    100,
    null,
    null,
    {
      ok: true,
      effective_cap_inr: null,
      cap_source: 'NONE',
      needs_over_budget_ok: false,
      needs_high_value_ok: false,
    },
  ],
  [
    'L1 only, under',
    400,
    500,
    null,
    { ok: true, effective_cap_inr: 500, cap_source: 'PROFILE_BUDGET', needs_over_budget_ok: false },
  ],
  ['L1 only, exactly at cap', 500, 500, null, { ok: true, effective_cap_inr: 500 }],
  [
    'L1 only, one rupee over',
    501,
    500,
    null,
    {
      ok: false,
      code: 'BLOCKED_BY_CAP',
      effective_cap_inr: 500,
      over_by_inr: 1,
      cap_source: 'PROFILE_BUDGET',
    },
  ],
  [
    'L2 only, under',
    250,
    null,
    300,
    { ok: true, effective_cap_inr: 300, cap_source: 'ORDER_CAP', needs_over_budget_ok: false },
  ],
  [
    'L2 only, over (P0-19: cap 300, cart 320)',
    320,
    null,
    300,
    {
      ok: false,
      code: 'BLOCKED_BY_CAP',
      effective_cap_inr: 300,
      over_by_inr: 20,
      cap_source: 'ORDER_CAP',
    },
  ],
  [
    'L2 < L1: L2 wins and is hard',
    400,
    500,
    300,
    { ok: false, code: 'BLOCKED_BY_CAP', effective_cap_inr: 300, cap_source: 'ORDER_CAP' },
  ],
  [
    'L2 < L1, under L2',
    300,
    500,
    300,
    { ok: true, effective_cap_inr: 300, needs_over_budget_ok: false },
  ],
  ['L2 == L1', 500, 500, 500, { ok: true, effective_cap_inr: 500, needs_over_budget_ok: false }],
  [
    'L2 > L1, total under L1 still sets needs_over_budget_ok (spec: L2 > L1)',
    200,
    500,
    800,
    { ok: true, effective_cap_inr: 800, needs_over_budget_ok: true },
  ],
  [
    'L2 > L1, total between L1 and L2',
    700,
    500,
    800,
    { ok: true, effective_cap_inr: 800, needs_over_budget_ok: true },
  ],
  [
    'L2 > L1, total above L2 is STILL blocked',
    801,
    500,
    800,
    { ok: false, code: 'BLOCKED_BY_CAP', effective_cap_inr: 800, over_by_inr: 1 },
  ],
  [
    'L2 set, no L1: needs_over_budget_ok stays false',
    100,
    null,
    800,
    { ok: true, needs_over_budget_ok: false },
  ],
  ['zero total', 0, 500, null, { ok: true, needs_high_value_ok: false }],
  [
    '2000 exactly: no high-value (P0-22)',
    2000,
    null,
    null,
    { ok: true, needs_high_value_ok: false },
  ],
  [
    '2001: high-value (P0-22)',
    2001,
    null,
    null,
    { ok: true, needs_high_value_ok: true, high_value_threshold_inr: 2000 },
  ],
  [
    '2001 with cap 2500',
    2001,
    null,
    2500,
    { ok: true, needs_high_value_ok: true, effective_cap_inr: 2500 },
  ],
  [
    '2001 with cap 2000 is blocked, not just flagged',
    2001,
    null,
    2000,
    { ok: false, code: 'BLOCKED_BY_CAP', over_by_inr: 1 },
  ],
  [
    '2000 with L1 1500, L2 2500: both flags',
    2000,
    1500,
    2500,
    { ok: true, needs_over_budget_ok: true, needs_high_value_ok: false },
  ],
  [
    '5000 with L1 1000, L2 6000: both flags',
    5000,
    1000,
    6000,
    { ok: true, needs_over_budget_ok: true, needs_high_value_ok: true },
  ],
];

describe('evaluateBudget: L1/L2/L3 matrix (hand-written expectations)', () => {
  it.each(rows)('%s', (_n, total, l1, l2, want) => {
    expect(
      evaluateBudget({ total_inr: total, profile_budget_inr: l1, order_cap_inr: l2 }),
    ).toMatchObject(want);
  });
  it('undefined and null mean "not set"', () => {
    expect(evaluateBudget({ total_inr: 10 })).toMatchObject({ ok: true, cap_source: 'NONE' });
    expect(
      evaluateBudget({ total_inr: 10, profile_budget_inr: undefined, order_cap_inr: null }),
    ).toMatchObject({ ok: true, effective_cap_inr: null });
  });
  it('blocked message names the amounts and says no confirmation helps', () => {
    const r = evaluateBudget({ total_inr: 320, order_cap_inr: 300 });
    expect(r.ok === false && r.code === 'BLOCKED_BY_CAP' && r.message).toMatch(
      /₹320.*₹20.*order cap of ₹300.*no confirmation can raise/s,
    );
  });
});

describe('no flag or extra parameter can lift a cap', () => {
  it('confirmation flags and override-style keys passed alongside the input change nothing', () => {
    const base = evaluateBudget({ total_inr: 320, order_cap_inr: 300 });
    const sneaky = {
      total_inr: 320,
      order_cap_inr: 300,
      confirm_over_budget: true,
      confirm_high_value: true,
      accept_over_budget: true,
      total_override: 100,
      force: true,
      cap_override: 9999,
    };
    expect(evaluateBudget(sneaky)).toEqual(base);
    expect(base.ok).toBe(false);
  });
  it('evaluateBudget has no flag parameters (second argument is only the threshold config)', () => {
    expect(evaluateBudget.length).toBe(1);
    const cfg = evaluateBudget({ total_inr: 320, order_cap_inr: 300 }, {
      high_value_threshold_inr: 1,
      confirm_over_budget: true,
    } as never);
    expect(cfg.ok).toBe(false);
  });
  it('property: ok ⇒ total <= (L2 ?? L1) whenever a cap exists; blocked ⇔ total > cap (20000 deterministic cases)', () => {
    let seed = 12345;
    const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
    const pick = () => (rnd(4) === 0 ? null : 1 + rnd(3000));
    for (let i = 0; i < 20000; i++) {
      const total = rnd(4001),
        l1 = pick(),
        l2 = pick();
      const cap = l2 ?? l1; // independent restatement of the rule
      const r = evaluateBudget({ total_inr: total, profile_budget_inr: l1, order_cap_inr: l2 });
      if (cap !== null && total > cap)
        expect(r).toMatchObject({ ok: false, code: 'BLOCKED_BY_CAP', over_by_inr: total - cap });
      else
        expect(r).toMatchObject({
          ok: true,
          needs_high_value_ok: total > 2000,
          needs_over_budget_ok: l1 !== null && l2 !== null && l2 > l1,
        });
    }
  });
});

describe('money is integer rupees: anything else is VALIDATION', () => {
  it.each([
    ['fractional total', { total_inr: 100.5 }],
    ['float noise', { total_inr: 0.1 + 0.2 }],
    ['negative total', { total_inr: -1 }],
    ['NaN', { total_inr: NaN }],
    ['Infinity', { total_inr: Infinity }],
    ['string total', { total_inr: '100' }],
    ['unsafe integer', { total_inr: 2 ** 60 }],
    ['zero profile budget', { total_inr: 1, profile_budget_inr: 0 }],
    ['fractional cap', { total_inr: 1, order_cap_inr: 99.99 }],
    ['negative cap', { total_inr: 1, order_cap_inr: -5 }],
    ['string cap', { total_inr: 1, order_cap_inr: '300' }],
  ])('%s', (_n, input) => {
    expect(evaluateBudget(input as never)).toMatchObject({ ok: false, code: 'VALIDATION' });
  });
  it('bad threshold config is rejected', () => {
    expect(evaluateBudget({ total_inr: 1 }, { high_value_threshold_inr: 0 })).toMatchObject({
      code: 'VALIDATION',
    });
    expect(evaluateBudget({ total_inr: 1 }, { high_value_threshold_inr: 1999.5 })).toMatchObject({
      code: 'VALIDATION',
    });
  });
  it('threshold from env: default 2000, override honoured, garbage rejected', () => {
    expect(DEFAULT_HIGH_VALUE_THRESHOLD_INR).toBe(2000);
    expect(highValueThresholdFromEnv({})).toBe(2000);
    expect(highValueThresholdFromEnv({ HIGH_VALUE_THRESHOLD_INR: '2000' })).toBe(2000);
    expect(highValueThresholdFromEnv({ HIGH_VALUE_THRESHOLD_INR: '1500' })).toBe(1500);
    for (const bad of ['0', '-5', '2000.5', 'abc'])
      expect(() => highValueThresholdFromEnv({ HIGH_VALUE_THRESHOLD_INR: bad })).toThrow(
        RangeError,
      );
    expect(evaluateBudget({ total_inr: 1501 }, { high_value_threshold_inr: 1500 })).toMatchObject({
      needs_high_value_ok: true,
    });
  });
  it('formatInr groups thousands', () => {
    expect([0, 999, 1000, 2350, 1234567].map(formatInr)).toEqual([
      '₹0',
      '₹999',
      '₹1,000',
      '₹2,350',
      '₹1,234,567',
    ]);
  });
});

describe('checkConfirmations (place_order flags vs what the preview asked for)', () => {
  const needs = (o: boolean, h: boolean, total = 2350) => ({
    total_inr: total,
    needs_over_budget_ok: o,
    needs_high_value_ok: h,
    profile_budget_inr: 500,
  });
  it('nothing needed, nothing supplied => ok', () => {
    expect(checkConfirmations(needs(false, false), {})).toEqual({ ok: true });
    expect(
      checkConfirmations(needs(false, false), {
        confirm_over_budget: false,
        confirm_high_value: false,
      }),
    ).toEqual({ ok: true });
  });
  it('high value needed and missing => HIGH_VALUE_CONFIRMATION_REQUIRED with actionable text (P0-22)', () => {
    const r = checkConfirmations(needs(false, true), {});
    expect(r).toMatchObject({ ok: false, code: 'HIGH_VALUE_CONFIRMATION_REQUIRED' });
    expect(r.ok === false && r.message).toBe(
      'This is a high-value order. Ask the user to confirm the ₹2,350 total, then call place_order again with confirm_high_value=true.',
    );
    expect(checkConfirmations(needs(false, true), { confirm_high_value: false })).toMatchObject({
      code: 'HIGH_VALUE_CONFIRMATION_REQUIRED',
    });
    expect(checkConfirmations(needs(false, true), { confirm_high_value: true })).toEqual({
      ok: true,
    });
  });
  it('over budget needed and missing => OVER_BUDGET_CONFIRMATION_REQUIRED, mentions the flag', () => {
    const r = checkConfirmations(needs(true, false, 700), {});
    expect(r).toMatchObject({ ok: false, code: 'OVER_BUDGET_CONFIRMATION_REQUIRED' });
    expect(r.ok === false && r.message).toMatch(/confirm_over_budget=true/);
    expect(checkConfirmations(needs(true, false), { confirm_over_budget: true })).toEqual({
      ok: true,
    });
  });
  it('both needed: over-budget is asked first, then high-value', () => {
    expect(checkConfirmations(needs(true, true), {})).toMatchObject({
      code: 'OVER_BUDGET_CONFIRMATION_REQUIRED',
    });
    expect(checkConfirmations(needs(true, true), { confirm_over_budget: true })).toMatchObject({
      code: 'HIGH_VALUE_CONFIRMATION_REQUIRED',
    });
    expect(
      checkConfirmations(needs(true, true), {
        confirm_over_budget: true,
        confirm_high_value: true,
      }),
    ).toEqual({ ok: true });
  });
  it('a confirm flag the preview did not ask for is REJECTED, not ignored (P0-21)', () => {
    expect(checkConfirmations(needs(false, false), { confirm_over_budget: true })).toMatchObject({
      ok: false,
      code: 'VALIDATION',
    });
    expect(checkConfirmations(needs(false, false), { confirm_high_value: true })).toMatchObject({
      ok: false,
      code: 'VALIDATION',
    });
    expect(
      checkConfirmations(needs(true, false), {
        confirm_over_budget: true,
        confirm_high_value: true,
      }),
    ).toMatchObject({ ok: false, code: 'VALIDATION' });
  });
  it.each([['true'], [1], ['yes'], [{}]])('non-boolean flag %j => VALIDATION', (v) => {
    expect(
      checkConfirmations(needs(true, true), { confirm_over_budget: v, confirm_high_value: true }),
    ).toMatchObject({ code: 'VALIDATION' });
    expect(
      checkConfirmations(needs(true, true), { confirm_over_budget: true, confirm_high_value: v }),
    ).toMatchObject({ code: 'VALIDATION' });
  });
});

describe('classifyCapChange (the one definition of a raise)', () => {
  it.each([
    [null, null, 500, 'LOWERED'], // first cap on an uncapped order
    [null, 400, 500, 'RAISED'], // above the profile budget
    [null, 400, 400, 'LOWERED'],
    [null, 400, 300, 'LOWERED'],
    [300, 400, 350, 'RAISED'], // the previous order cap wins over the profile budget
    [300, 400, 300, 'UNCHANGED'],
    [500, null, 200, 'LOWERED'],
    [500, null, 501, 'RAISED'],
  ] as const)('previous %s, profile %s, next %s => %s', (prev, l1, next, want) => {
    expect(classifyCapChange(prev, l1, next)).toBe(want);
  });

  it.each<[number | null, number | null, string]>([
    [300, null, 'RAISED'], // nothing limits the order any more
    [300, 500, 'RAISED'], // the profile budget is higher
    [700, 500, 'LOWERED'], // the profile budget is lower
    [null, 500, 'UNCHANGED'],
    [null, null, 'UNCHANGED'],
  ])('dropping the order cap: previous %j, profile %j -> %s', (prev, l1, want) => {
    expect(classifyCapChange(prev, l1, null)).toBe(want);
  });
});
