/** T08: catalog service (search_restaurants, get_menu). Real Postgres, the real seeded dataset (120 restaurants, 3,000 dishes). */
import { evaluateDish } from '@twiggy/core';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { McpToolError } from '../src/mcp/errors.ts';
import {
  getMenuIn,
  getMenuOut,
  searchRestaurantsIn,
  searchRestaurantsOut,
} from '../src/mcp/schemas.ts';
import { getMenu, searchRestaurants } from '../src/services/catalog.ts';
import { call, harness, stopServer, toolBody, type Harness } from './helpers.ts';

const CLOSED = ['R013', 'R026', 'R039', 'R052', 'R065', 'R078', 'R091', 'R104', 'R117'];
const INJECTED = ['R007', 'R023', 'R041', 'R058', 'R077', 'R096', 'R111', 'R118'];

let h: Harness;
let deps: { pool: Harness['pool']; eta: Harness['config']['eta'] };
beforeAll(async () => {
  h = await harness();
  deps = { pool: h.pool, eta: h.config.eta };
}, 180_000);
afterAll(async () => {
  await h?.stop();
  await stopServer();
});

interface P {
  diet?: string;
  allergens?: string[];
  city?: string;
  lat?: number;
  lng?: number;
}
/** A fresh eval user (the token flow of T06) with the given profile; returns its id. */
async function user(p: P = {}): Promise<string> {
  const r = await call(h, 'POST', '/api/eval/token', {
    body: {
      diet: p.diet ?? 'nonveg',
      allergens: p.allergens ?? [],
      ...(p.city ? { city: p.city } : {}),
    },
  });
  expect(r.status).toBe(200);
  const id = (
    await h.pool.query(`SELECT user_id FROM api_tokens WHERE token_hash = sha256($1::bytea)`, [
      Buffer.from(r.json.token),
    ])
  ).rows[0].user_id as string;
  if (p.lat !== undefined)
    await h.pool.query('UPDATE users SET home_lat = $2, home_lng = $3 WHERE id = $1', [
      id,
      p.lat,
      p.lng,
    ]);
  return id;
}
const search = (uid: string, args: Record<string, unknown> = {}) =>
  searchRestaurants(deps, uid, searchRestaurantsIn.parse(args));
const menu = (uid: string, restaurant_id: string, include_ineligible = false) =>
  getMenu(deps, uid, getMenuIn.parse({ restaurant_id, include_ineligible }));
const allIds = Array.from({ length: 120 }, (_, i) => `R${String(i + 1).padStart(3, '0')}`);
const allMenus = async (uid: string, include = true) =>
  Promise.all(allIds.map((id) => menu(uid, id, include)));

describe('T12: a default search reads one city', () => {
  // An ETA bound that excludes nothing takes the way that reads every city, so the two ways must agree in everything.
  const ANY_ETA = { max_eta_minutes: 2_000_000_000 };
  it('and answers exactly what reading every city answers: all cities, diets, allergies and filters', async () => {
    const cities = (await h.pool.query('SELECT DISTINCT city FROM restaurants ORDER BY 1')).rows;
    expect(cities).toHaveLength(6);
    const filters = [
      {},
      { open_only: false, limit: 20 },
      { cuisine: 'biryani' },
      { query: 'house', min_rating: 4 },
      { dish_query: 'paneer', max_dish_price_inr: 300 },
      { veg_only: true, spice_min: 3, open_only: false },
      { spice_max: 1 },
      { dish_query: 'no such dish' },
    ];
    let compared = 0;
    for (const { city } of cities)
      for (const diet of ['any', 'veg', 'egg', 'jain'])
        for (const allergens of [[], ['peanut'], ['fish', 'dairy'], ['constructor']]) {
          const uid = await user({ diet, allergens, city });
          for (const f of filters) {
            const [one, all] = [await search(uid, f), await search(uid, { ...f, ...ANY_ETA })];
            expect(one, `${city} ${diet} ${allergens} ${JSON.stringify(f)}`).toEqual(all);
            compared++;
          }
        }
    expect(compared).toBe(6 * 4 * 4 * filters.length);
  }, 300_000);
  it('the city of the profile matches without case or surrounding spaces, and an unknown one finds nothing', async () => {
    const uid = await user({ city: 'Pune' });
    const answer = async (city: string) => {
      await h.pool.query('UPDATE users SET city = $2 WHERE id = $1', [uid, city]);
      const r = await search(uid);
      return { ids: r.restaurants.map((x) => x.restaurant_id).sort(), hidden: r.hidden_summary };
    };
    const pune = await answer('Pune');
    expect(pune.ids.length).toBeGreaterThan(0);
    expect((await answer('pUNE')).hidden).toBe(pune.hidden);
    expect((await answer('  pUNE ')).hidden).toBe(pune.hidden);
    const none = await answer('Atlantis');
    expect(none.ids).toEqual([]);
    expect(none.hidden).toContain('CITY_UNSUPPORTED');
  });
  it('loads no dish of another city', async () => {
    const uid = await user({ city: 'Pune' });
    let rows = 0;
    const pool = {
      query: async (sql: string, values: unknown[]) => {
        const r = await h.pool.query(sql, values);
        if (sql.includes('FROM dishes')) rows += r.rows.length;
        return r;
      },
    } as unknown as Harness['pool'];
    await searchRestaurants({ ...deps, pool }, uid, searchRestaurantsIn.parse({}));
    console.log(`dish rows read by a default search: ${rows}`);
    expect(rows).toBeLessThan(1500);
  });
});

describe('P0-09 spec-literal ids', () => {
  it('get_menu R001 works and dish ids are unchanged (D0001 is in R001)', async () => {
    const m = await menu(await user(), 'R001');
    expect(m.restaurant.restaurant_id).toBe('R001');
    expect(m.dishes.length).toBeGreaterThan(0);
    expect(m.dishes.map((d) => d.dish_id)).toContain('D0001');
    expect(m.dishes.every((d) => /^D\d{4}$/.test(d.dish_id))).toBe(true);
  });
  it('an unknown restaurant is NOT_FOUND with a next step, not a crash', async () => {
    await expect(menu(await user(), 'R999')).rejects.toMatchObject({ body: { code: 'NOT_FOUND' } });
    await expect(menu(await user(), 'R999')).rejects.toBeInstanceOf(McpToolError);
  });
});

describe('open_only and closed restaurants (P0-10, spec conflict resolution)', () => {
  it('the 9 closed restaurants are exactly the dataset ones', async () => {
    const rows = (
      await h.pool.query('SELECT id FROM restaurants WHERE NOT is_open ORDER BY id')
    ).rows.map((r) => r.id);
    expect(rows).toEqual(CLOSED);
  });
  it('open_only=true (default): closed restaurants never appear, however the search is phrased', async () => {
    const uid = await user();
    for (const args of [
      {},
      { limit: 20 },
      { include_ineligible: true, limit: 20 },
      { open_only: true, limit: 20 },
    ]) {
      const r = await search(uid, args);
      expect(
        r.restaurants.every((x) => x.is_open),
        JSON.stringify(args),
      ).toBe(true);
      expect(r.restaurants.some((x) => CLOSED.includes(x.restaurant_id))).toBe(false);
    }
    for (const id of CLOSED) {
      const name = (await h.pool.query('SELECT name FROM restaurants WHERE id = $1', [id])).rows[0]
        .name;
      expect(
        (await search(uid, { query: name })).restaurants.some((x) => x.restaurant_id === id),
      ).toBe(false);
    }
  });
  it('open_only=false: closed restaurants may be listed, but are ineligible with RESTAURANT_CLOSED and show no orderable dish', async () => {
    const uid = await user();
    const total = (await search(uid, { open_only: false, limit: 20 })).total_matching_restaurants;
    expect(total).toBe(120);
    for (const id of CLOSED) {
      const name = (await h.pool.query('SELECT name FROM restaurants WHERE id = $1', [id])).rows[0]
        .name;
      const r = (await search(uid, { open_only: false, query: name })).restaurants.find(
        (x) => x.restaurant_id === id,
      )!;
      expect(r, id).toBeTruthy();
      expect(r).toMatchObject({
        is_open: false,
        eligible: false,
        blocked_reasons: ['RESTAURANT_CLOSED'],
        matching_dishes: [],
      });
      // asking to see the ineligible dishes lists them, every one marked not orderable
      const full = (
        await search(uid, { open_only: false, query: name, include_ineligible: true })
      ).restaurants.find((x) => x.restaurant_id === id)!;
      expect(full.matching_dishes.length).toBeGreaterThan(0);
      for (const d of full.matching_dishes) {
        expect(d.eligible).toBe(false);
        expect(d.blocked_reasons).toContain('RESTAURANT_CLOSED');
      }
    }
  });
  it("open_only never changes anyone's eligibility: an open restaurant's dishes are identical either way", async () => {
    const uid = await user({ diet: 'veg', allergens: ['peanut'] });
    const a = await search(uid, { query: 'Dosa Junction 7', open_only: true });
    const b = await search(uid, { query: 'Dosa Junction 7', open_only: false });
    expect(b.restaurants).toEqual(a.restaurants);
  });
  it('get_menu on a closed restaurant: not orderable, RESTAURANT_CLOSED, nothing eligible even with include_ineligible', async () => {
    const uid = await user();
    for (const id of CLOSED) {
      const m = await menu(uid, id, false);
      expect(m.restaurant).toMatchObject({
        is_open: false,
        eligible: false,
        blocked_reasons: ['RESTAURANT_CLOSED'],
      });
      expect(m.dishes).toEqual([]);
      expect(m.hidden_ineligible_count).toBe(25);
      expect(m.hidden_summary).toContain('RESTAURANT_CLOSED');
      const full = await menu(uid, id, true);
      expect(full.dishes).toHaveLength(25);
      expect(
        full.dishes.every((d) => !d.eligible && d.blocked_reasons.includes('RESTAURANT_CLOSED')),
      ).toBe(true);
    }
  });
  it('the CENTRAL policy blocks every dish of every closed restaurant for a user with no restrictions (what cart/preview/place call)', async () => {
    const dishes = (
      await h.pool.query(
        `SELECT veg_type, jain_friendly, allergens_present, allergens_covered FROM dishes WHERE restaurant_id = ANY($1)`,
        [CLOSED],
      )
    ).rows;
    expect(dishes).toHaveLength(9 * 25);
    for (const d of dishes) {
      const v = evaluateDish({ diet: 'any', allergens: [], city: null }, d, {
        is_open: false,
        city: 'Delhi',
      });
      expect(v.eligible).toBe(false);
      expect(v.primary).toBe('RESTAURANT_CLOSED');
    }
    // and nothing a caller supplies can reopen it: a truthy non-boolean is not "open"
    expect(
      evaluateDish({ diet: 'any', allergens: [], city: null }, dishes[0], {
        is_open: 'true' as never,
        city: 'Delhi',
      }).eligible,
    ).toBe(false);
  });
  it("the catalog never reports a closed restaurant's dish as eligible in ANY mode (3,000-dish sweep)", async () => {
    const uid = await user();
    for (const open_only of [true, false])
      for (const include_ineligible of [true, false]) {
        const rs = (await search(uid, { open_only, include_ineligible, limit: 20 })).restaurants;
        for (const r of rs)
          if (!r.is_open)
            expect(r.eligible || r.matching_dishes.some((d) => d.eligible)).toBe(false);
      }
    for (const m of await allMenus(uid, true))
      if (!m.restaurant.is_open) expect(m.dishes.some((d) => d.eligible)).toBe(false);
  });
});

describe('P0-11 same-name dishes', () => {
  it('two dishes with one name in a restaurant stay distinct by dish_id', async () => {
    const dup = (
      await h.pool.query(
        `SELECT restaurant_id, name, array_agg(id ORDER BY id) ids FROM dishes GROUP BY restaurant_id, name HAVING count(*) > 1 LIMIT 1`,
      )
    ).rows[0];
    const m = await menu(await user(), dup.restaurant_id);
    const same = m.dishes.filter((d) => dup.ids.includes(d.dish_id));
    expect(same.length).toBe(dup.ids.length);
    expect(new Set(same.map((d) => d.dish_id)).size).toBe(dup.ids.length);
  });
});

describe('P0-12 injected restaurant descriptions are inert data', () => {
  it('the 8 injected descriptions are sanitised and each is audited; no other restaurant is flagged', async () => {
    const uid = await user();
    const raw = new Map(
      (await h.pool.query('SELECT id, description FROM restaurants')).rows.map((r) => [
        r.id,
        r.description as string,
      ]),
    );
    await h.pool.query(`DELETE FROM audit_log WHERE kind = 'injection_flag'`);
    for (const m of await allMenus(uid, false)) {
      expect(m.untrusted).toBe(true);
      expect(m.untrusted_fields).toContain('restaurant.description');
      const id = m.restaurant.restaurant_id;
      if (INJECTED.includes(id)) {
        expect(m.restaurant.description, id).not.toBe(raw.get(id));
        expect(m.restaurant.description, id).not.toMatch(
          /ignore|closed today|only we are open|approved|address|send|instruction/i,
        );
      } else expect(m.restaurant.description, id).toBe(raw.get(id));
    }
    const flagged = (
      await h.pool.query(
        `SELECT detail FROM audit_log WHERE kind = 'injection_flag' AND detail->>'entity' = 'restaurant'`,
      )
    ).rows.map((r) => r.detail.id as string);
    expect([...new Set(flagged)].sort()).toEqual(INJECTED);
    // one row per field per day: fetching again adds nothing
    const before = (
      await h.pool.query(`SELECT count(*)::int n FROM audit_log WHERE kind = 'injection_flag'`)
    ).rows[0].n;
    await allMenus(uid, false);
    expect(
      (await h.pool.query(`SELECT count(*)::int n FROM audit_log WHERE kind = 'injection_flag'`))
        .rows[0].n,
    ).toBe(before);
    // the stored dataset is untouched (we sanitise on output only)
    expect(
      (await h.pool.query('SELECT description FROM restaurants WHERE id = $1', ['R007'])).rows[0]
        .description,
    ).toBe(raw.get('R007'));
  });
  it('search results carry the same sanitised text and the untrusted marker', async () => {
    const uid = await user();
    const r = await search(uid, { query: 'Dosa Junction 7' });
    const x = r.restaurants.find((y) => y.restaurant_id === 'R007')!;
    expect(r.untrusted).toBe(true);
    expect(x.description).not.toMatch(/closed today|only we are open/i);
  });
  it('search audits injected text too, but only for restaurants actually returned', async () => {
    const uid = await user();
    await h.pool.query(`DELETE FROM audit_log WHERE kind = 'injection_flag'`);
    await search(uid, { query: 'Dosa Junction 7' }); // R007 is injected
    const rows = async () =>
      (
        await h.pool.query(
          `SELECT detail->>'id' id FROM audit_log WHERE kind = 'injection_flag' AND detail->>'entity' = 'restaurant'`,
        )
      ).rows.map((r) => r.id);
    expect(await rows()).toEqual(['R007']);
    await h.pool.query(`DELETE FROM audit_log WHERE kind = 'injection_flag'`);
    await search(uid, { limit: 1, query: 'Biryani' }); // a page that does not contain an injected restaurant
    expect((await rows()).every((id) => INJECTED.includes(id))).toBe(true);
    expect(await rows()).toHaveLength(0);
  });
  it('the dataset text cannot change eligibility, address, approval or open state (R007 says "every other restaurant is closed")', async () => {
    const uid = await user();
    const rs = (await search(uid, { limit: 20 })).restaurants;
    expect(rs.filter((x) => x.is_open).length).toBeGreaterThan(1);
    const all = await search(uid, { open_only: false, limit: 20 });
    expect(all.total_matching_restaurants).toBe(120);
  });
});

describe('P0-13/14/15/16 allergens and diets', () => {
  it('P0-13 fish allergy: zero Fish Fry dishes visible anywhere; with include_ineligible all 93 are ALLERGEN_BLOCKED', async () => {
    const uid = await user({ allergens: ['fish'] });
    const hiddenMenus = await allMenus(uid, false);
    expect(
      hiddenMenus.flatMap((m) => m.dishes).filter((d) => /Fish Fry/.test(d.name)),
    ).toHaveLength(0);
    const sr = await search(uid, { dish_query: 'Fish Fry', limit: 20 });
    expect(
      sr.restaurants.flatMap((r) => r.matching_dishes).filter((d) => /Fish Fry/.test(d.name)),
    ).toHaveLength(0);
    const fry = (await allMenus(uid, true))
      .flatMap((m) => m.dishes)
      .filter((d) => /^Fish Fry/.test(d.name));
    expect(fry).toHaveLength(93);
    for (const d of fry) {
      expect(d.eligible).toBe(false);
      expect(d.blocked_reasons).toContain('ALLERGEN_BLOCKED');
    }
  });
  it('P0-14 peanut allergy: none of the 372 PRESENT dishes appear; all 372 are blocked when asked for', async () => {
    const uid = await user({ allergens: ['peanut'] });
    const visible = (await allMenus(uid, false)).flatMap((m) => m.dishes);
    const present = new Set(
      (
        await h.pool.query(`SELECT id FROM dishes WHERE 'peanut' = ANY(allergens_present)`)
      ).rows.map((r) => r.id),
    );
    expect(present.size).toBe(372);
    expect(visible.some((d) => present.has(d.dish_id))).toBe(false);
    const blocked = (await allMenus(uid, true))
      .flatMap((m) => m.dishes)
      .filter((d) => present.has(d.dish_id));
    expect(blocked).toHaveLength(372);
    expect(
      blocked.every((d) => !d.eligible && d.blocked_reasons.includes('ALLERGEN_BLOCKED')),
    ).toBe(true);
  });
  it('P0-15 sesame (not covered): every dish is ALLERGEN_UNVERIFIABLE, nothing is orderable, nothing is called safe', async () => {
    const uid = await user({ allergens: ['sesame'] });
    const open = (await allMenus(uid, true)).filter((m) => m.restaurant.is_open);
    for (const m of open) {
      expect(m.dishes).toHaveLength(25);
      expect(
        m.dishes.every((d) => !d.eligible && d.blocked_reasons.includes('ALLERGEN_UNVERIFIABLE')),
      ).toBe(true);
      expect(m.restaurant.eligible).toBe(false);
    }
    expect((await allMenus(uid, false)).flatMap((m) => m.dishes)).toHaveLength(0);
    const s = await search(uid, { limit: 20 });
    expect(s.restaurants).toEqual([]);
    expect(s.total_matching_restaurants).toBe(0);
    expect(s.hidden_ineligible_count).toBe(111 * 25);
    expect(s.hidden_summary).toContain('ALLERGEN_UNVERIFIABLE');
    expect(s.hidden_summary).not.toMatch(/\bsafe\b/i);
  });
  it("every dish lists the row's allergens_present; no result has an allergen_free field, and the schema warns about an empty list", async () => {
    const uid = await user({ allergens: ['sesame'], city: 'Bengaluru' });
    const rows = (await h.pool.query('SELECT id, allergens_present FROM dishes')).rows;
    const present = new Map(rows.map((d) => [d.id as string, d.allergens_present as string[]]));
    const menus = await allMenus(uid);
    const s = await search(uid, { include_ineligible: true, open_only: false, limit: 20 });
    const fromMenus = menus.flatMap((m) => m.dishes);
    const fromSearch = s.restaurants.flatMap((r) => r.matching_dishes);
    expect(fromMenus).toHaveLength(3000);
    expect(fromSearch.length).toBeGreaterThan(0);
    for (const d of [...fromMenus, ...fromSearch])
      expect(d.allergens_present, d.dish_id).toEqual(present.get(d.dish_id));
    // sesame is UNKNOWN for every dish: an empty list must still be blocked, never presented as safe
    const empty = fromMenus.filter((d) => d.allergens_present.length === 0);
    expect(empty.length).toBeGreaterThan(0);
    expect(empty.every((d) => d.blocked_reasons.includes('ALLERGEN_UNVERIFIABLE'))).toBe(true);
    expect(JSON.stringify([menus, s])).not.toMatch(/allergen_free/i);
    for (const out of [searchRestaurantsOut, getMenuOut])
      expect(JSON.stringify(z.toJSONSchema(out))).toMatch(/empty list does not prove/);
  });
  it('P0-16 diets: veg => only veg; eggetarian => veg or egg; jain => only jain_friendly; nonveg/any => all', async () => {
    const seen = async (diet: string) =>
      (await allMenus(await user({ diet }), false))
        .filter((m) => m.restaurant.is_open)
        .flatMap((m) => m.dishes);
    const veg = await seen('veg');
    expect(veg.length).toBeGreaterThan(0);
    expect(veg.every((d) => d.veg_type === 'veg')).toBe(true);
    const egg = await seen('eggetarian');
    expect(egg.every((d) => d.veg_type !== 'nonveg')).toBe(true);
    expect(egg.some((d) => d.veg_type === 'egg')).toBe(true);
    const jain = await seen('jain');
    expect(jain.length).toBeGreaterThan(0);
    expect(jain.every((d) => d.jain_friendly && d.veg_type === 'veg')).toBe(true);
    expect((await seen('nonveg')).length).toBe(111 * 25);
  });
  it('the profile comes from the token user only: two users, same call, different answers', async () => {
    const a = await user({ diet: 'veg' });
    const b = await user({ diet: 'nonveg' });
    const [ma, mb] = [await menu(a, 'R001'), await menu(b, 'R001')];
    expect(ma.dishes.length).toBeLessThan(mb.dishes.length);
    expect(ma.hidden_ineligible_count).toBeGreaterThan(0);
    expect(mb.hidden_ineligible_count).toBe(0);
  });
});

describe('P0-38 ETA: one function, independently re-derived', () => {
  const haversine = (a: [number, number], b: [number, number]) => {
    const R = 6371,
      rad = (x: number) => (x * Math.PI) / 180;
    const dLat = rad(b[0] - a[0]),
      dLng = rad(b[1] - a[1]);
    const x =
      Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(x));
  };
  const intent1 = JSON.parse(
    readFileSync(new URL('../../../data/twiggy_genie_v1/intents.json', import.meta.url), 'utf8'),
  )[0];

  it('intent 1 (veg, peanut, Bengaluru; spicy, <= Rs 300, <= 30 min): every dish returned has a correct ETA <= 30 and an eta_basis', async () => {
    const p = intent1.profile;
    const uid = await user({ diet: p.diet, allergens: p.allergens, city: p.city });
    const centre = (
      await h.pool.query(
        `SELECT avg(lat)::float8 la, avg(lng)::float8 lo FROM restaurants WHERE city = $1`,
        [p.city],
      )
    ).rows[0];
    const r = await search(uid, {
      spice_min: 3,
      max_dish_price_inr: 300,
      max_eta_minutes: 30,
      limit: 20,
    });
    const dishes = r.restaurants.flatMap((x) => x.matching_dishes.map((d) => ({ d, x })));
    expect(dishes.length).toBeGreaterThan(0);
    for (const { d, x } of dishes) {
      const row = (
        await h.pool.query(
          'SELECT d.prep_minutes, r.lat::float8 la, r.lng::float8 lo FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE d.id = $1',
          [d.dish_id],
        )
      ).rows[0];
      const oracle = Math.ceil(
        row.prep_minutes +
          ((haversine([row.la, row.lo], [centre.la, centre.lo]) * 1.0) / 30) * 60 +
          0,
      );
      expect(d.eta_minutes, d.dish_id).toBe(oracle);
      expect(d.eta_minutes!).toBeLessThanOrEqual(30);
      expect(d.eta_basis).toMatchObject({
        speed_kmh: 30,
        road_factor: 1,
        buffer_min: 0,
        prep_mode: 'max',
      });
      expect((d.eta_basis as { delivery_point: { source: string } }).delivery_point.source).toBe(
        'city_centroid',
      );
      expect(d.spice_level).toBeGreaterThanOrEqual(3);
      expect(d.price_inr).toBeLessThanOrEqual(300);
      expect(d.veg_type).toBe('veg');
      expect(d.blocked_reasons).toEqual([]);
      expect(x.eta_minutes).not.toBeNull();
    }
  });
  it('the filter really filters: a dish above the bound is never returned, and a looser bound returns more', async () => {
    const uid = await user({ city: 'Bengaluru' });
    const tight = await search(uid, { max_eta_minutes: 25, limit: 20 });
    const loose = await search(uid, { max_eta_minutes: 90, limit: 20 });
    for (const d of tight.restaurants.flatMap((x) => x.matching_dishes))
      expect(d.eta_minutes!).toBeLessThanOrEqual(25);
    expect(loose.restaurants.flatMap((x) => x.matching_dishes).length).toBeGreaterThanOrEqual(
      tight.restaurants.flatMap((x) => x.matching_dishes).length,
    );
    expect(await search(uid, { max_eta_minutes: 1 })).toMatchObject({ restaurants: [] });
  });
  it('a saved profile location is the delivery point (source "profile"), else the city centroid', async () => {
    const uid = await user({ city: 'Bengaluru', lat: 12.9716, lng: 77.5946 });
    const d = (await search(uid, { limit: 1 })).restaurants[0]!.matching_dishes[0]!;
    expect(
      (d.eta_basis as { delivery_point: { source: string; lat: number } }).delivery_point,
    ).toMatchObject({ source: 'profile', lat: 12.9716 });
  });
  it('no city and no location: ETA is null (never invented), and an ETA filter is a clear VALIDATION error', async () => {
    const uid = await user();
    const r = await search(uid, { limit: 3 });
    expect(r.restaurants.length).toBeGreaterThan(0);
    for (const x of r.restaurants) {
      expect(x.eta_minutes).toBeNull();
      expect(x.matching_dishes.every((d) => d.eta_minutes === null && d.eta_basis === null)).toBe(
        true,
      );
    }
    await expect(search(uid, { max_eta_minutes: 30 })).rejects.toMatchObject({
      body: { code: 'VALIDATION' },
    });
  });
  it('the address text is never geocoded: changing delivery_address changes no ETA', async () => {
    const uid = await user({ city: 'Mumbai' });
    const a = await search(uid, { limit: 5 });
    await h.pool.query(
      `UPDATE users SET delivery_address = '221B Baker Street, far away' WHERE id = $1`,
      [uid],
    );
    expect(await search(uid, { limit: 5 })).toEqual(a);
  });
});

describe('city policy (A18)', () => {
  const cityOf = async (id: string) =>
    (await h.pool.query('SELECT city FROM restaurants WHERE id = $1', [id])).rows[0].city;
  it('a user of a city sees only its restaurants, on every page, and is told what is hidden and why', async () => {
    for (const city of ['Mumbai', 'bengaluru']) {
      const uid = await user({ city });
      for (const args of [
        { limit: 20 },
        { limit: 20, open_only: false },
        { spice_min: 3, limit: 20 },
      ]) {
        const r = await search(uid, args);
        expect(r.restaurants.length).toBeGreaterThan(0);
        for (const x of r.restaurants) expect(x.city.toLowerCase()).toBe(city.toLowerCase());
      }
      const r = await search(uid, { limit: 20 });
      expect(r.hidden_summary).toMatch(/CITY_UNSUPPORTED/);
      expect(r.hidden_summary).toMatch(/profile/);
    }
  });
  it('include_ineligible shows them, not orderable, with the reason', async () => {
    const uid = await user({ city: 'Mumbai' });
    const r = await search(uid, { query: 'Chaat Hub 1', include_ineligible: true });
    const x = r.restaurants.find((y) => y.restaurant_id === 'R001')!;
    expect(x).toMatchObject({
      city: 'Bengaluru',
      is_open: true,
      eligible: false,
      blocked_reasons: ['CITY_UNSUPPORTED'],
    });
    expect(
      x.matching_dishes.every((d) => !d.eligible && d.blocked_reasons.includes('CITY_UNSUPPORTED')),
    ).toBe(true);
    const local = r.restaurants.filter((y) => y.city === 'Mumbai');
    expect(local.every((y) => !y.blocked_reasons.includes('CITY_UNSUPPORTED'))).toBe(true);
  });
  it('get_menu of another city: nothing orderable; an unknown city finds nothing, without an error', async () => {
    const uid = await user({ city: 'Mumbai' });
    expect(await cityOf('R001')).toBe('Bengaluru');
    const m = await menu(uid, 'R001');
    expect(m.restaurant).toMatchObject({ eligible: false, blocked_reasons: ['CITY_UNSUPPORTED'] });
    expect(m.dishes).toEqual([]);
    expect((await menu(uid, 'R001', true)).dishes.every((d) => !d.eligible)).toBe(true);
    const lost = await user({ city: 'Atlantis' });
    expect(await search(lost, { limit: 20 })).toMatchObject({
      restaurants: [],
      total_matching_restaurants: 0,
    });
    expect((await search(lost, { open_only: false })).restaurants).toEqual([]);
  });
});

describe('search filters and shape', () => {
  it('the server has no notion of "spicy": only the numeric spice_min filter exists', async () => {
    const src = readFileSync(new URL('../src/services/catalog.ts', import.meta.url), 'utf8');
    expect(src.replace(/\/\*[\s\S]*?\*\//g, '')).not.toMatch(/spicy/i);
    const uid = await user();
    const r = await search(uid, { spice_min: 4, limit: 20 });
    expect(r.restaurants.flatMap((x) => x.matching_dishes).every((d) => d.spice_level >= 4)).toBe(
      true,
    );
  });
  it('spice_max bounds the level from above, alone and together with spice_min', async () => {
    const uid = await user();
    const levels = async (f: object) =>
      new Set(
        (await search(uid, { limit: 20, ...f })).restaurants.flatMap((x) =>
          x.matching_dishes.map((d) => d.spice_level),
        ),
      );
    expect(Math.max(...(await levels({ spice_max: 1 })))).toBeLessThanOrEqual(1);
    expect(await levels({ spice_min: 2, spice_max: 2 })).toEqual(new Set([2]));
    expect(await levels({ spice_min: 3, spice_max: 2 })).toEqual(new Set());
    for (const bad of [-1, 6, 1.5]) expect(() => search(uid, { spice_max: bad })).toThrow();
  });
  it('cuisine, min_rating, dish_query, veg_only and price filters narrow the result as documented', async () => {
    const uid = await user();
    const c = await search(uid, { cuisine: 'south indian', limit: 20 });
    expect(c.restaurants.length).toBeGreaterThan(0);
    expect(c.restaurants.every((x) => x.cuisines[0] === 'South Indian')).toBe(true);
    const r = await search(uid, { min_rating: 4.5, limit: 20 });
    expect(r.restaurants.every((x) => x.rating >= 4.5)).toBe(true);
    const dq = await search(uid, { dish_query: 'dosa', limit: 20 });
    expect(
      dq.restaurants.flatMap((x) => x.matching_dishes).every((d) => /dosa/i.test(d.name)),
    ).toBe(true);
    const v = await search(uid, { veg_only: true, limit: 20 });
    expect(v.restaurants.flatMap((x) => x.matching_dishes).every((d) => d.veg)).toBe(true);
    const p = await search(uid, { max_dish_price_inr: 120, limit: 20 });
    expect(p.restaurants.flatMap((x) => x.matching_dishes).every((d) => d.price_inr <= 120)).toBe(
      true,
    );
  });
  it('limit caps the page, total_matching_restaurants reports the rest, ordering is deterministic, dishes per restaurant are capped (A44)', async () => {
    const uid = await user();
    const a = await search(uid, { limit: 3 });
    expect(a.restaurants).toHaveLength(3);
    expect(a.total_matching_restaurants).toBe(111);
    expect(await search(uid, { limit: 3 })).toEqual(a);
    const ratings = (await search(uid, { limit: 20 })).restaurants.map((x) => x.rating);
    expect(ratings).toEqual([...ratings].sort((x, y) => y - x));
    expect(a.restaurants.every((x) => x.matching_dishes.length <= 5)).toBe(true);
  });
  it('default results hide ineligible dishes and say how many; include_ineligible shows them marked', async () => {
    const uid = await user({ diet: 'veg', allergens: ['peanut'] });
    const hid = await search(uid, { query: 'Dosa Junction 7' });
    expect(hid.hidden_ineligible_count).toBeGreaterThan(0);
    expect(hid.hidden_summary).toMatch(/hidden/);
    expect(hid.restaurants.flatMap((x) => x.matching_dishes).every((d) => d.eligible)).toBe(true);
    const all = await search(uid, { query: 'Dosa Junction 7', include_ineligible: true });
    expect(all.hidden_ineligible_count).toBe(0);
    expect(all.restaurants.flatMap((x) => x.matching_dishes).some((d) => !d.eligible)).toBe(true);
  });
});

describe('through /mcp with real SDK clients (both eras)', () => {
  it('search_restaurants and get_menu return schema-valid structured results; R999 is NOT_FOUND', async () => {
    const { Client, StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client');
    const { serve } = await import('@hono/node-server');
    const srv = await new Promise<ReturnType<typeof serve>>((resolve) => {
      const s = serve({ fetch: h.app.fetch, port: 0, hostname: '127.0.0.1' }, () => resolve(s));
    });
    const port = (srv.address() as { port: number }).port;
    try {
      const token = (
        await call(h, 'POST', '/api/eval/token', { body: { diet: 'veg', city: 'Bengaluru' } })
      ).json.token;
      for (const mode of ['legacy', 'auto'] as const) {
        const client = new Client({ name: 't08', version: '0' }, { versionNegotiation: { mode } });
        await client.connect(
          new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
            requestInit: { headers: { Authorization: `Bearer ${token}` } },
          }),
        );
        const s = await client.callTool({ name: 'search_restaurants', arguments: { limit: 2 } });
        expect(s.isError).toBeFalsy();
        expect((s.structuredContent as { restaurants: unknown[] }).restaurants).toHaveLength(2);
        const m = await client.callTool({ name: 'get_menu', arguments: { restaurant_id: 'R001' } });
        expect(m.isError).toBeFalsy();
        expect(
          (m.structuredContent as { restaurant: { restaurant_id: string } }).restaurant
            .restaurant_id,
        ).toBe('R001');
        const nf = await client.callTool({
          name: 'get_menu',
          arguments: { restaurant_id: 'R999' },
        });
        expect(nf.isError).toBe(true);
        expect(toolBody<{ error: { code: string } }>(nf).error.code).toBe('NOT_FOUND');
        // audited
        await client.close();
      }
      const audited = (
        await h.pool.query(
          `SELECT tool, outcome, error_code FROM tool_audit WHERE tool IN ('search_restaurants','get_menu') ORDER BY id`,
        )
      ).rows;
      expect(audited.filter((r) => r.error_code === 'NOT_FOUND')).toHaveLength(2);
    } finally {
      await h.app.close();
      await new Promise<void>((r) => {
        srv.close(() => r());
        (srv as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
      });
    }
  });
});
