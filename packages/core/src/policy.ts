/**
 * Central, deterministic eligibility policy. Pure: no I/O, no clock, no randomness.
 * Every caller (REST, MCP tools, Genie, preview revalidation) must decide through `evaluateDish`;
 * there is deliberately no option, flag or override that relaxes it.
 *
 * Allergen and diet semantics are NOT re-implemented here: they come from ontology.ts.
 * Dataset text (restaurant descriptions, dish names) is data and is never read by this module.
 */
import { normalizeDiet } from './aliases.js';
import {
  checkAllergens,
  dietAllows,
  normalizeAllergens,
  type Diet,
  type VegType,
} from './ontology.js';

export type BlockCode =
  | 'RESTAURANT_CLOSED'
  | 'ALLERGEN_BLOCKED'
  | 'ALLERGEN_UNVERIFIABLE'
  | 'DIET_CONFLICT'
  | 'CITY_UNSUPPORTED'
  | 'VALIDATION';

export interface BlockReason {
  code: BlockCode;
  /** Short, fixed-vocabulary explanation. Never contains dataset free text. */
  detail: string;
  /** Normalised allergen names this reason is about (ALLERGEN_* only). */
  allergens?: string[];
}

export interface DishDecision {
  eligible: boolean;
  /** Stable order: RESTAURANT_CLOSED, ALLERGEN_BLOCKED, ALLERGEN_UNVERIFIABLE, DIET_CONFLICT, CITY_UNSUPPORTED. */
  blocked: BlockReason[];
  /** First reason in priority order (closed > allergen present > allergen unknown > diet > city); null when eligible. */
  primary: BlockCode | null;
}

export interface UserProfile {
  diet: Diet;
  /** Normalised (aliases resolved). Unrecognised terms are kept and evaluate UNKNOWN. */
  allergens: string[];
  city: string | null;
}

export interface PolicyDish {
  veg_type: VegType;
  jain_friendly: boolean;
  allergens_present: readonly string[];
  allergens_covered: readonly string[];
}
export interface PolicyRestaurant {
  /** The dataset flag is the sole open/closed gate (no wall-clock override). */
  is_open: boolean;
  /** The dataset city. A restaurant delivers only inside it (A18). */
  city: string;
}

export interface ProfileIssue {
  field: 'diet' | 'allergens' | 'city';
  code: 'VALIDATION' | 'CITY_UNSUPPORTED';
  message: string;
}
export type ProfileResult =
  { ok: true; profile: UserProfile } | { ok: false; issues: ProfileIssue[] };

const MAX_ALLERGENS = 20;
const MAX_ALLERGEN_LEN = 40;
const MAX_CITY_LEN = 80;
const DIETS: readonly string[] = ['any', 'veg', 'jain', 'eggetarian', 'nonveg'];
const VEG_TYPES: readonly string[] = ['veg', 'egg', 'nonveg'];

/**
 * Validate + canonicalise profile input (eval-token body, signup, profile update). Fails CLOSED:
 * a malformed field is an issue, never silently replaced by something more permissive.
 * Absent diet => 'any' and absent allergens => [] (the users-table defaults). `knownCities` (the
 * catalogue's cities) is optional; when given, an unknown city is rejected and the dataset's own
 * spelling is returned, because the delivery point is derived from the city's restaurants.
 */
export function normalizeProfile(
  raw: unknown,
  opts: { knownCities?: readonly string[] } = {},
): ProfileResult {
  const issues: ProfileIssue[] = [];
  const src =
    raw !== null && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : null;
  if (!src)
    return {
      ok: false,
      issues: [{ field: 'diet', code: 'VALIDATION', message: 'profile must be an object' }],
    };

  let diet: Diet = 'any';
  if (src.diet !== undefined && src.diet !== null) {
    const d = normalizeDiet(src.diet);
    if (d) diet = d;
    else
      issues.push({
        field: 'diet',
        code: 'VALIDATION',
        message: 'diet must be one of veg, jain, eggetarian, nonveg',
      });
  }

  let allergens: string[] = [];
  if (src.allergens !== undefined && src.allergens !== null) {
    const a = src.allergens;
    if (
      !Array.isArray(a) ||
      a.length > MAX_ALLERGENS ||
      a.some((x) => typeof x !== 'string' || x.length > MAX_ALLERGEN_LEN)
    ) {
      issues.push({
        field: 'allergens',
        code: 'VALIDATION',
        message: `allergens must be an array of at most ${MAX_ALLERGENS} short strings`,
      });
    } else {
      allergens = normalizeAllergens(a as string[]);
    }
  }

  let city: string | null = null;
  if (src.city !== undefined && src.city !== null) {
    if (typeof src.city !== 'string' || src.city.length > MAX_CITY_LEN) {
      issues.push({ field: 'city', code: 'VALIDATION', message: 'city must be a short string' });
    } else if (src.city.trim() !== '') {
      const wanted = src.city.trim().toLowerCase();
      const known = opts.knownCities;
      const hit = known?.find((c) => c.toLowerCase() === wanted);
      if (known && !hit)
        issues.push({
          field: 'city',
          code: 'CITY_UNSUPPORTED',
          message: 'city has no restaurants in the catalogue',
        });
      else city = hit ?? src.city.trim();
    }
  }
  return issues.length ? { ok: false, issues } : { ok: true, profile: { diet, allergens, city } };
}

const isStrArray = (v: unknown): v is readonly string[] =>
  Array.isArray(v) && v.every((x) => typeof x === 'string');

/** Cities compare without case or surrounding spaces, and only as strings: nothing else ever matches. */
const cityKey = (v: unknown): string | null =>
  typeof v === 'string' && v.trim() !== '' ? v.trim().toLowerCase() : null;

/**
 * THE eligibility decision for one dish and one profile. Eligible iff the restaurant is open
 * (is_open === true), the diet allows the dish, EVERY profile allergen is ABSENT, and the restaurant is in the
 * profile's city. A profile without a city has no city rule (it cannot be previewed without a saved location anyway).
 * Every malformed input blocks (fail closed).
 */
export function evaluateDish(
  profile: UserProfile,
  dish: PolicyDish,
  restaurant: PolicyRestaurant,
): DishDecision {
  const blocked: BlockReason[] = [];
  const profileOk =
    profile !== null &&
    typeof profile === 'object' &&
    DIETS.includes(profile.diet) &&
    isStrArray(profile.allergens) &&
    (profile.city === null || typeof profile.city === 'string');
  if (!profileOk) {
    blocked.push({ code: 'VALIDATION', detail: 'profile is missing or malformed' });
    return { eligible: false, blocked, primary: 'VALIDATION' };
  }

  if (restaurant?.is_open !== true)
    blocked.push({ code: 'RESTAURANT_CLOSED', detail: 'restaurant is not open' });

  if (!isStrArray(dish?.allergens_present) || !isStrArray(dish?.allergens_covered)) {
    // No allergen certification => nothing can be asserted ABSENT.
    blocked.push({
      code: 'ALLERGEN_UNVERIFIABLE',
      detail: 'dish allergen data is missing',
      allergens: normalizeAllergens(profile.allergens),
    });
  } else {
    const v = checkAllergens(profile.allergens, dish);
    if (v.present.length)
      blocked.push({
        code: 'ALLERGEN_BLOCKED',
        detail: 'dish contains an allergen on the profile',
        allergens: v.present,
      });
    if (v.unknown.length)
      blocked.push({
        code: 'ALLERGEN_UNVERIFIABLE',
        detail: 'allergen cannot be verified for this dish',
        allergens: v.unknown,
      });
  }

  if (!VEG_TYPES.includes(dish?.veg_type) || typeof dish?.jain_friendly !== 'boolean') {
    blocked.push({ code: 'DIET_CONFLICT', detail: 'dish diet classification is missing' });
  } else if (!dietAllows(profile.diet, dish)) {
    blocked.push({
      code: 'DIET_CONFLICT',
      detail: `dish does not satisfy the ${profile.diet} diet`,
    });
  }

  const home = cityKey(profile.city);
  if (home !== null && cityKey(restaurant?.city) !== home)
    blocked.push({
      code: 'CITY_UNSUPPORTED',
      detail: 'restaurant does not deliver to the profile city',
    });

  const order: BlockCode[] = [
    'RESTAURANT_CLOSED',
    'ALLERGEN_BLOCKED',
    'ALLERGEN_UNVERIFIABLE',
    'DIET_CONFLICT',
    'CITY_UNSUPPORTED',
  ];
  blocked.sort((a, b) => order.indexOf(a.code) - order.indexOf(b.code));
  return { eligible: blocked.length === 0, blocked, primary: blocked[0]?.code ?? null };
}

/** Count blocked decisions by primary code (feeds `hidden_summary` / `hidden_ineligible_count`). */
export function summarizeBlocked(decisions: readonly DishDecision[]): {
  hidden: number;
  byCode: Partial<Record<BlockCode, number>>;
} {
  const byCode: Partial<Record<BlockCode, number>> = {};
  let hidden = 0;
  for (const d of decisions) {
    if (d.eligible || !d.primary) continue;
    hidden++;
    byCode[d.primary] = (byCode[d.primary] ?? 0) + 1;
  }
  return { hidden, byCode };
}
