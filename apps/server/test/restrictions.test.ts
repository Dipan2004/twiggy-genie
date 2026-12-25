/** T5 interface: restrictions on the agent token can only tighten the profile, and a damaged one is never ignored. */
import {
  COVERED_ALLERGENS,
  evaluateDish,
  type Diet,
  type PolicyDish,
  type VegType,
} from '@twiggy/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  restrictionScopes,
  restrictionsOf,
  tighten,
  type Restrictions,
} from '../src/auth/restrictions.ts';
import { findBearer, mintAgentToken } from '../src/auth/store.ts';
import { harness, signup, stopServer, type Harness } from './helpers.ts';

const DIETS: Diet[] = ['any', 'nonveg', 'eggetarian', 'veg', 'jain'];

describe('scopes', () => {
  it.each<[Restrictions, string[]]>([
    [{ allergens: [] }, []],
    [
      { allergens: ['Peanuts', ' tree nut ', 'peanut'], diet: 'veg' },
      ['restrict:allergen:peanut', 'restrict:allergen:tree_nut', 'restrict:diet:veg'],
    ],
    [{ allergens: ['nuts'] }, ['restrict:allergen:peanut', 'restrict:allergen:tree_nut']],
    [{ allergens: ['Mustard: seeds'] }, ['restrict:allergen:mustard:_seeds']],
  ])('%j', (r, scopes) => {
    expect(restrictionScopes(r)).toEqual(scopes);
    const back = restrictionsOf(['mcp:tools', ...scopes]);
    expect(restrictionScopes(back)).toEqual(scopes);
    expect(back.diet).toBe(r.diet);
  });

  it.each([...DIETS])('diet %s survives the round trip', (diet) =>
    expect(restrictionsOf(restrictionScopes({ allergens: [], diet }))).toEqual({
      allergens: [],
      diet,
    }),
  );

  it('scopes that are not restrictions are left alone', () =>
    expect(restrictionsOf(['mcp:tools', 'x'])).toEqual({ allergens: [] }));

  it.each([
    'restrict',
    'restrict:',
    'restrict:allergen',
    'restrict:allergen:',
    'restrict:allergen: ',
    'restrict:allergen:Peanut',
    'restrict:allergen:peanuts', // an alias: we only ever write the canonical name
    'restrict:allergen:nuts',
    'restrict:allergen:peanut ',
    'restrict:diet:',
    'restrict:diet:vegan',
    'restrict:diet:Veg',
    'restrict:diet:vegetarian',
    'restrict:diet:constructor',
    'restrict:diet:null',
    'restrict:budget:500',
    'Restrict:diet:veg',
    ' restrict:diet:veg',
  ])('%j throws, also between valid ones', (bad) => {
    expect(() => restrictionsOf([bad])).toThrow();
    expect(() => restrictionsOf(['mcp:tools', 'restrict:allergen:egg', bad])).toThrow();
  });
  it('two diets throw', () =>
    expect(() => restrictionsOf(['restrict:diet:jain', 'restrict:diet:veg'])).toThrow());
  it('a diet that core does not know is refused when written, not dropped', () => {
    for (const diet of ['vegan', '', 'constructor'])
      expect(() => restrictionScopes({ allergens: [], diet: diet as Diet })).toThrow();
  });
});

describe('tighten', () => {
  const restaurant = { is_open: true, city: 'Pune' };
  const NAMES = ['peanut', 'egg', 'fish', 'sesame'];
  const dishes: PolicyDish[] = (['veg', 'egg', 'nonveg'] as VegType[]).flatMap((veg_type) =>
    [true, false].flatMap((jain_friendly) =>
      [[], ['peanut'], ['egg'], ['fish', 'peanut']].map((allergens_present) => ({
        veg_type,
        jain_friendly,
        allergens_present,
        allergens_covered: COVERED_ALLERGENS,
      })),
    ),
  );
  const subsets = NAMES.reduce<string[][]>(
    (all, a) => [...all, ...all.map((s) => [...s, a])],
    [[]],
  );
  const ok = (diet: Diet, allergens: string[], d: PolicyDish) =>
    evaluateDish({ diet, allergens, city: 'Pune' }, d, restaurant).eligible;

  it.each(DIETS.flatMap((a) => DIETS.map((b) => [a, b] as const)))(
    'profile %s + restriction %s: allows a dish exactly when both do',
    (a, b) => {
      let allowed = 0;
      for (const mine of subsets)
        for (const extra of subsets) {
          const t = tighten({ diet: a, allergens: mine }, { diet: b, allergens: extra });
          for (const d of dishes) {
            const both = ok(a, mine, d) && ok(b, extra, d);
            expect(ok(t.diet, t.allergens, d)).toBe(both);
            if (both) allowed++;
          }
        }
      expect(allowed).toBeGreaterThan(0); // the check above is not vacuous
    },
  );

  it('no diet in the restriction keeps the profile diet; other fields and the inputs are untouched', () => {
    const profile = { diet: 'veg' as Diet, allergens: ['egg'], city: 'Pune', budget_inr: 5 };
    const r = { allergens: ['Milk', 'egg'] };
    expect(tighten(profile, r)).toEqual({ ...profile, allergens: ['egg', 'dairy'] });
    expect(profile.allergens).toEqual(['egg']);
    expect(r.allergens).toEqual(['Milk', 'egg']);
  });
  it('a diet it cannot rank throws instead of counting as looser', () => {
    const bad = 'vegan' as Diet;
    expect(() => tighten({ diet: 'any', allergens: [] }, { diet: bad, allergens: [] })).toThrow();
    expect(() => tighten({ diet: bad, allergens: [] }, { diet: 'veg', allergens: [] })).toThrow();
  });
});

describe('the agent token carries them', () => {
  let h: Harness;
  beforeAll(async () => void (h = await harness()), 180_000);
  afterAll(async () => {
    await h?.stop();
    await stopServer();
  });
  const live = async () => (await h.pool.query('SELECT count(*)::int n FROM api_tokens')).rows[0].n;

  it('next to mcp:tools; without restrictions nothing changes; a bad one mints nothing', async () => {
    const { id } = await signup(h);
    const scopes = async (r?: Restrictions) =>
      (await findBearer(h.pool, (await mintAgentToken(h.pool, id, 60, r)).token))!.scopes;
    expect(await scopes()).toEqual(['mcp:tools']);
    const s = await scopes({ allergens: ['nuts', 'सरसों, "x" {y}'], diet: 'jain' });
    expect(s[0]).toBe('mcp:tools');
    expect(restrictionsOf(s)).toEqual({
      allergens: ['peanut', 'tree_nut', 'सरसों,_"x"_{y}'],
      diet: 'jain',
    });
    const before = await live();
    await expect(
      mintAgentToken(h.pool, id, 60, { allergens: [], diet: 'vegan' as Diet }),
    ).rejects.toThrow();
    expect(await live()).toBe(before);
  });
});
