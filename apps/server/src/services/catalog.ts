/**
 * Catalog service (T08): search_restaurants and get_menu.
 *
 * Eligibility is NEVER decided here: every dish goes through core `evaluateDish` (the same function cart, preview and
 * place_order use), with the caller's profile read from the database by the authenticated user id. ETA is core
 * `computeEta`, the single ETA function, used for the `max_eta_minutes` filter and for what is reported.
 * All catalogue text is untrusted data: it is sanitised before it leaves, and instruction-like content is recorded.
 */
import {
  centroid,
  computeEta,
  evaluateDish,
  normalizeAllergens,
  normalizeDiet,
  sanitizeText,
  summarizeBlocked,
  type BlockCode,
  type DishDecision,
  type EtaConfig,
  type GeoPoint,
  type SanitizeFlag,
  type UserProfile,
} from '@twiggy/core';
import type { Pool } from '@twiggy/db';
import type { z } from 'zod';
import { NO_RESTRICTIONS, tighten, type Restrictions } from '../auth/restrictions.js';
import { McpToolError } from '../mcp/errors.js';
import type * as S from '../mcp/schemas.js';

type SearchIn = z.output<typeof S.searchRestaurantsIn>;
type MenuIn = z.output<typeof S.getMenuIn>;
type SearchOut = z.output<typeof S.searchRestaurantsOut>;
type MenuOut = z.output<typeof S.getMenuOut>;
type DishOut = SearchOut['restaurants'][number]['matching_dishes'][number];

/** A44: at most this many dishes are listed per restaurant in a SEARCH result (get_menu lists them all). */
export const MAX_DISHES_PER_RESTAURANT = 5;

export interface CatalogDeps {
  pool: Pool;
  eta: EtaConfig;
}

interface RestaurantRow {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  lat: string;
  lng: string;
  rating: string;
  is_open: boolean;
  price_band: number;
}
interface DishRow {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: 'veg' | 'egg' | 'nonveg';
  jain_friendly: boolean;
  spice_level: number;
  price_inr: number;
  prep_minutes: number;
  rating: string;
  allergens_present: string[];
  allergens_covered: string[];
}

interface Caller {
  profile: UserProfile;
  delivery: GeoPoint | null;
  cityCentroid: GeoPoint | null;
}

/** The caller is whoever the bearer token resolves to: profile, saved location and city come from the database only. */
async function loadCaller(pool: Pool, userId: string, r: Restrictions): Promise<Caller> {
  const { rows } = await pool.query<{
    diet: string;
    allergens: string[];
    city: string | null;
    home_lat: string | null;
    home_lng: string | null;
  }>('SELECT diet, allergens, city, home_lat, home_lng FROM users WHERE id = $1', [userId]);
  const u = rows[0];
  if (!u) throw new McpToolError('NOT_FOUND', 'The account for this token no longer exists.');
  const profile: UserProfile = {
    diet: normalizeDiet(u.diet) ?? 'any',
    allergens: normalizeAllergens(u.allergens),
    city: u.city,
  };
  const delivery =
    u.home_lat !== null && u.home_lng !== null
      ? { lat: Number(u.home_lat), lng: Number(u.home_lng) }
      : null;
  const cityCentroid = u.city ? await loadCityCentroid(pool, u.city) : null;
  return { profile: tighten(profile, r), delivery, cityCentroid };
}

/** A6: the mean of the city's restaurant coordinates (null for a city the catalogue does not have). Shared with orders. */
export async function loadCityCentroid(
  db: Pick<Pool, 'query'>,
  city: string,
): Promise<GeoPoint | null> {
  const pts = await db.query<{ lat: string; lng: string }>(
    'SELECT lat, lng FROM restaurants WHERE lower(city) = lower($1)',
    [city],
  );
  return centroid(pts.rows.map((p) => ({ lat: Number(p.lat), lng: Number(p.lng) })));
}

const hasDeliveryPoint = (c: Caller) => c.delivery !== null || c.cityCentroid !== null;

/** Sanitise one catalogue string and remember what was found (for the injection_flag audit). */
class TextCleaner {
  readonly flagged: { entity: string; id: string; field: string; flags: SanitizeFlag[] }[] = [];
  clean(text: string, entity: string, id: string, field: string): string {
    const r = sanitizeText(text);
    if (r.flagged) this.flagged.push({ entity, id, field, flags: r.flags });
    return r.safe;
  }
  /** One audit row per flagged field per day (a hot restaurant must not grow the log with every call). */
  async record(pool: Pool, userId: string): Promise<void> {
    for (const f of this.flagged) {
      await pool.query(
        `INSERT INTO audit_log (user_id, kind, detail)
         SELECT $1, 'injection_flag', $2::jsonb
         WHERE NOT EXISTS (
           SELECT 1 FROM audit_log
           WHERE kind = 'injection_flag' AND detail->>'entity' = $3 AND detail->>'id' = $4
             AND detail->>'field' = $5 AND at > now() - interval '1 day')`,
        [
          userId,
          JSON.stringify({
            entity: f.entity,
            id: f.id,
            field: f.field,
            categories: [...new Set(f.flags.map((x) => x.category))],
            // inert excerpts for the reviewer; never executed or shown to a model as instructions
            excerpts: f.flags.slice(0, 3).map((x) => x.excerpt),
          }),
          f.entity,
          f.id,
          f.field,
        ],
      );
    }
  }
}

function dishOut(
  d: DishRow,
  r: RestaurantRow,
  decision: DishDecision,
  caller: Caller,
  etaCfg: EtaConfig,
  cleaner: TextCleaner,
): DishOut {
  const eta = etaFor(d, r, caller, etaCfg);
  return {
    dish_id: d.id,
    name: cleaner.clean(d.name, 'dish', d.id, 'name'),
    price_inr: d.price_inr,
    veg: d.veg_type === 'veg',
    veg_type: d.veg_type,
    jain_friendly: d.jain_friendly,
    allergens_present: d.allergens_present,
    spice_level: d.spice_level,
    prep_minutes: d.prep_minutes,
    rating: Number(d.rating),
    eligible: decision.eligible,
    blocked_reasons: [...new Set(decision.blocked.map((b) => b.code))],
    eta_minutes: eta?.eta_minutes ?? null,
    eta_basis: (eta?.eta_basis as Record<string, unknown> | undefined) ?? null,
  };
}

function etaFor(d: DishRow, r: RestaurantRow, caller: Caller, cfg: EtaConfig) {
  const res = computeEta(
    {
      prep_minutes: [d.prep_minutes],
      restaurant: { lat: Number(r.lat), lng: Number(r.lng) },
      delivery: caller.delivery,
      city_centroid: caller.cityCentroid,
    },
    cfg,
  );
  return res.ok ? res : null;
}

const decide = (
  c: Caller,
  d: Pick<DishRow, 'veg_type' | 'jain_friendly' | 'allergens_present' | 'allergens_covered'>,
  r: Pick<RestaurantRow, 'is_open' | 'city'>,
): DishDecision =>
  evaluateDish(
    c.profile,
    {
      veg_type: d.veg_type,
      jain_friendly: d.jain_friendly,
      allergens_present: d.allergens_present,
      allergens_covered: d.allergens_covered,
    },
    { is_open: r.is_open, city: r.city },
  );

const outOfCity = (d: DishDecision) => d.blocked.some((b) => b.code === 'CITY_UNSUPPORTED');
/** Why a restaurant as a whole cannot be ordered from: closed, or else the first reason of each of its dishes. */
const restaurantReasons = (r: RestaurantRow, ok: number, bad: DishDecision[]): BlockCode[] =>
  !r.is_open
    ? ['RESTAURANT_CLOSED', ...(bad.some(outOfCity) ? (['CITY_UNSUPPORTED'] as const) : [])]
    : ok > 0
      ? []
      : [...new Set(bad.map((d) => d.primary!))];

const byRatingThenPrice = (a: DishOut, b: DishOut) =>
  b.rating - a.rating || a.price_inr - b.price_inr || a.dish_id.localeCompare(b.dish_id);

function hiddenSummary(decisions: DishDecision[]): { count: number; text: string } {
  const { hidden, byCode } = summarizeBlocked(decisions);
  if (hidden === 0) return { count: 0, text: 'No dishes were hidden.' };
  const parts = Object.entries(byCode).map(([code, n]) => `${n} ${code}`);
  return {
    count: hidden,
    text: `${hidden} dish${hidden === 1 ? '' : 'es'} hidden because they are not orderable for this user (${parts.join(', ')}). Pass include_ineligible=true to see them; they still cannot be added to a cart.${byCode.CITY_UNSUPPORTED ? ' CITY_UNSUPPORTED: the restaurant does not deliver to the city on the profile.' : ''}`,
  };
}

const UNTRUSTED_SEARCH = [
  'restaurants[].name',
  'restaurants[].description',
  'restaurants[].matching_dishes[].name',
];
const UNTRUSTED_MENU = ['restaurant.name', 'restaurant.description', 'dishes[].name'];

/** Common spellings the dataset does not use, for the search words only (A98). Allergens and diets have their own lists. */
const SPELLINGS: [RegExp, string][] = [
  [/\b(?:biriyani|briyani|biriani)s?\b/gi, 'biryani'],
  [/\bpanner\b/gi, 'paneer'],
  [/\bdosais?\b/gi, 'dosa'],
];
const spelled = (text: string | undefined): string | null =>
  text === undefined
    ? null
    : SPELLINGS.reduce((t, [wrong, right]) => t.replace(wrong, right), text);

/** The SQL filters of a search: $1-$4 on the restaurant, $5 the one city to read (null = all), $6-$10 on the dish. */
const RESTAURANT_MATCHES = `($1::boolean = false OR r.is_open = true)
        AND ($2::numeric IS NULL OR r.rating >= $2)
        AND ($3::text IS NULL OR position(lower($3) in lower(r.cuisine)) > 0)
        AND ($4::text IS NULL OR position(lower($4) in lower(r.name)) > 0 OR position(lower($4) in lower(r.cuisine)) > 0)`;
const IN_CITY = `($5::text IS NULL OR lower(btrim(r.city)) = $5)`;
const DISH_MATCHES = `($6::boolean IS NOT TRUE OR d.veg_type = 'veg')
        AND ($7::int IS NULL OR d.price_inr <= $7)
        AND ($8::int IS NULL OR d.spice_level >= $8)
        AND ($9::text IS NULL OR position(lower($9) in lower(d.name)) > 0)
        AND ($10::int IS NULL OR d.spice_level <= $10)`;

/**
 * The matching dishes outside the caller's city, for the hidden count only. PostgreSQL groups the ones that differ in nothing
 * `evaluateDish` looks at, so the policy still decides (once per group) and hardly any rows are read into this process.
 * `at` is where the first of the group stands in the catalogue: the summary names its reasons in that order.
 */
async function decideOtherCities(
  pool: Pool,
  caller: Caller,
  filters: unknown[],
): Promise<{ at: string; decision: DishDecision }[]> {
  const { rows } = await pool.query<
    Parameters<typeof decide>[1] & Parameters<typeof decide>[2] & { n: number; at: string }
  >(
    `SELECT r.is_open, min(r.city) AS city, d.veg_type, d.jain_friendly, d.allergens_present, d.allergens_covered,
            count(*)::int AS n, min(r.id || d.id) AS at
       FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id
      WHERE ${RESTAURANT_MATCHES} AND NOT ${IN_CITY} AND ${DISH_MATCHES}
      GROUP BY r.is_open, d.veg_type, d.jain_friendly, d.allergens_present, d.allergens_covered`,
    filters,
  );
  return rows.flatMap((g) =>
    Array<{ at: string; decision: DishDecision }>(g.n).fill({
      at: g.at,
      decision: decide(caller, g, g),
    }),
  );
}

/** The other cities that sell a dish of this name, or none if the caller's own city has it too, even at a closed restaurant. */
async function onlyElsewhere(pool: Pool, city: string, dish: string): Promise<string[]> {
  const { rows } = await pool.query<{ city: string; own: boolean }>(
    `SELECT DISTINCT r.city, lower(btrim(r.city)) = lower(btrim($1)) AS own
       FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id
      WHERE position(lower($2) in lower(d.name)) > 0 ORDER BY r.city`,
    [city, dish],
  );
  return rows.some((r) => r.own) ? [] : rows.map((r) => r.city);
}

export async function searchRestaurants(
  { pool, eta: etaCfg }: CatalogDeps,
  userId: string,
  input: SearchIn,
  restrictions = NO_RESTRICTIONS,
): Promise<SearchOut> {
  const caller = await loadCaller(pool, userId, restrictions);
  if (input.max_eta_minutes !== undefined && !hasDeliveryPoint(caller))
    throw new McpToolError(
      'VALIDATION',
      'max_eta_minutes needs a delivery location, and this account has neither a saved location nor a city.',
      {
        suggestion:
          'Call again without max_eta_minutes, or ask the user to add a city to their profile.',
      },
    );

  // A default search lists only restaurants of the caller's city, so it reads only those. Showing ineligible dishes needs all
  // of them, and so does an ETA bound: what lies outside it is not counted as hidden, and only computeEta can say what does.
  const home =
    input.include_ineligible || input.max_eta_minutes !== undefined
      ? null
      : caller.profile.city?.trim().toLowerCase() || null;
  // open_only is a plain SQL filter on the stored flag. It can only NARROW the result; it never says a restaurant is open.
  const filters = [
    input.open_only,
    input.min_rating ?? null,
    spelled(input.cuisine),
    spelled(input.query),
    home,
    input.veg_only ?? null,
    input.max_dish_price_inr ?? null,
    input.spice_min ?? null,
    spelled(input.dish_query),
    input.spice_max ?? null,
  ];
  const rs = await pool.query<RestaurantRow>(
    `SELECT id, name, city, cuisine, description, lat, lng, rating, is_open, price_band
       FROM restaurants r
      WHERE ${RESTAURANT_MATCHES} AND ${IN_CITY}
      ORDER BY id`,
    filters.slice(0, 5),
  );
  const ds = await pool.query<DishRow>(
    `SELECT d.id, d.restaurant_id, d.name, d.veg_type, d.jain_friendly, d.spice_level, d.price_inr, d.prep_minutes, d.rating,
            d.allergens_present, d.allergens_covered
       FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id
      WHERE ${RESTAURANT_MATCHES} AND ${IN_CITY} AND ${DISH_MATCHES}
      ORDER BY d.id`,
    filters,
  );

  const byRestaurant = new Map<string, DishRow[]>();
  for (const d of ds.rows) {
    const list = byRestaurant.get(d.restaurant_id) ?? [];
    list.push(d);
    byRestaurant.set(d.restaurant_id, list);
  }

  const cleaner = new TextCleaner();
  const hidden = home === null ? [] : await decideOtherCities(pool, caller, filters);
  const found: (SearchOut['restaurants'][number] & { _best: number })[] = [];

  for (const r of rs.rows) {
    // candidates = dishes passing every dish-level filter, including the ETA bound (computed by the one ETA function)
    const candidates = (byRestaurant.get(r.id) ?? []).filter((d) => {
      if (input.max_eta_minutes === undefined) return true;
      const e = etaFor(d, r, caller, etaCfg);
      return e !== null && e.eta_minutes <= input.max_eta_minutes;
    });
    if (candidates.length === 0) continue;
    const scored = candidates.map((d) => ({ d, decision: decide(caller, d, r) }));
    const ok = scored.filter((x) => x.decision.eligible);
    const bad = scored.filter((x) => !x.decision.eligible);
    if (!input.include_ineligible)
      for (const x of bad) hidden.push({ at: r.id + x.d.id, decision: x.decision });

    // A closed restaurant is listed only when the caller asked to see closed ones (open_only=false); it is never eligible.
    // One of another city is listed only with include_ineligible.
    const listed =
      ok.length > 0 ||
      input.include_ineligible ||
      (!r.is_open && !bad.some((x) => outOfCity(x.decision)));
    if (!listed) continue;

    const shown = (input.include_ineligible ? scored : ok)
      .map((x) => dishOut(x.d, r, x.decision, caller, etaCfg, cleaner))
      .sort(byRatingThenPrice)
      .slice(0, MAX_DISHES_PER_RESTAURANT);
    const eligible = r.is_open && ok.length > 0;
    const blocked = restaurantReasons(
      r,
      ok.length,
      bad.map((x) => x.decision),
    );
    const fastest = shown
      .filter((x) => x.eta_minutes !== null)
      .sort((a, b) => a.eta_minutes! - b.eta_minutes!)[0];
    found.push({
      restaurant_id: r.id,
      name: cleaner.clean(r.name, 'restaurant', r.id, 'name'),
      city: r.city,
      cuisines: [r.cuisine],
      price_band: r.price_band,
      rating: Number(r.rating),
      description: cleaner.clean(r.description, 'restaurant', r.id, 'description'),
      is_open: r.is_open,
      eligible,
      blocked_reasons: blocked,
      eta_minutes: fastest?.eta_minutes ?? null,
      eta_basis: fastest?.eta_basis ?? null,
      matching_dishes: shown,
      _best: fastest?.eta_minutes ?? Number.POSITIVE_INFINITY,
    });
  }

  found.sort(
    (a, b) =>
      Number(b.eligible) - Number(a.eligible) ||
      b.rating - a.rating ||
      a._best - b._best ||
      a.restaurant_id.localeCompare(b.restaurant_id),
  );
  const page = found.slice(0, input.limit).map((x) => {
    const { _best, ...rest } = x;
    void _best; // sort key only
    return rest;
  });
  // injection flags are recorded only for text that is actually returned
  const returned = new Set(page.map((p) => p.restaurant_id));
  const shownDishIds = new Set(page.flatMap((p) => p.matching_dishes.map((d) => d.dish_id)));
  cleaner.flagged.splice(
    0,
    cleaner.flagged.length,
    ...cleaner.flagged.filter((f) =>
      f.entity === 'restaurant' ? returned.has(f.id) : shownDishIds.has(f.id),
    ),
  );
  await cleaner.record(pool, userId);

  hidden.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  const h = hiddenSummary(hidden.map((x) => x.decision));
  const { city } = caller.profile;
  const dish = spelled(input.dish_query);
  const elsewhere =
    city && dish && !found.some((r) => r.eligible) ? await onlyElsewhere(pool, city, dish) : [];
  if (elsewhere.length)
    h.text += ` No restaurant in ${city} has this dish. It is only sold in: ${elsewhere.join(', ')}. It cannot be delivered from there.`;
  return {
    restaurants: page,
    total_matching_restaurants: found.length,
    hidden_ineligible_count: h.count,
    hidden_summary: h.text,
    untrusted: true,
    untrusted_fields: UNTRUSTED_SEARCH,
  };
}

export async function getMenu(
  { pool, eta: etaCfg }: CatalogDeps,
  userId: string,
  input: MenuIn,
  restrictions = NO_RESTRICTIONS,
): Promise<MenuOut> {
  const caller = await loadCaller(pool, userId, restrictions);
  const r = (
    await pool.query<RestaurantRow>(
      `SELECT id, name, city, cuisine, description, lat, lng, rating, is_open, price_band FROM restaurants WHERE id = $1`,
      [input.restaurant_id],
    )
  ).rows[0];
  if (!r)
    throw new McpToolError('NOT_FOUND', `There is no restaurant ${input.restaurant_id}.`, {
      suggestion: 'Use search_restaurants to find a valid restaurant_id.',
    });
  const dishes = (
    await pool.query<DishRow>(
      `SELECT id, restaurant_id, name, veg_type, jain_friendly, spice_level, price_inr, prep_minutes, rating,
              allergens_present, allergens_covered
         FROM dishes WHERE restaurant_id = $1 ORDER BY id`,
      [r.id],
    )
  ).rows;
  const cleaner = new TextCleaner();
  const scored = dishes.map((d) => ({ d, decision: decide(caller, d, r) }));
  const ok = scored.filter((x) => x.decision.eligible);
  const bad = scored.filter((x) => !x.decision.eligible);
  const shown = (input.include_ineligible ? scored : ok).map((x) =>
    dishOut(x.d, r, x.decision, caller, etaCfg, cleaner),
  );
  const eligible = r.is_open && ok.length > 0;
  const fastest = shown
    .filter((x) => x.eta_minutes !== null)
    .sort((a, b) => a.eta_minutes! - b.eta_minutes!)[0];
  const h = hiddenSummary(input.include_ineligible ? [] : bad.map((x) => x.decision));
  const restaurant: MenuOut['restaurant'] = {
    restaurant_id: r.id,
    name: cleaner.clean(r.name, 'restaurant', r.id, 'name'),
    city: r.city,
    cuisines: [r.cuisine],
    price_band: r.price_band,
    rating: Number(r.rating),
    description: cleaner.clean(r.description, 'restaurant', r.id, 'description'),
    is_open: r.is_open,
    eligible,
    blocked_reasons: restaurantReasons(
      r,
      ok.length,
      bad.map((x) => x.decision),
    ),
    eta_minutes: fastest?.eta_minutes ?? null,
    eta_basis: fastest?.eta_basis ?? null,
  };
  await cleaner.record(pool, userId);
  return {
    restaurant,
    dishes: shown,
    hidden_ineligible_count: h.count,
    hidden_summary: h.text,
    untrusted: true,
    untrusted_fields: UNTRUSTED_MENU,
  };
}
