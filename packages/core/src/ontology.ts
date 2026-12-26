/**
 * Allergen ontology + diet rules (HANDOFF §5.1–5.2). Pure and deterministic: no I/O.
 * Dataset text is untrusted DATA; nothing here interprets it as instructions.
 */

export const ONTOLOGY_VERSION = 'allergen-ontology/2026-12-22.1';

/** The seven allergen terms the dataset declares. */
export const DATASET_ALLERGENS = [
  'dairy',
  'gluten',
  'soy',
  'peanut',
  'tree_nut',
  'egg',
  'shellfish',
] as const;
/** Allergens we can positively assert ABSENT for: the 7 dataset terms + curated `fish`. Anything else is UNKNOWN. */
export const COVERED_ALLERGENS: readonly string[] = [...DATASET_ALLERGENS, 'fish'];

/**
 * Base dishes that contain fish although the dataset declares `allergens: []` (Fish Fry: 93 dishes).
 * Curated: an empty array in the data is NEVER read as "allergen-free".
 */
export const FISH_PRESENT_BASES: readonly string[] = ['Fish Fry'];

/** Keyword -> allergen rules over the base dish name. Used by import assertion A4 (declared must include implied). */
export const KEYWORD_RULES: Readonly<Record<string, readonly string[]>> = {
  peanut: ['peanut'],
  shellfish: ['prawn', 'crab'],
  egg: ['egg'],
  dairy: ['paneer', 'butter ', 'rasmalai', 'gulab', 'custard'],
  fish: ['fish'],
};

export type AllergenState = 'PRESENT' | 'ABSENT' | 'UNKNOWN';
export type Diet = 'any' | 'veg' | 'eggetarian' | 'nonveg' | 'jain';
export type VegType = 'veg' | 'egg' | 'nonveg';

const SIZE_SUFFIX = / \((Regular|Large|Special|Combo)\)$/;
export const baseName = (name: string): string => name.replace(SIZE_SUFFIX, '');

// ── alias normalisation (applied to PROFILE allergens on write; never to dataset values) ──
// A word maps only to allergens that surely include it. Anything else ("coconut", "squid", a misspelling) stays unknown and blocks.
const WORDS: readonly (readonly [readonly string[], string])[] = [
  [
    ['peanut'],
    'peanuts groundnut groundnuts mungfali mungphali moongfali moongphali peanut_butter ground_nut ground_nuts pea_nut pea_nuts',
  ],
  [['peanut', 'tree_nut'], 'nut nuts'], // deliberately BOTH
  [
    ['tree_nut'],
    'tree_nuts treenut treenuts almond almonds badam cashew cashews kaju walnut walnuts akhrot pistachio pistachios pista hazelnut hazelnuts pecan pecans almond_nut almond_nuts cashew_nut cashew_nuts wal_nut wal_nuts pistachio_nut pistachio_nuts hazel_nut hazel_nuts pecan_nut pecan_nuts brazil_nut brazil_nuts',
  ],
  [
    ['dairy'],
    'milk doodh dudh lactose lactose_intolerant lactose_intolerance casein whey dairy_products milk_products cheese paneer butter ghee curd dahi yogurt yoghurt cream malai',
  ],
  [
    ['gluten'],
    'wheat gehu gehun genhu wheat_flour maida atta sooji suji rava semolina barley rye celiac coeliac',
  ],
  [
    ['soy'],
    'soya soy_bean soy_beans soybean soybeans soya_bean soya_beans soyabean soyabeans soy_sauce tofu',
  ],
  [['egg'], 'eggs anda ande egg_white egg_whites egg_yolk egg_yolks'],
  [
    ['shellfish'],
    'shell_fish shrimp shrimps prawn prawns jhinga jhinge jheenga crab crabs lobster lobsters crustacean crustaceans',
  ],
  [['fish'], 'machli machhli machhi macchi machchi'],
  [['fish', 'shellfish'], 'seafood sea_food'],
];
/** a Map, so that "constructor" or "__proto__" finds nothing */
const ALIASES: ReadonlyMap<string, readonly string[]> = new Map(
  WORDS.flatMap(([allergens, words]) => words.split(' ').map((w) => [w, allergens] as const)),
);

/**
 * Canonicalise a user-supplied allergen list. Unrecognised terms are KEPT (e.g. `sesame`) so they
 * later evaluate to UNKNOWN and block; they are never dropped. Result is de-duplicated, order-stable.
 */
export function normalizeAllergens(raw: readonly string[]): string[] {
  const out: string[] = [];
  for (const r of raw) {
    const key = r
      .trim()
      .toLowerCase()
      .replace(/[\s-]+/g, '_');
    if (!key) continue;
    const word = key.replace(/_allerg(?:y|ic)$/, ''); // "peanut allergy": dropped only if a known word is left
    const known = ALIASES.get(word) ?? (COVERED_ALLERGENS.includes(word) ? [word] : [key]);
    for (const a of known) if (!out.includes(a)) out.push(a);
  }
  return out;
}

export interface AllergenSets {
  declared: string[];
  present: string[];
  covered: string[];
}

/** declared (verbatim) ⊆ present (declared ∪ ontology-implied) ⊆ covered. */
export function deriveAllergenSets(dish: {
  name: string;
  allergens: readonly string[];
}): AllergenSets {
  const declared = [...dish.allergens];
  const present = [...declared];
  if (FISH_PRESENT_BASES.includes(baseName(dish.name)) && !present.includes('fish'))
    present.push('fish');
  return { declared, present, covered: [...COVERED_ALLERGENS] };
}

/** Tri-state for ONE normalised allergen. Not covered => UNKNOWN (never "safe"). */
export function allergenState(
  dish: { allergens_present: readonly string[]; allergens_covered: readonly string[] },
  allergen: string,
): AllergenState {
  if (dish.allergens_present.includes(allergen)) return 'PRESENT';
  return dish.allergens_covered.includes(allergen) ? 'ABSENT' : 'UNKNOWN';
}

export interface AllergenVerdict {
  ok: boolean;
  code?: 'ALLERGEN_BLOCKED' | 'ALLERGEN_UNVERIFIABLE';
  present: string[];
  unknown: string[];
}

/**
 * Eligible iff EVERY profile allergen is ABSENT. PRESENT => ALLERGEN_BLOCKED; otherwise any UNKNOWN =>
 * ALLERGEN_UNVERIFIABLE. Aliases are normalised here so callers cannot forget.
 */
export function checkAllergens(
  profileAllergens: readonly string[],
  dish: { allergens_present: readonly string[]; allergens_covered: readonly string[] },
): AllergenVerdict {
  const present: string[] = [];
  const unknown: string[] = [];
  for (const a of normalizeAllergens(profileAllergens)) {
    const s = allergenState(dish, a);
    if (s === 'PRESENT') present.push(a);
    else if (s === 'UNKNOWN') unknown.push(a);
  }
  if (present.length) return { ok: false, code: 'ALLERGEN_BLOCKED', present, unknown };
  if (unknown.length) return { ok: false, code: 'ALLERGEN_UNVERIFIABLE', present, unknown };
  return { ok: true, present, unknown };
}

/** Diet rule (HANDOFF §5.1). `egg` dishes are NOT plain vegetarian: only eggetarian/nonveg/any accept them. */
export function dietAllows(
  diet: Diet,
  dish: { veg_type: VegType; jain_friendly: boolean },
): boolean {
  switch (diet) {
    case 'veg':
      return dish.veg_type === 'veg';
    case 'eggetarian':
      return dish.veg_type === 'veg' || dish.veg_type === 'egg';
    case 'jain':
      return dish.jain_friendly && dish.veg_type === 'veg';
    case 'nonveg':
    case 'any':
      return true;
  }
}

// ── version + hash (must equal evidence/ontology_check.py: sha256 of Python json.dumps(sort_keys=True)) ──
function pyJson(v: unknown): string {
  if (typeof v === 'string')
    return JSON.stringify(v).replace(
      /[\u0080-\uffff]/g,
      (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'),
    );
  if (Array.isArray(v)) return '[' + v.map(pyJson).join(', ') + ']';
  if (v && typeof v === 'object') {
    return (
      '{' +
      Object.keys(v)
        .sort()
        .map((k) => `${pyJson(k)}: ${pyJson((v as Record<string, unknown>)[k])}`)
        .join(', ') +
      '}'
    );
  }
  return JSON.stringify(v);
}

/** The exact string whose SHA-256 (first 16 hex chars) is the ontology hash. Hashing happens in the caller (no crypto in core). */
export function ontologyManifest(): string {
  return pyJson({
    v: ONTOLOGY_VERSION,
    fish: [...FISH_PRESENT_BASES].sort(),
    kw: KEYWORD_RULES,
    covered: [...COVERED_ALLERGENS].sort(),
  });
}
