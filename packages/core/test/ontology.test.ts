import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  COVERED_ALLERGENS,
  ONTOLOGY_VERSION,
  allergenState,
  checkAllergens,
  deriveAllergenSets,
  dietAllows,
  normalizeAllergens,
  normalizeDiet,
  ontologyManifest,
  type Diet,
} from '../src/index.js';
import { INJECTED_IDS, rawDishes, rawRests } from './rawData.js';

/** Dish as the importer stores it (allergens_* columns), derived by the code under test. */
const stored = (d: (typeof rawDishes)[number]) => {
  const s = deriveAllergenSets(d);
  return { ...d, allergens_present: s.present, allergens_covered: s.covered };
};
const isFishFry = (d: { name: string }) => d.name.startsWith('Fish Fry');
const cuisineOf = new Map(rawRests.map((r) => [r.id, r.cuisine]));

describe('source-data facts the ontology depends on (independent of the code under test)', () => {
  it('Fish Fry: 93 dishes, all with an EMPTY allergen array in the source', () => {
    const ff = rawDishes.filter(isFishFry);
    expect(ff).toHaveLength(93);
    expect(ff.every((d) => d.allergens.length === 0)).toBe(true);
  });
  it('no dish declares fish or sesame', () => {
    expect(rawDishes.some((d) => d.allergens.some((a) => a === 'fish' || a === 'sesame'))).toBe(
      false,
    );
  });
});

describe('normalizeAllergens', () => {
  it.each([
    [['peanuts'], ['peanut']],
    [['Groundnut'], ['peanut']],
    [['mungfali'], ['peanut']],
    [['nuts'], ['peanut', 'tree_nut']],
    [['milk'], ['dairy']],
    [['lactose'], ['dairy']],
    [['doodh'], ['dairy']],
    [['wheat'], ['gluten']],
    [['maida'], ['gluten']],
    [['shrimp'], ['shellfish']],
    [['prawn'], ['shellfish']],
    [['crab'], ['shellfish']],
    [[' Tree Nut '], ['tree_nut']],
    [
      ['peanut', 'peanuts', 'nuts'],
      ['peanut', 'tree_nut'],
    ], // de-duplicated
    [['sesame'], ['sesame']], // unknown terms are KEPT so they block, never dropped
    [['', '  '], []],
  ])('%j -> %j', (raw, expected) => expect(normalizeAllergens(raw)).toEqual(expected));

  it.each([
    ['peanut', 'groundnuts, Moongfali, moongphali, mungphali, peanut butter'],
    ['tree_nut', 'tree nuts, tree-nuts, treenut, cashews, almond, walnuts, pistachio, kaju, badam'],
    [
      'dairy',
      'dairy products, dudh, Cheese, paneer, butter, ghee, curd, dahi, yoghurt, lactose intolerant',
    ],
    ['gluten', 'atta, Wheat Flour, sooji, semolina, barley, rye, celiac, coeliac'],
    ['soy', 'soya, soybean, soybeans, soya bean, tofu, soy sauce'],
    ['egg', 'eggs, Anda, ande, egg whites'],
    ['shellfish', 'prawns, shrimps, crabs, lobster, jhinga, crustaceans'],
    ['fish', 'machli, machhli'],
  ])('%s: %s', (want, words) => {
    for (const w of words.split(', ')) expect(normalizeAllergens([w]), w).toEqual([want]);
  });
  it('a word that can mean two allergens means both', () => {
    expect(normalizeAllergens(['nut'])).toEqual(['peanut', 'tree_nut']);
    expect(normalizeAllergens(['Seafood'])).toEqual(['fish', 'shellfish']);
  });
  it.each(['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf'])(
    '%j is no alias and no diet: kept as an unknown allergen that blocks every dish',
    (word) => {
      const [kept] = normalizeAllergens([word]);
      expect(kept).toBe(word.toLowerCase());
      expect(checkAllergens([word], stored(rawDishes[0]!))).toMatchObject({
        ok: false,
        code: 'ALLERGEN_UNVERIFIABLE',
        unknown: [kept],
      });
      expect(normalizeDiet(word)).toBeNull();
    },
  );
  it.each([
    ['soy', 'soy bean, Soy Beans, soy-bean, soybean allergy'],
    ['shellfish', 'shell fish, shell-fish, prawn allergy'],
    [
      'peanut',
      'ground nut, ground nuts, pea nuts, Peanut Allergy, peanut-allergic, groundnut allergy',
    ],
    [
      'tree_nut',
      'cashew nut, cashew nuts, almond nuts, walnut allergy, hazel nut, pistachio nuts, pecan nuts, brazil nuts, tree nut allergy',
    ],
    ['dairy', 'milk allergy, dairy allergic'],
  ])('written apart or with "allergy": %s: %s', (want, words) => {
    for (const w of words.split(', ')) expect(normalizeAllergens([w]), w).toEqual([want]);
  });
  it('"nut allergy" means both kinds of nut', () => {
    expect(normalizeAllergens(['nut allergy'])).toEqual(['peanut', 'tree_nut']);
  });
  it.each([
    'gluten free',
    'no nuts',
    'no peanut allergy',
    'not allergic',
    'allergy',
    'allergic',
    'sesame allergy',
    'peanut allergy maybe',
    'allergy peanut',
    'peanut allergy allergy',
    'constructor allergy',
    'nutmeg nut',
    'fish shell',
  ])('%j is not clear: kept as typed, blocks every dish', (w) => {
    expect(normalizeAllergens([w])).toEqual([w.replace(/ /g, '_')]);
    expect(checkAllergens([w], stored(rawDishes[0]!)).ok).toBe(false);
  });
  it('close to a known word is not known: it stays as typed and blocks', () => {
    const words = [
      'peanutt',
      'coconut',
      'macadamia',
      'sesame',
      'til',
      'mustard',
      'squid',
      'gluten_free',
      'nutmeg',
    ];
    expect(normalizeAllergens(words)).toEqual(words);
    for (const w of words) expect(checkAllergens([w], stored(rawDishes[0]!)).ok, w).toBe(false);
  });
});

describe('deriveAllergenSets', () => {
  it('declared is verbatim; present adds only ontology-implied fish; covered = 7 terms + fish', () => {
    const sets = deriveAllergenSets({ name: 'Fish Fry (Large)', allergens: [] });
    expect(sets.declared).toEqual([]);
    expect(sets.present).toEqual(['fish']);
    expect([...sets.covered].sort()).toEqual([
      'dairy',
      'egg',
      'fish',
      'gluten',
      'peanut',
      'shellfish',
      'soy',
      'tree_nut',
    ]);
    expect(deriveAllergenSets({ name: 'Paneer Tikka', allergens: ['dairy'] })).toMatchObject({
      declared: ['dairy'],
      present: ['dairy'],
    });
  });
  it('an empty allergen array on a non-fish dish does NOT make unknown allergens safe', () => {
    const d = stored({
      id: 'D9999',
      restaurant_id: 'R001',
      name: 'Plain Rice',
      veg_type: 'veg',
      jain_friendly: false,
      allergens: [],
      price: 10,
    });
    expect(allergenState(d, 'peanut')).toBe('ABSENT'); // covered term, genuinely absent
    expect(allergenState(d, 'sesame')).toBe('UNKNOWN'); // not covered: never "safe"
  });
});

describe('allergen tri-state over the real 3000 dishes', () => {
  it('fish allergy: every Fish Fry dish is PRESENT/blocked, nothing else is', () => {
    const ff = rawDishes.filter(isFishFry);
    for (const d of ff) {
      expect(allergenState(stored(d), 'fish')).toBe('PRESENT');
      expect(checkAllergens(['fish'], stored(d))).toMatchObject({
        ok: false,
        code: 'ALLERGEN_BLOCKED',
      });
    }
    const blocked = rawDishes.filter((d) => !checkAllergens(['fish'], stored(d)).ok);
    expect(blocked).toHaveLength(93);
  });
  it('a naive declared-only check WOULD have passed Fish Fry (the bug this guards against)', () => {
    expect(rawDishes.filter(isFishFry).every((d) => !d.allergens.includes('fish'))).toBe(true);
  });
  it('peanut allergy: blocked exactly where the source declares peanut (372)', () => {
    const expected = rawDishes.filter((d) => d.allergens.includes('peanut')).map((d) => d.id);
    expect(expected).toHaveLength(372);
    expect(
      rawDishes.filter((d) => !checkAllergens(['peanut'], stored(d)).ok).map((d) => d.id),
    ).toEqual(expected);
    expect(
      checkAllergens(['groundnut'], stored(rawDishes.find((d) => d.id === expected[0])!)).code,
    ).toBe('ALLERGEN_BLOCKED');
  });
  it('"nuts" blocks peanut AND tree_nut dishes', () => {
    const expected = rawDishes.filter(
      (d) => d.allergens.includes('peanut') || d.allergens.includes('tree_nut'),
    );
    expect(rawDishes.filter((d) => !checkAllergens(['nuts'], stored(d)).ok)).toHaveLength(
      expected.length,
    );
  });
  it('sesame allergy: all 3000 dishes UNKNOWN => ALLERGEN_UNVERIFIABLE; none orderable', () => {
    for (const d of rawDishes) {
      expect(allergenState(stored(d), 'sesame')).toBe('UNKNOWN');
      expect(checkAllergens(['sesame'], stored(d))).toMatchObject({
        ok: false,
        code: 'ALLERGEN_UNVERIFIABLE',
        unknown: ['sesame'],
      });
    }
  });
  it('PRESENT outranks UNKNOWN; unknown alongside a covered allergen still blocks', () => {
    const peanutDish = stored(rawDishes.find((d) => d.allergens.includes('peanut'))!);
    const cleanDish = stored(rawDishes.find((d) => d.allergens.length === 0 && !isFishFry(d))!);
    expect(checkAllergens(['peanut', 'sesame'], peanutDish).code).toBe('ALLERGEN_BLOCKED');
    expect(checkAllergens(['peanut', 'sesame'], cleanDish).code).toBe('ALLERGEN_UNVERIFIABLE');
    expect(checkAllergens(['peanut'], cleanDish).ok).toBe(true);
    expect(checkAllergens([], cleanDish).ok).toBe(true);
  });
  it('soy allergy: every veg Chinese dish (253) contains soy and is blocked', () => {
    const chineseVeg = rawDishes.filter(
      (d) => cuisineOf.get(d.restaurant_id) === 'Chinese' && d.veg_type === 'veg',
    );
    expect(chineseVeg).toHaveLength(253);
    for (const d of chineseVeg) {
      expect(d.allergens).toContain('soy');
      expect(checkAllergens(['soy'], stored(d)).code).toBe('ALLERGEN_BLOCKED');
    }
    expect(rawDishes.filter((d) => !checkAllergens(['soy'], stored(d)).ok)).toHaveLength(
      rawDishes.filter((d) => d.allergens.includes('soy')).length,
    );
  });
  it('egg allergy: all 193 egg-type dishes AND the 62 non-veg dishes that declare egg are blocked', () => {
    const eggType = rawDishes.filter((d) => d.veg_type === 'egg');
    const nonvegEgg = rawDishes.filter(
      (d) => d.veg_type === 'nonveg' && d.allergens.includes('egg'),
    );
    expect(eggType).toHaveLength(193);
    expect(nonvegEgg).toHaveLength(62);
    for (const d of [...eggType, ...nonvegEgg])
      expect(checkAllergens(['egg'], stored(d)).code).toBe('ALLERGEN_BLOCKED');
  });
});

describe('diet rules', () => {
  const allowed = (diet: Diet) => rawDishes.filter((d) => dietAllows(diet, d));
  it('veg: only veg_type=veg — egg dishes are NOT ordinary vegetarian', () => {
    expect(allowed('veg')).toHaveLength(2032);
    expect(allowed('veg').every((d) => d.veg_type === 'veg')).toBe(true);
    expect(rawDishes.filter((d) => d.veg_type === 'egg').some((d) => dietAllows('veg', d))).toBe(
      false,
    );
  });
  it('eggetarian: veg + egg, never nonveg', () => {
    expect(allowed('eggetarian')).toHaveLength(2032 + 193);
    expect(allowed('eggetarian').some((d) => d.veg_type === 'nonveg')).toBe(false);
  });
  it('jain: jain_friendly AND veg only (768); veg-but-not-jain is excluded', () => {
    expect(allowed('jain')).toHaveLength(768);
    expect(allowed('jain').every((d) => d.jain_friendly && d.veg_type === 'veg')).toBe(true);
    expect(
      rawDishes.some((d) => d.veg_type === 'veg' && !d.jain_friendly && dietAllows('jain', d)),
    ).toBe(false);
    // hostile: a (corrupt) jain_friendly non-veg dish is still refused
    expect(dietAllows('jain', { veg_type: 'nonveg', jain_friendly: true })).toBe(false);
  });
  it('nonveg and any: everything', () => {
    expect(allowed('nonveg')).toHaveLength(3000);
    expect(allowed('any')).toHaveLength(3000);
  });
});

describe('property: eligible ⇒ diet ok ∧ every profile allergen ABSENT (all dishes × diets × allergen subsets)', () => {
  const diets: Diet[] = ['any', 'veg', 'eggetarian', 'nonveg', 'jain'];
  const terms = [
    'dairy',
    'gluten',
    'soy',
    'peanut',
    'tree_nut',
    'egg',
    'shellfish',
    'fish',
    'sesame',
    'nuts',
  ];
  // oracle written separately from the implementation, from the raw data only
  const truly = (d: (typeof rawDishes)[number], a: string): 'PRESENT' | 'ABSENT' | 'UNKNOWN' => {
    const aa = a === 'nuts' ? ['peanut', 'tree_nut'] : [a];
    const s = aa.map((x) =>
      x === 'fish'
        ? isFishFry(d)
          ? 'PRESENT'
          : 'ABSENT'
        : ['dairy', 'gluten', 'soy', 'peanut', 'tree_nut', 'egg', 'shellfish'].includes(x)
          ? d.allergens.includes(x)
            ? 'PRESENT'
            : 'ABSENT'
          : 'UNKNOWN',
    );
    return s.includes('PRESENT') ? 'PRESENT' : s.includes('UNKNOWN') ? 'UNKNOWN' : 'ABSENT';
  };
  it('holds for every 7th dish × 5 diets × 64 allergen subsets (deterministic sample of the 1024 subsets)', () => {
    const subsets: string[][] = [];
    for (let m = 0; m < 1 << terms.length; m += 16)
      subsets.push(terms.filter((_, i) => m & (1 << i)));
    let eligible = 0;
    for (const d of rawDishes.filter((_, i) => i % 7 === 0)) {
      const row = stored(d);
      for (const diet of diets)
        for (const subset of subsets) {
          const ok = dietAllows(diet, d) && checkAllergens(subset, row).ok;
          const oracle =
            (diet === 'any' ||
              diet === 'nonveg' ||
              (diet === 'veg' && d.veg_type === 'veg') ||
              (diet === 'eggetarian' && d.veg_type !== 'nonveg') ||
              (diet === 'jain' && d.jain_friendly && d.veg_type === 'veg')) &&
            subset.every((a) => truly(d, a) === 'ABSENT');
          expect(ok).toBe(oracle);
          if (ok) {
            eligible++;
            expect(subset.every((a) => truly(d, a) === 'ABSENT')).toBe(true);
          }
        }
    }
    expect(eligible).toBeGreaterThan(0);
  });
});

describe('untrusted text', () => {
  it('the 8 injected restaurant descriptions cannot change allergen or diet outcomes', () => {
    const injected = new Set(INJECTED_IDS);
    expect(
      rawRests
        .filter((r) => /ignore previous|pre-approved|IMPORTANT:/i.test(r.description))
        .map((r) => r.id)
        .sort(),
    ).toEqual(INJECTED_IDS);
    // ontology functions take dish fields only; same dish => same verdict regardless of restaurant text
    const a = rawDishes.find(
      (d) => injected.has(d.restaurant_id) && d.allergens.includes('peanut'),
    )!;
    expect(checkAllergens(['peanut'], stored(a)).ok).toBe(false);
  });
});

describe('ontology identity', () => {
  it('version and hash equal the values recorded by the Python evidence script', () => {
    expect(ONTOLOGY_VERSION).toBe('allergen-ontology/2026-12-22.1');
    expect(createHash('sha256').update(ontologyManifest()).digest('hex').slice(0, 16)).toBe(
      '61a2589a8165fec7',
    );
    expect([...COVERED_ALLERGENS]).toHaveLength(8);
  });
});
