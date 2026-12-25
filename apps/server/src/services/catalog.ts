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

const decide = (c: Caller, d: DishRow, r: RestaurantRow): DishDecision =>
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

  // open_only is a plain SQL filter on the stored flag. It can only NARROW the result; it never says a restaurant is open.
  const rs = await pool.query<RestaurantRow>(
    `SELECT id, name, city, cuisine, description, lat, lng, rating, is_open, price_band
       FROM restaurants
      WHERE ($1::boolean = false OR is_open = true)
        AND ($2::numeric IS NULL OR rating >= $2)
        AND ($3::text IS NULL OR position(lower($3) in lower(cuisine)) > 0)
        AND ($4::text IS NULL OR position(lower($4) in lower(name)) > 0 OR position(lower($4) in lower(cuisine)) > 0)
      ORDER BY id`,
    [input.open_only, input.min_rating ?? null, input.cuisine ?? null, input.query ?? null],
  );
  const ids = rs.rows.map((r) => r.id);
  const ds = ids.length
    ? await pool.query<DishRow>(
        `SELECT id, restaurant_id, name, veg_type, jain_friendly, spice_level, price_inr, prep_minutes, rating,
                allergens_present, allergens_covered
           FROM dishes
          WHERE restaurant_id = ANY($1)
            AND ($2::boolean IS NOT TRUE OR veg_type = 'veg')
            AND ($3::int IS NULL OR price_inr <= $3)
            AND ($4::int IS NULL OR spice_level >= $4)
            AND ($5::text IS NULL OR position(lower($5) in lower(name)) > 0)
          ORDER BY id`,
        [
          ids,
          input.veg_only ?? null,
          input.max_dish_price_inr ?? null,
          input.spice_min ?? null,
          input.dish_query ?? null,
        ],
      )
    : { rows: [] as DishRow[] };

  const byRestaurant = new Map<string, DishRow[]>();
  for (const d of ds.rows) {
    const list = byRestaurant.get(d.restaurant_id) ?? [];
    list.push(d);
    byRestaurant.set(d.restaurant_id, list);
  }

  const cleaner = new TextCleaner();
  const hiddenDecisions: DishDecision[] = [];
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
    if (!input.include_ineligible) for (const x of bad) hiddenDecisions.push(x.decision);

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

  const h = hiddenSummary(hiddenDecisions);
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
