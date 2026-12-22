import {
  COVERED_ALLERGENS,
  DATASET_ALLERGENS,
  FISH_PRESENT_BASES,
  KEYWORD_RULES,
  baseName,
} from './ontology.js';

export interface RawRestaurant {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
}
export interface RawDish {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: string;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  prep_minutes: number;
  rating: number;
}
export interface RawIntent {
  id: number;
  profile: { diet: string; allergens: string[]; city: string };
  text: string;
  expect: unknown;
}
export interface Dataset {
  restaurants: RawRestaurant[];
  dishes: RawDish[];
  intents: RawIntent[];
  /** dishes.csv rows, header-keyed, for the CSV/JSON parity assertion. */
  dishesCsv: Record<string, string>[];
}

export interface ImportIssue {
  code: string;
  record: string;
  message: string;
}

const isStr = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);
const decimals = (n: number) => (String(n).split('.')[1] ?? '').length;
const inRange = (v: unknown, lo: number, hi: number): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;

/**
 * Structural validation mirroring the DB constraints. Reports; NEVER repairs or coerces source values.
 * Messages name fields and ids, never echo dataset text (it is untrusted).
 */
export function validateStructure(ds: Dataset): ImportIssue[] {
  const issues: ImportIssue[] = [];
  const bad = (code: string, record: string, message: string) =>
    issues.push({ code, record, message });
  const rIds = new Set<string>();
  for (const r of ds.restaurants) {
    const id = String(r.id);
    if (!/^R\d{3}$/.test(id)) bad('BAD_ID', id, 'restaurant id must match R###');
    if (rIds.has(id)) bad('DUPLICATE_ID', id, 'duplicate restaurant id');
    rIds.add(id);
    for (const f of ['name', 'city', 'cuisine', 'description', 'open_hours'] as const) {
      if (!isStr(r[f])) bad('MISSING_FIELD', id, `restaurant.${f} must be a non-empty string`);
    }
    if (!inRange(r.lat, -90, 90) || decimals(r.lat) > 5)
      bad('BAD_VALUE', id, 'lat must be in range with <= 5 decimals (numeric(8,5))');
    if (!inRange(r.lng, -180, 180) || decimals(r.lng) > 5)
      bad('BAD_VALUE', id, 'lng must be in range with <= 5 decimals (numeric(8,5))');
    if (!inRange(r.rating, 0, 5) || decimals(r.rating) > 1)
      bad('BAD_VALUE', id, 'rating must be 0..5 with <= 1 decimal');
    if (typeof r.is_open !== 'boolean') bad('BAD_VALUE', id, 'is_open must be boolean');
    if (!isInt(r.price_band) || r.price_band < 1 || r.price_band > 4)
      bad('BAD_VALUE', id, 'price_band must be an integer 1..4');
  }
  const dIds = new Set<string>();
  for (const d of ds.dishes) {
    const id = String(d.id);
    if (!/^D\d{4}$/.test(id)) bad('BAD_ID', id, 'dish id must match D####');
    if (dIds.has(id))
      bad('DUPLICATE_ID', id, 'duplicate dish id (ids, never names, identify dishes)');
    dIds.add(id);
    if (!rIds.has(d.restaurant_id))
      bad('MISSING_FK', id, `restaurant_id ${String(d.restaurant_id)} does not exist`);
    if (!isStr(d.name)) bad('MISSING_FIELD', id, 'dish.name must be a non-empty string');
    if (!['veg', 'egg', 'nonveg'].includes(d.veg_type))
      bad('BAD_VALUE', id, 'veg_type must be veg|egg|nonveg');
    if (typeof d.jain_friendly !== 'boolean') bad('BAD_VALUE', id, 'jain_friendly must be boolean');
    if (d.jain_friendly === true && d.veg_type !== 'veg')
      bad('BAD_VALUE', id, 'jain_friendly dish must be veg');
    if (!isInt(d.spice_level) || d.spice_level < 0 || d.spice_level > 5)
      bad('BAD_VALUE', id, 'spice_level must be an integer 0..5');
    if (!isInt(d.price) || d.price <= 0)
      bad('BAD_VALUE', id, 'price must be a positive integer (rupees)');
    if (!isInt(d.prep_minutes) || d.prep_minutes <= 0)
      bad('BAD_VALUE', id, 'prep_minutes must be a positive integer');
    if (!inRange(d.rating, 0, 5) || decimals(d.rating) > 1)
      bad('BAD_VALUE', id, 'rating must be 0..5 with <= 1 decimal');
    if (!Array.isArray(d.allergens) || !d.allergens.every((a) => typeof a === 'string'))
      bad('BAD_VALUE', id, 'allergens must be an array of strings');
  }
  return issues;
}

export const ASSERTION_IDS = [
  'A1',
  'A1b',
  'A2',
  'A3',
  'A4',
  'A5',
  'A6',
  'A7',
  'A8',
  'A9',
  'A9b',
  'A10',
] as const;
export type AssertionId = (typeof ASSERTION_IDS)[number];
export type AssertionResults = Record<AssertionId, { ok: boolean; detail: string }>;

/**
 * Import-time assertions A1–A10, same rules and ids as evidence/ontology_check.py (cross-checked by
 * `pnpm verify:dataset`). Requires a structurally valid dataset.
 */
export function runAssertions(ds: Dataset): AssertionResults {
  const { dishes, restaurants, intents } = ds;
  const V7 = new Set<string>(DATASET_ALLERGENS);
  const covered = new Set(COVERED_ALLERGENS);
  const bases = [...new Set(dishes.map((d) => baseName(d.name)))].sort();
  const r = {} as AssertionResults;
  const set = (id: AssertionId, ok: boolean, detail = '') => (r[id] = { ok, detail });

  set(
    'A1',
    dishes.every((d) => d.allergens.every((a) => V7.has(a))),
    'declared allergens ⊆ the 7 dataset terms',
  );
  set(
    'A1b',
    dishes.every((d) => new Set(d.allergens).size === d.allergens.length),
    'no duplicate allergen entries',
  );
  set('A2', bases.length === 46, `${bases.length} base dishes`);
  set(
    'A5',
    FISH_PRESENT_BASES.length === 1 && FISH_PRESENT_BASES.every((b) => bases.includes(b)),
    'fish table complete, 1 fish base',
  );

  const sets = new Map<string, Set<string>>();
  for (const d of dishes) {
    const k = baseName(d.name);
    (sets.get(k) ?? sets.set(k, new Set()).get(k)!).add([...d.allergens].sort().join(','));
  }
  set(
    'A3',
    [...sets.values()].every((s) => s.size === 1),
    'declared set uniform within base dish',
  );

  const a4: string[] = [];
  for (const d of dishes) {
    const n = baseName(d.name).toLowerCase() + ' ';
    for (const [a, kws] of Object.entries(KEYWORD_RULES)) {
      if (V7.has(a) && kws.some((k) => n.includes(k)) && !d.allergens.includes(a))
        a4.push(`${d.id}:${a}`);
    }
  }
  set('A4', a4.length === 0, `violations=${a4.length}`);

  const a6a = dishes.filter((d) => d.veg_type === 'egg' && !d.allergens.includes('egg'));
  const a6b = dishes.filter(
    (d) =>
      d.veg_type === 'veg' &&
      (d.allergens.includes('shellfish') ||
        /chicken|mutton|prawn|crab|fish/i.test(baseName(d.name))),
  );
  set('A6', !a6a.length && !a6b.length, `${a6a.length} ${a6b.length}`);
  set(
    'A7',
    dishes.every((d) => !d.jain_friendly || d.veg_type === 'veg'),
    'jain_friendly ⇒ veg',
  );

  const csv = ds.dishesCsv;
  set(
    'A8',
    csv.length === dishes.length &&
      csv.every((c, i) => {
        const d = dishes[i]!;
        const ca = (c.allergens ?? '').split(';').filter(Boolean).sort().join(',');
        return (
          c.id === d.id && ca === [...d.allergens].sort().join(',') && Number(c.price) === d.price
        );
      }),
    'CSV/JSON parity (id, allergens, price)',
  );
  set(
    'A9',
    dishes.every((d) => /^D\d{4}$/.test(d.id)) && restaurants.every((x) => /^R\d{3}$/.test(x.id)),
    'id formats',
  );

  const rids = new Set(restaurants.map((x) => x.id));
  const per = new Map<string, number>();
  for (const d of dishes) per.set(d.restaurant_id, (per.get(d.restaurant_id) ?? 0) + 1);
  set(
    'A9b',
    dishes.every((d) => rids.has(d.restaurant_id)) &&
      [...per.values()].every((n) => n === 25) &&
      per.size > 0,
    'FK + 25 dishes per restaurant',
  );
  set(
    'A10',
    intents.every((i) => i.profile.allergens.every((a) => covered.has(a))),
    'intent allergens ⊆ covered vocabulary',
  );
  return r;
}
