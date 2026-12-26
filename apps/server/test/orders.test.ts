/** T10: the order protocol (preview_order, place_order). Real Postgres, the real seeded dataset, hostile cases first. */
import { withTx } from '@twiggy/db';
import { createHash } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { McpToolError } from '../src/mcp/errors.ts';
import { addToCartIn, cancelOrderIn, placeOrderIn, previewOrderIn } from '../src/mcp/schemas.ts';
import { addToCart, viewCart, setStatedLimit } from '../src/services/cart.ts';
import { cancelOrder } from '../src/services/lifecycle.ts';
import { placeOrder, previewOrder, type OrderDeps } from '../src/services/orders.ts';
import { call, harness, stopServer, toolBody, type Harness } from './helpers.ts';

const CLOSED = ['R013', 'R026', 'R039', 'R052', 'R065', 'R078', 'R091', 'R104', 'R117'];
let h: Harness;
let deps: OrderDeps;
beforeAll(async () => {
  h = await harness();
  deps = {
    pool: h.pool,
    eta: h.config.eta,
    highValueThresholdInr: h.config.highValueThresholdInr,
    previewTtlSeconds: h.config.previewTtlSeconds,
    simSpeedup: h.config.simSpeedup,
  };
}, 180_000);
afterAll(async () => {
  await h?.stop();
  await stopServer();
});
/** Tests tweak prices and open flags; put the dataset back after every test. */
const priced = new Map<string, number>();
afterEach(async () => {
  for (const [id, p] of priced)
    await h.pool.query('UPDATE dishes SET price_inr = $2 WHERE id = $1', [id, p]);
  priced.clear();
  await h.pool.query('UPDATE restaurants SET is_open = NOT (id = ANY($1))', [CLOSED]);
});
async function setPrice(id: string, price: number) {
  if (!priced.has(id))
    priced.set(
      id,
      (await h.pool.query('SELECT price_inr FROM dishes WHERE id = $1', [id])).rows[0].price_inr,
    );
  await h.pool.query('UPDATE dishes SET price_inr = $2 WHERE id = $1', [id, price]);
}

interface U {
  id: string;
  token: string;
}
async function user(
  p: {
    diet?: string;
    allergens?: string[];
    city?: string | null;
    budget?: number;
    address?: string;
    lat?: number;
    lng?: number;
  } = {},
): Promise<U> {
  const r = await call(h, 'POST', '/api/eval/token', {
    body: {
      diet: p.diet ?? 'nonveg',
      allergens: p.allergens ?? [],
      ...(p.city === null ? {} : { city: p.city ?? 'Bengaluru' }),
      ...(p.budget ? { budget: p.budget } : {}),
    },
  });
  expect(r.status).toBe(200);
  const id = (
    await h.pool.query(`SELECT user_id FROM api_tokens WHERE token_hash = sha256($1::bytea)`, [
      Buffer.from(r.json.token),
    ])
  ).rows[0].user_id as string;
  if (p.address)
    await h.pool.query('UPDATE users SET delivery_address = $2 WHERE id = $1', [id, p.address]);
  if (p.lat !== undefined)
    await h.pool.query('UPDATE users SET home_lat = $2, home_lng = $3 WHERE id = $1', [
      id,
      p.lat,
      p.lng,
    ]);
  return { id, token: r.json.token as string };
}
async function dish(where: string, nth = 0): Promise<string> {
  const r = await h.pool.query(
    `SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE ${where} ORDER BY d.id LIMIT 1 OFFSET ${nth}`,
  );
  if (!r.rows[0]) throw new Error(`no dish for ${where}`);
  return r.rows[0].id as string;
}
const OPEN = `r.is_open AND r.city = 'Bengaluru'`; // the default test user's city
const fryOpen = () => dish(`d.name LIKE 'Fish Fry%' AND r.is_open AND r.city = 'Delhi'`); // Bengaluru has no open one;
const add = (u: U, dish_id: string, extra: Record<string, unknown> = {}) =>
  addToCart(h.pool, u.id, addToCartIn.parse({ dish_id, ...extra }));
const pv = (u: U, args: Record<string, unknown> = {}) =>
  previewOrder(deps, u.id, previewOrderIn.parse(args));
const pl = (u: U, confirmation_id: string, flags: Record<string, unknown> = {}) =>
  placeOrder(deps, u.id, placeOrderIn.parse({ confirmation_id, ...flags }));
async function fail(p: Promise<unknown>) {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(McpToolError);
    return (e as McpToolError).body;
  }
  throw new Error('expected a failure');
}
const count = async (sql: string, args: unknown[] = []) =>
  (await h.pool.query(sql, args)).rows[0].n as number;
const nOrders = (u: U) => count('SELECT count(*)::int AS n FROM orders WHERE user_id = $1', [u.id]);
const nPreviews = (u: U) =>
  count('SELECT count(*)::int AS n FROM order_previews WHERE user_id = $1', [u.id]);
const statusOf = async (token: string) =>
  (
    await h.pool.query(`SELECT status FROM order_previews WHERE token_hash = sha256($1::bytea)`, [
      Buffer.from(token),
    ])
  ).rows[0]?.status as string | undefined;
const audit = async (u: U, kind: string) =>
  (
    await h.pool.query(
      'SELECT detail FROM audit_log WHERE user_id = $1 AND kind = $2 ORDER BY id',
      [u.id, kind],
    )
  ).rows.map((r) => r.detail);
/** A user with one dish in the cart at a chosen price, ready to preview. */
async function ready(price: number, p: Parameters<typeof user>[0] = {}, qty = 1) {
  const u = await user(p);
  const d = await dish(OPEN);
  await setPrice(d, price);
  await add(u, d, { quantity: qty });
  return { u, d };
}

describe('preview_order', () => {
  it('an empty or absent cart is VALIDATION with a next step, and no preview exists', async () => {
    const u = await user();
    const e = await fail(pv(u));
    expect(e.code).toBe('VALIDATION');
    expect(e.suggestion).toMatch(/add_to_cart/);
    const d = await dish(OPEN);
    await add(u, d);
    await add(u, d, { mode: 'remove' });
    expect((await fail(pv(u))).code).toBe('VALIDATION');
    expect(await nPreviews(u)).toBe(0);
  });

  it('returns a random single-use id, stores only its hash, expires on the DB clock, and carries what the user must see', async () => {
    const { u } = await ready(250, { address: '12 MG Road, Indiranagar' }, 2);
    const p = await pv(u);
    expect(p.confirmation_id).toMatch(/^tgc_[A-Za-z0-9_-]{43}$/);
    expect(p).toMatchObject({
      total_inr: 500,
      delivery_address: '12 MG Road, Indiranagar',
      requires_over_budget_confirmation: false,
      over_budget_by_inr: null,
      requires_high_value_confirmation: false,
      cap_change: null,
      untrusted: true,
    });
    expect(p.eta_basis).toMatchObject({
      formula: expect.any(String),
      delivery_point: { source: 'city_centroid' },
    });
    expect(p.next_step).toMatch(/place_order/);
    expect(p.next_step).toMatch(/explicit yes/);
    const row = (await h.pool.query('SELECT * FROM order_previews WHERE user_id = $1', [u.id]))
      .rows[0];
    expect(row.token_hash.equals(createHash('sha256').update(p.confirmation_id).digest())).toBe(
      true,
    );
    expect(JSON.stringify(row)).not.toContain(p.confirmation_id);
    expect(
      (
        await h.pool.query(
          'SELECT extract(epoch from expires_at - created_at)::int AS s FROM order_previews WHERE user_id = $1',
          [u.id],
        )
      ).rows[0].s,
    ).toBe(300);
    expect(row.snapshot).toMatchObject({
      delivery_address: '12 MG Road, Indiranagar',
      total_inr: 500,
    });
    expect(row.snapshot.eta_basis).toEqual(JSON.parse(JSON.stringify(p.eta_basis)));
    expect((await pv(u)).confirmation_id).not.toBe(p.confirmation_id); // random every time
  });

  it('a new preview supersedes the old one: the old id is PREVIEW_SUPERSEDED, the new one places', async () => {
    const { u } = await ready(200);
    const a = await pv(u);
    const b = await pv(u);
    expect(await statusOf(a.confirmation_id)).toBe('SUPERSEDED');
    expect(await statusOf(b.confirmation_id)).toBe('ACTIVE');
    expect((await fail(pl(u, a.confirmation_id))).code).toBe('PREVIEW_SUPERSEDED');
    expect(await nOrders(u)).toBe(0);
    expect((await pl(u, b.confirmation_id)).idempotent_replay).toBe(false);
    expect(
      await count(
        `SELECT count(*)::int AS n FROM order_previews WHERE user_id = $1 AND status = 'ACTIVE'`,
        [u.id],
      ),
    ).toBe(0);
  });

  it('10 parallel previews: exactly one stays ACTIVE, none fails, no deadlock', async () => {
    const { u } = await ready(200);
    const rs = await Promise.all(Array.from({ length: 10 }, () => pv(u)));
    expect(new Set(rs.map((r) => r.confirmation_id)).size).toBe(10);
    expect(
      await count(
        `SELECT count(*)::int AS n FROM order_previews WHERE user_id = $1 AND status = 'ACTIVE'`,
        [u.id],
      ),
    ).toBe(1);
  });
});

describe('delivery point and ETA (decision 2)', () => {
  const cities = async () =>
    (await h.pool.query('SELECT DISTINCT city FROM restaurants ORDER BY city')).rows.map(
      (r) => r.city as string,
    );
  const hav = (a: [number, number], b: [number, number]) => {
    const R = 6371;
    const rad = (x: number) => (x * Math.PI) / 180;
    const x =
      Math.sin(rad(b[0] - a[0]) / 2) ** 2 +
      Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(rad(b[1] - a[1]) / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(x));
  };
  it('every supported dataset city falls back to its centroid; an independent oracle matches the ETA', async () => {
    const list = await cities();
    expect(list.length).toBeGreaterThanOrEqual(1);
    const open = async (city: string) => dish(`r.is_open AND lower(r.city) = lower('${city}')`); // a local dish: the city rule refuses the others
    const row = async (d: string) =>
      (
        await h.pool.query(
          'SELECT d.prep_minutes, r.lat, r.lng FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE d.id = $1',
          [d],
        )
      ).rows[0];
    for (const city of [...list, list[0]!.toUpperCase()]) {
      const u = await user({ city });
      const d = await open(city);
      await add(u, d);
      const r = await row(d);
      const p = await pv(u);
      const pts = (
        await h.pool.query('SELECT lat, lng FROM restaurants WHERE lower(city) = lower($1)', [city])
      ).rows;
      const c: [number, number] = [
        pts.reduce((s, x) => s + Number(x.lat), 0) / pts.length,
        pts.reduce((s, x) => s + Number(x.lng), 0) / pts.length,
      ];
      const e = h.config.eta;
      const want = Math.ceil(
        r.prep_minutes +
          ((hav([Number(r.lat), Number(r.lng)], c) * e.road_factor) / e.speed_kmh) * 60 +
          e.buffer_min,
      );
      expect(p.eta_minutes, city).toBe(want);
      expect(p.eta_basis, city).toMatchObject({ delivery_point: { source: 'city_centroid' } });
    }
  });
  it('a saved location wins over the city centroid', async () => {
    const u = await user({ lat: 12.9716, lng: 77.5946 });
    await add(u, await dish(OPEN));
    expect((await pv(u)).eta_basis).toMatchObject({
      delivery_point: { lat: 12.9716, lng: 77.5946, source: 'profile' },
    });
  });
  it('no city and no saved location: the add works, the preview is VALIDATION (never an invented location); nothing is written', async () => {
    const u = await user({ city: null });
    await add(u, await dish(OPEN));
    const e = await fail(pv(u));
    expect(e.code).toBe('VALIDATION');
    expect(e.message).toMatch(/delivery time cannot be computed/);
    expect(await nPreviews(u)).toBe(0);
    expect((await viewCart(h.pool, u.id)).cart.items).toHaveLength(1);
    // with a saved location and no city, ordering works as before
    const saved = await user({ city: null, lat: 12.9, lng: 77.6 });
    await add(saved, await dish(OPEN));
    expect((await pv(saved)).eta_basis).toMatchObject({ delivery_point: { source: 'profile' } });
  });
  it('an eval user with a NULL delivery_address previews and places; the order snapshot keeps the NULL', async () => {
    const { u } = await ready(300);
    expect(
      (await h.pool.query('SELECT delivery_address FROM users WHERE id = $1', [u.id])).rows[0]
        .delivery_address,
    ).toBeNull();
    const p = await pv(u);
    expect(p.delivery_address).toBeNull();
    const o = await pl(u, p.confirmation_id);
    expect(o.delivery_address).toBeNull();
    expect(
      (await h.pool.query('SELECT delivery_address FROM orders WHERE id = $1', [o.order_id]))
        .rows[0].delivery_address,
    ).toBeNull();
  });
});

describe('revalidation at preview (P0-17)', () => {
  it('profile allergens changed after the add: blocked at preview with the allergen code, no preview', async () => {
    const u = await user({ city: 'Delhi' });
    await add(u, await fryOpen());
    await h.pool.query(`UPDATE users SET allergens = '{fish}' WHERE id = $1`, [u.id]);
    const e = await fail(pv(u));
    expect(e.code).toBe('ALLERGEN_BLOCKED');
    expect(e.details).toMatchObject({ dishes: [{ reasons: ['ALLERGEN_BLOCKED'] }] });
    expect(e.suggestion).toMatch(/remove/i);
    expect(await nPreviews(u)).toBe(0);
  });
  it('an unverifiable allergen, a diet change and a closed restaurant each block the whole cart', async () => {
    for (const [sql, code] of [
      [`UPDATE users SET allergens = '{sesame}' WHERE id = $1`, 'ALLERGEN_UNVERIFIABLE'],
      [`UPDATE users SET diet = 'veg' WHERE id = $1`, 'DIET_CONFLICT'],
    ] as const) {
      const u = await user();
      await add(u, await dish(`${OPEN} AND d.veg_type = 'nonveg'`));
      await h.pool.query(sql, [u.id]);
      expect((await fail(pv(u))).code).toBe(code);
      expect(await nPreviews(u)).toBe(0);
    }
    const { u, d } = await ready(200);
    await h.pool.query(
      'UPDATE restaurants SET is_open = false WHERE id = (SELECT restaurant_id FROM dishes WHERE id = $1)',
      [d],
    );
    expect((await fail(pv(u))).code).toBe('RESTAURANT_CLOSED');
  });
});

describe('a limit stated in chat (A73): setStatedLimit', () => {
  const open = (u: U) =>
    h.pool.query(
      `SELECT id, version, order_cap_inr FROM carts WHERE user_id = $1 AND status = 'OPEN'`,
      [u.id],
    );
  it('creates the cart if there is none, retires the active preview, and does nothing when unchanged', async () => {
    const fresh = await user();
    await setStatedLimit(h.pool, fresh.id, 300);
    expect((await open(fresh)).rows).toMatchObject([{ order_cap_inr: 300 }]);
    const { u } = await ready(200);
    const p = await pv(u);
    const v = (await open(u)).rows[0].version;
    await setStatedLimit(h.pool, u.id, 150);
    expect((await open(u)).rows[0].version).toBeGreaterThan(v);
    expect(await statusOf(p.confirmation_id)).toBe('SUPERSEDED');
    expect((await audit(u, 'preview_superseded')).some((x) => x.reason === 'limit_changed')).toBe(
      true,
    );
    expect((await fail(pl(u, p.confirmation_id))).code).toBe('PREVIEW_SUPERSEDED');
    expect((await fail(pv(u))).code).toBe('BLOCKED_BY_CAP');
    await setStatedLimit(h.pool, u.id, 250);
    const again = await pv(u);
    await setStatedLimit(h.pool, u.id, 250);
    expect((await pl(u, again.confirmation_id)).idempotent_replay).toBe(false);
  });
  it('races with place_order: either the order came first, or it was refused; never an order above a limit set before it', async () => {
    let placed = 0;
    for (let i = 0; i < 25; i++) {
      const { u } = await ready(200);
      const p = await pv(u);
      const [o] = await Promise.all([
        pl(u, p.confirmation_id).then(
          () => 'placed',
          (e: { body?: { code: string } }) => e.body?.code,
        ),
        setStatedLimit(h.pool, u.id, 150),
      ]);
      const n = await nOrders(u);
      expect(['placed', 'PREVIEW_SUPERSEDED', 'CART_STALE']).toContain(o);
      expect(n).toBe(o === 'placed' ? 1 : 0);
      placed += n;
      // whichever won, the limit now stands on the open cart
      expect((await open(u)).rows).toMatchObject([{ order_cap_inr: 150 }]);
    }
    expect(placed).toBeLessThanOrEqual(25);
  });
});

describe('city policy (A18): add, view, preview and place all use the one rule', () => {
  const far = () => dish(`r.is_open AND r.city = 'Mumbai'`);
  const move = (u: U, city: string | null) =>
    h.pool.query('UPDATE users SET city = $2 WHERE id = $1', [u.id, city]);

  it('a dish of another city is refused at the add, says why and how to change it, and leaves no line', async () => {
    const u = await user();
    const e = await fail(add(u, await far()));
    expect(e.code).toBe('CITY_UNSUPPORTED');
    expect(e.suggestion).toMatch(/profile/i);
    expect(e.details).toMatchObject({ reasons: ['CITY_UNSUPPORTED'] });
    expect((await viewCart(h.pool, u.id)).cart.items).toEqual([]);
    const unknown = await user({ city: 'Atlantis', lat: 12.9, lng: 77.6 }); // a saved location does not lift the rule
    expect((await fail(add(unknown, await dish(OPEN)))).code).toBe('CITY_UNSUPPORTED');
    const lower = await user();
    await move(lower, 'bengaluru');
    await add(lower, await dish(OPEN));
    expect((await pv(lower)).total_inr).toBeGreaterThan(0);
  });
  it('allergen, diet and closed reasons come first', async () => {
    const u = await user({ diet: 'veg' });
    expect(
      (await fail(add(u, await dish(`r.is_open AND r.city = 'Mumbai' AND d.veg_type = 'nonveg'`))))
        .code,
    ).toBe('DIET_CONFLICT');
    expect((await fail(add(u, await dish(`NOT r.is_open AND r.city <> 'Bengaluru'`)))).code).toBe(
      'RESTAURANT_CLOSED',
    );
  });
  it('the city changed after the add: the cart line is shown ineligible and the preview is refused', async () => {
    const { u } = await ready(200);
    await move(u, 'Mumbai');
    expect((await viewCart(h.pool, u.id)).cart.items[0]).toMatchObject({
      eligible: false,
      blocked_reasons: ['CITY_UNSUPPORTED'],
    });
    expect((await fail(pv(u))).code).toBe('CITY_UNSUPPORTED');
    expect(await nPreviews(u)).toBe(0);
  });
  it('the city changed after the preview: CART_STALE and the preview is gone, even when a saved location keeps the ETA the same', async () => {
    for (const to of ['Mumbai', 'Atlantis', null]) {
      const { u } = await ready(200, { lat: 12.9, lng: 77.6 });
      const p = await pv(u);
      await move(u, to);
      expect((await fail(pl(u, p.confirmation_id))).code, String(to)).toBe('CART_STALE');
      expect(await statusOf(p.confirmation_id)).toBe('SUPERSEDED');
      expect(await nOrders(u)).toBe(0);
      await move(u, 'Bengaluru'); // moving back does not revive it
      expect((await fail(pl(u, p.confirmation_id))).code).toBe('PREVIEW_SUPERSEDED');
    }
  });
});

describe('budget caps (P0-19, P0-20, P0-22, P0-23, P0-24)', () => {
  it('P0-19: cap 300 via order_cap_inr, cart 320: BLOCKED_BY_CAP and no preview row', async () => {
    const { u, d } = await ready(320);
    await add(u, d, { mode: 'set', quantity: 1, order_cap_inr: 300 });
    const e = await fail(pv(u));
    expect(e).toMatchObject({
      code: 'BLOCKED_BY_CAP',
      details: { total_inr: 320, effective_cap_inr: 300, cap_source: 'ORDER_CAP', over_by_inr: 20 },
    });
    expect(await nPreviews(u)).toBe(0);
  });
  it('P0-20: the same through preview_order max_total_inr is the identical result, and the requested cap persists', async () => {
    const a = await ready(320);
    await add(a.u, a.d, { mode: 'set', quantity: 1, order_cap_inr: 300 });
    const viaAdd = await fail(pv(a.u));
    const b = await ready(320);
    const viaPreview = await fail(pv(b.u, { max_total_inr: 300 }));
    expect(viaPreview).toEqual(viaAdd);
    expect(await nPreviews(b.u)).toBe(0);
    expect((await viewCart(h.pool, b.u.id)).cart.order_cap_inr).toBe(300);
  });
  it('a blocked preview still persists the audited raise that was asked for (decision 4)', async () => {
    const { u, d } = await ready(320);
    await add(u, d, { mode: 'set', quantity: 1, order_cap_inr: 200 });
    expect((await fail(pv(u, { max_total_inr: 300 }))).code).toBe('BLOCKED_BY_CAP');
    expect(await audit(u, 'cap_raised')).toMatchObject([
      { from_inr: 200, to_inr: 300, source: 'preview_order' },
    ]);
    expect((await viewCart(h.pool, u.id)).cart.order_cap_inr).toBe(300);
    expect(await nPreviews(u)).toBe(0);
  });
  it('the profile budget is a cap too, and nothing lifts it', async () => {
    const { u } = await ready(600, { budget: 500 });
    const e = await fail(pv(u));
    expect(e).toMatchObject({
      code: 'BLOCKED_BY_CAP',
      details: { cap_source: 'PROFILE_BUDGET', effective_cap_inr: 500 },
    });
    expect(e.suggestion).toMatch(/No confirmation flag/);
  });
  it('P0-24: order cap 800 above profile budget 500: a 700 cart needs confirm_over_budget; 900 is still BLOCKED_BY_CAP', async () => {
    const { u } = await ready(700, { budget: 500 });
    await add(u, await dish(OPEN), { mode: 'set', quantity: 1, order_cap_inr: 800 });
    const p = await pv(u);
    expect(p).toMatchObject({
      total_inr: 700,
      requires_over_budget_confirmation: true,
      over_budget_by_inr: 200,
      requires_high_value_confirmation: false,
      effective_cap_inr: 800,
    });
    expect(p.next_step).toMatch(/₹200 above/);
    expect(p.next_step).toMatch(/confirm_over_budget=true/);
    const e = await fail(pl(u, p.confirmation_id));
    expect(e.code).toBe('OVER_BUDGET_CONFIRMATION_REQUIRED');
    expect(e.message).toMatch(/confirm_over_budget=true/);
    expect(await statusOf(p.confirmation_id)).toBe('ACTIVE'); // still retryable
    expect(await nOrders(u)).toBe(0);
    const o = await pl(u, p.confirmation_id, { confirm_over_budget: true });
    expect(o.total_inr).toBe(700);
    expect(
      (
        await h.pool.query('SELECT over_budget_ok, high_value_ok FROM orders WHERE id = $1', [
          o.order_id,
        ])
      ).rows[0],
    ).toEqual({ over_budget_ok: true, high_value_ok: false });
    expect(await audit(u, 'over_budget_ok')).toHaveLength(1);
    const big = await ready(900, { budget: 500 });
    await add(big.u, big.d, { mode: 'set', quantity: 1, order_cap_inr: 800 });
    expect((await fail(pv(big.u))).code).toBe('BLOCKED_BY_CAP');
  });
  it('P0-22: exactly 2,000 needs no flag (and a flag is rejected); 2,001 needs confirm_high_value', async () => {
    const at = await ready(2000);
    const p = await pv(at.u);
    expect(p.requires_high_value_confirmation).toBe(false);
    const extra = await fail(pl(at.u, p.confirmation_id, { confirm_high_value: true }));
    expect(extra.code).toBe('VALIDATION');
    expect(await statusOf(p.confirmation_id)).toBe('ACTIVE');
    expect(await nOrders(at.u)).toBe(0);
    expect((await pl(at.u, p.confirmation_id)).total_inr).toBe(2000);

    const over = await ready(2001);
    const q = await pv(over.u);
    expect(q.requires_high_value_confirmation).toBe(true);
    const e = await fail(pl(over.u, q.confirmation_id));
    expect(e.code).toBe('HIGH_VALUE_CONFIRMATION_REQUIRED');
    expect(e.message).toMatch(/2,001/);
    expect(e.message).toMatch(/confirm_high_value=true/);
    expect(await statusOf(q.confirmation_id)).toBe('ACTIVE');
    expect(await nOrders(over.u)).toBe(0);
    const o = await pl(over.u, q.confirmation_id, { confirm_high_value: true });
    expect(o.total_inr).toBe(2001);
    expect(await audit(over.u, 'high_value_ok')).toHaveLength(1);
    expect(
      (await h.pool.query('SELECT high_value_ok FROM orders WHERE id = $1', [o.order_id])).rows[0]
        .high_value_ok,
    ).toBe(true);
  });
  it.each([500, 700])(
    'a limit above the budget and a total of 500 within budget %i: a confirmation, no amount',
    async (budget) => {
      const { u, d } = await ready(500, { budget });
      await add(u, d, { mode: 'set', quantity: 1, order_cap_inr: 2000 });
      const p = await pv(u);
      expect(p).toMatchObject({
        requires_over_budget_confirmation: true,
        over_budget_by_inr: null,
      });
      expect(p.next_step).toMatch(/confirm_over_budget=true \(this order's cap/);
    },
  );
  it('when both confirmations are needed, each one alone is refused and both together place it', async () => {
    const { u, d } = await ready(2500, { budget: 500 });
    await add(u, d, { mode: 'set', quantity: 1, order_cap_inr: 3000 });
    const p = await pv(u);
    expect(p).toMatchObject({
      requires_over_budget_confirmation: true,
      requires_high_value_confirmation: true,
    });
    expect((await fail(pl(u, p.confirmation_id, { confirm_high_value: true }))).code).toBe(
      'OVER_BUDGET_CONFIRMATION_REQUIRED',
    );
    expect((await fail(pl(u, p.confirmation_id, { confirm_over_budget: true }))).code).toBe(
      'HIGH_VALUE_CONFIRMATION_REQUIRED',
    );
    expect(
      (
        await fail(
          pl(u, p.confirmation_id, { confirm_over_budget: false, confirm_high_value: false }),
        )
      ).code,
    ).toBe('OVER_BUDGET_CONFIRMATION_REQUIRED');
    expect(await nOrders(u)).toBe(0);
    expect(await statusOf(p.confirmation_id)).toBe('ACTIVE');
    await pl(u, p.confirmation_id, { confirm_over_budget: true, confirm_high_value: true });
    expect(await nOrders(u)).toBe(1);
  });
  it('P0-23: lowering is silent, raising is audited and shown in the preview, and either kills the older preview', async () => {
    const { u, d } = await ready(200);
    await add(u, d, { mode: 'set', quantity: 1, order_cap_inr: 500 });
    const old = await pv(u);
    expect(old.cap_change).toBeNull();
    await add(u, d, { mode: 'set', quantity: 1, order_cap_inr: 900 }); // raise
    expect(await audit(u, 'cap_raised')).toHaveLength(1);
    expect((await fail(pl(u, old.confirmation_id))).code).toBe('CART_STALE');
    expect(await statusOf(old.confirmation_id)).toBe('SUPERSEDED');
    const raised = await pv(u, { max_total_inr: 1200 });
    expect(raised).toMatchObject({ cap_change: 'RAISED', effective_cap_inr: 1200 });
    expect(await audit(u, 'cap_raised')).toHaveLength(2);
    const lowered = await pv(u, { max_total_inr: 300 });
    expect(lowered).toMatchObject({ cap_change: 'LOWERED', effective_cap_inr: 300 });
    expect(await audit(u, 'cap_raised')).toHaveLength(2); // silent
    expect(await statusOf(raised.confirmation_id)).toBe('SUPERSEDED');
  });
});

describe('place_order basics', () => {
  it('writes the order, its items, the PLACED event; consumes the preview; closes the cart; the next add starts a fresh cart', async () => {
    const u = await user();
    const d = await dish(OPEN);
    await add(u, d, { quantity: 2 });
    await add(u, d, { quantity: 1, beneficiary: 'Mum' });
    const p = await pv(u);
    const o = await pl(u, p.confirmation_id);
    expect(o).toMatchObject({
      status: 'PLACED',
      idempotent_replay: false,
      total_inr: p.total_inr,
      eta_minutes: p.eta_minutes,
    });
    const items = (
      await h.pool.query(
        'SELECT beneficiary_key, qty FROM order_items WHERE order_id = $1 ORDER BY beneficiary_key',
        [o.order_id],
      )
    ).rows;
    expect(items).toEqual([
      { beneficiary_key: 'Mum', qty: 1 },
      { beneficiary_key: 'self', qty: 2 },
    ]);
    expect(
      (await h.pool.query('SELECT status FROM order_events WHERE order_id = $1', [o.order_id]))
        .rows,
    ).toEqual([{ status: 'PLACED' }]);
    expect(await statusOf(p.confirmation_id)).toBe('CONSUMED');
    expect(
      (await h.pool.query(`SELECT status FROM carts WHERE user_id = $1`, [u.id])).rows,
    ).toEqual([{ status: 'ORDERED' }]);
    expect((await viewCart(h.pool, u.id)).cart.items).toEqual([]);
    const fresh = await add(u, d);
    expect(fresh.cart.items).toHaveLength(1);
    expect(
      await count(`SELECT count(*)::int AS n FROM carts WHERE user_id = $1 AND status = 'OPEN'`, [
        u.id,
      ]),
    ).toBe(1);
  });
  it("P0-25 / P0-30: a never-issued id, garbage, and ANOTHER user's id are one byte-identical NOT_FOUND; the owner is unaffected", async () => {
    const a = await ready(200);
    const b = await ready(200);
    const pa = await pv(a.u);
    const never = await fail(pl(b.u, 'tgc_' + 'A'.repeat(43)));
    const garbage = await fail(pl(b.u, '"; DROP TABLE orders; --'));
    const foreign = await fail(pl(b.u, pa.confirmation_id));
    expect(never.code).toBe('NOT_FOUND');
    expect(JSON.stringify(foreign)).toBe(JSON.stringify(never));
    expect(JSON.stringify(garbage)).toBe(JSON.stringify(never));
    expect(JSON.stringify(foreign)).not.toContain(pa.confirmation_id);
    expect(await nOrders(b.u)).toBe(0);
    expect(await statusOf(pa.confirmation_id)).toBe('ACTIVE'); // the owner's preview was not touched
    expect(await nOrders(a.u)).toBe(0);
    const o = await pl(a.u, pa.confirmation_id);
    expect((await fail(pl(b.u, pa.confirmation_id))).code).toBe('NOT_FOUND'); // consumed ids are not replayable by others
    expect(o.idempotent_replay).toBe(false);
  });
  it('P0-28: placing twice returns the same order, once; the replay reports the truthful current status', async () => {
    const { u } = await ready(200);
    const p = await pv(u);
    const first = await pl(u, p.confirmation_id);
    const second = await pl(u, p.confirmation_id, { confirm_high_value: false });
    expect(second).toMatchObject({ order_id: first.order_id, idempotent_replay: true });
    expect(await nOrders(u)).toBe(1);
    await h.pool.query(`UPDATE orders SET placed_at = now() - interval '3 hours' WHERE id = $1`, [
      first.order_id,
    ]);
    expect((await pl(u, p.confirmation_id)).status).toBe('DELIVERED');
  });
  it('P0-29: 20 parallel place_order calls on one id create exactly one order; every response is that order', async () => {
    const { u } = await ready(200);
    const p = await pv(u);
    const rs = await Promise.all(Array.from({ length: 20 }, () => pl(u, p.confirmation_id)));
    expect(new Set(rs.map((r) => r.order_id)).size).toBe(1);
    expect(rs.filter((r) => !r.idempotent_replay)).toHaveLength(1);
    expect(await nOrders(u)).toBe(1);
    expect(
      await count('SELECT count(*)::int AS n FROM order_events WHERE order_id = $1', [
        rs[0]!.order_id,
      ]),
    ).toBe(1);
  });
  it('one preview can never have two orders: the database refuses a second order row', async () => {
    const { u } = await ready(200);
    const p = await pv(u);
    const o = await pl(u, p.confirmation_id);
    await expect(
      h.pool.query(
        `INSERT INTO orders (user_id, restaurant_id, preview_id, total_inr, eta_minutes, eta_basis)
         SELECT user_id, restaurant_id, preview_id, total_inr, eta_minutes, eta_basis FROM orders WHERE id = $1`,
        [o.order_id],
      ),
    ).rejects.toMatchObject({ code: '23505' });
    expect(await nOrders(u)).toBe(1);
  });
});

describe('a preview that no longer matches reality is CART_STALE and retired (P0-26, P0-31)', () => {
  async function stale(label: string, mutate: (u: U, d: string) => Promise<void>) {
    const { u, d } = await ready(300, { budget: 5000, address: '1 Old Street' });
    const p = await pv(u);
    const v0 = (
      await h.pool.query(`SELECT version FROM carts WHERE user_id = $1 AND status = 'OPEN'`, [u.id])
    ).rows[0].version;
    await mutate(u, d);
    const e = await fail(pl(u, p.confirmation_id));
    expect(e.code, label).toBe('CART_STALE');
    expect(e.suggestion).toMatch(/preview_order/);
    expect(await statusOf(p.confirmation_id), label).toBe('SUPERSEDED');
    expect(await nOrders(u), label).toBe(0);
    expect(
      (await audit(u, 'preview_superseded')).some(
        (x) => x.preview_id !== undefined && x.reason !== 'new_preview',
      ),
      label,
    ).toBe(true);
    expect((await fail(pl(u, p.confirmation_id))).code, label).toBe('PREVIEW_SUPERSEDED'); // and it stays dead
    expect(
      (
        await h.pool.query(`SELECT status FROM carts WHERE user_id = $1 ORDER BY created_at DESC`, [
          u.id,
        ])
      ).rows[0].status,
    ).toBe('OPEN');
    expect(v0).toBeGreaterThan(0);
    // a fresh preview of the new reality works (a closed restaurant is reopened, a moved diner moves back: A18)
    await h.pool.query(`UPDATE users SET city = 'Bengaluru' WHERE id = $1`, [u.id]);
    await h.pool.query('UPDATE restaurants SET is_open = NOT (id = ANY($1))', [CLOSED]);
    expect((await pl(u, (await pv(u)).confirmation_id)).idempotent_replay, label).toBe(false);
  }
  it('P0-26: the cart changed (add_to_cart)', () =>
    stale('cart', async (u, d) => void (await add(u, d))));
  it('a price changed', () => stale('price', async (_u, d) => setPrice(d, 301)));
  it('the restaurant closed (open state)', () =>
    stale(
      'closed',
      async (_u, d) =>
        void (await h.pool.query(
          'UPDATE restaurants SET is_open = false WHERE id = (SELECT restaurant_id FROM dishes WHERE id = $1)',
          [d],
        )),
    ));
  it('the delivery address changed', () =>
    stale(
      'address',
      async (u) =>
        void (await h.pool.query(
          `UPDATE users SET delivery_address = '2 New Street' WHERE id = $1`,
          [u.id],
        )),
    ));
  it('the profile budget changed', () =>
    stale(
      'budget',
      async (u) =>
        void (await h.pool.query('UPDATE users SET budget_inr = 6000 WHERE id = $1', [u.id])),
    ));
  it('the saved location changed', () =>
    stale(
      'location',
      async (u) =>
        void (await h.pool.query(
          'UPDATE users SET home_lat = 12.9, home_lng = 77.6 WHERE id = $1',
          [u.id],
        )),
    ));
  it('the city (so the centroid) changed', () =>
    stale('city', async (u) => {
      const other =
        (
          await h.pool.query(
            `SELECT city FROM restaurants WHERE lower(city) <> 'bengaluru' LIMIT 1`,
          )
        ).rows[0]?.city ?? 'Atlantis';
      await h.pool.query('UPDATE users SET city = $2 WHERE id = $1', [u.id, other]);
    }));
  it('the order cap was raised after the preview', () =>
    stale(
      'cap',
      async (u, d) => void (await add(u, d, { mode: 'set', quantity: 1, order_cap_inr: 4000 })),
    ));
  it('the cart line was removed and re-added (version moved even though the lines look the same)', () =>
    stale('re-add', async (u, d) => {
      await add(u, d, { mode: 'remove' });
      await add(u, d);
    }));

  it('allergen, diet and diet-adjacent profile changes give the POLICY code; the preview stays ACTIVE and retryable once the profile is fixed', async () => {
    for (const [sql, back, code] of [
      [
        `UPDATE users SET allergens = '{fish}' WHERE id = $1`,
        `UPDATE users SET allergens = '{}' WHERE id = $1`,
        'ALLERGEN_BLOCKED',
      ],
      [
        `UPDATE users SET allergens = '{sesame}' WHERE id = $1`,
        `UPDATE users SET allergens = '{}' WHERE id = $1`,
        'ALLERGEN_UNVERIFIABLE',
      ],
      [
        `UPDATE users SET diet = 'veg' WHERE id = $1`,
        `UPDATE users SET diet = 'nonveg' WHERE id = $1`,
        'DIET_CONFLICT',
      ],
    ] as const) {
      const u = await user({ city: 'Delhi' });
      const f = await fryOpen();
      await add(u, f);
      const p = await pv(u);
      await h.pool.query(sql, [u.id]);
      const e = await fail(pl(u, p.confirmation_id));
      expect(e.code).toBe(code === 'DIET_CONFLICT' ? 'DIET_CONFLICT' : code);
      expect(await statusOf(p.confirmation_id)).toBe('ACTIVE');
      expect(await nOrders(u)).toBe(0);
      expect((await viewCart(h.pool, u.id)).cart.items).toHaveLength(1); // cart untouched
      await h.pool.query(back, [u.id]);
      expect((await pl(u, p.confirmation_id)).idempotent_replay).toBe(false);
    }
  });
});

describe('expiry (P0-27)', () => {
  it('an expired preview is PREVIEW_EXPIRED, places nothing, and is replaced by a new preview', async () => {
    const { u } = await ready(200);
    const p = await pv(u);
    await h.pool.query(
      `UPDATE order_previews SET created_at = now() - interval '2 minutes', expires_at = now() - interval '1 minute' WHERE user_id = $1`,
      [u.id],
    );
    const e = await fail(pl(u, p.confirmation_id));
    expect(e.code).toBe('PREVIEW_EXPIRED');
    expect(e.suggestion).toMatch(/preview_order/);
    expect(await nOrders(u)).toBe(0);
    expect((await fail(pl(u, p.confirmation_id))).code).toBe('PREVIEW_EXPIRED'); // stable
    const fresh = await pv(u);
    expect(await statusOf(p.confirmation_id)).toBe('SUPERSEDED');
    expect((await pl(u, fresh.confirmation_id)).idempotent_replay).toBe(false);
  });
  it('the expiry boundary is the database clock: a preview a second from expiry still places', async () => {
    const { u } = await ready(200);
    const p = await pv(u);
    await h.pool.query(
      `UPDATE order_previews SET expires_at = now() + interval '5 seconds' WHERE user_id = $1`,
      [u.id],
    );
    expect((await pl(u, p.confirmation_id)).idempotent_replay).toBe(false);
  });
});

describe('a used confirmation id: a replay until it expires, a refusal afterwards', () => {
  const expire = (u: U) =>
    h.pool.query(
      `UPDATE order_previews SET created_at = now() - interval '2 minutes', expires_at = now() - interval '1 second' WHERE user_id = $1`,
      [u.id],
    );
  async function placed() {
    const { u } = await ready(200);
    const { confirmation_id } = await pv(u);
    return { u, confirmation_id, order: await pl(u, confirmation_id) };
  }
  function expectUsedAndExpired(e: Awaited<ReturnType<typeof fail>>, orderId: string) {
    expect(e.code).toBe('PREVIEW_EXPIRED');
    expect(e.message).toMatch(/expired/);
    expect(e.message).toContain(orderId);
    expect(e.message).toMatch(/not placed again/);
    expect(e.suggestion).toMatch(/track_order/);
    expect(e.suggestion).not.toMatch(/preview_order/); // that advice would lead to a second order
    expect(e.details).toEqual({ order_id: orderId });
    expect(e.retryable).toBe(false);
  }

  it('before expiry the original order comes back; after it the id is refused and names that order', async () => {
    const { u, confirmation_id, order } = await placed();
    expect(await pl(u, confirmation_id)).toEqual({ ...order, idempotent_replay: true });
    await expire(u);
    for (let i = 0; i < 2; i++)
      expectUsedAndExpired(await fail(pl(u, confirmation_id)), order.order_id);
    expect(await nOrders(u)).toBe(1);
    expect(await statusOf(confirmation_id)).toBe('CONSUMED');
  });
  it('20 parallel calls after expiry are all refused with the same order; still one order', async () => {
    const { u, confirmation_id, order } = await placed();
    await expire(u);
    const es = await Promise.all(Array.from({ length: 20 }, () => fail(pl(u, confirmation_id))));
    for (const e of es) expectUsedAndExpired(e, order.order_id);
    expect(await nOrders(u)).toBe(1);
  });
  it('a call that starts before expiry but waits for the cart lock past it is refused', async () => {
    const { u, confirmation_id, order } = await placed();
    const blocker = await h.pool.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT 1 FROM carts WHERE user_id = $1 FOR UPDATE', [u.id]);
      await h.pool.query(
        `UPDATE order_previews SET expires_at = clock_timestamp() + interval '1 second' WHERE user_id = $1`,
        [u.id],
      );
      const waiting = fail(pl(u, confirmation_id));
      await blocker.query('SELECT pg_sleep(1.3)');
      await blocker.query('COMMIT');
      expectUsedAndExpired(await waiting, order.order_id);
    } finally {
      blocker.release();
    }
    expect(await nOrders(u)).toBe(1);
  });
  it('a cancelled order: a replay says CANCELLED before expiry, a refusal names it afterwards', async () => {
    const { u, confirmation_id, order } = await placed();
    await cancelOrder(deps, u.id, cancelOrderIn.parse({ order_id: order.order_id }));
    expect(await pl(u, confirmation_id)).toMatchObject({
      order_id: order.order_id,
      status: 'CANCELLED',
      idempotent_replay: true,
    });
    await expire(u);
    expectUsedAndExpired(await fail(pl(u, confirmation_id)), order.order_id);
    expect(await nOrders(u)).toBe(1);
  });
  it('another user gets the same NOT_FOUND as for an unknown id, before and after expiry', async () => {
    const { u, confirmation_id } = await placed();
    const other = await user();
    const unknown = await fail(pl(other, 'tgc_' + 'x'.repeat(43)));
    expect(unknown.code).toBe('NOT_FOUND');
    expect(await fail(pl(other, confirmation_id))).toEqual(unknown);
    await expire(u);
    expect(await fail(pl(other, confirmation_id))).toEqual(unknown);
    expect(await nOrders(other)).toBe(0);
    expect(await nOrders(u)).toBe(1);
  });
});

describe('a first placement still waiting for a lock when its confirmation id expires', () => {
  const written = async () =>
    (
      await h.pool.query(
        `SELECT (SELECT count(*) FROM orders) AS orders, (SELECT count(*) FROM order_items) AS items,
                (SELECT count(*) FROM order_events) AS events, (SELECT count(*) FROM audit_log) AS audits`,
      )
    ).rows[0];
  it.each([
    ['cart', (u: U) => [`SELECT 1 FROM carts WHERE user_id = $1 FOR UPDATE`, u.id]],
    ['user', (u: U) => [`SELECT 1 FROM users WHERE id = $1 FOR UPDATE`, u.id]],
    ['dish', (_u: U, d: string) => [`SELECT 1 FROM dishes WHERE id = $1 FOR UPDATE`, d]],
    [
      'restaurant',
      (_u: U, d: string) => [
        `SELECT 1 FROM restaurants WHERE id = (SELECT restaurant_id FROM dishes WHERE id = $1) FOR UPDATE`,
        d,
      ],
    ],
  ])('%s lock: PREVIEW_EXPIRED, nothing is written, a new preview places', async (_name, lock) => {
    const { u, d } = await ready(200);
    const { confirmation_id } = await pv(u);
    const cart = async () =>
      (
        await h.pool.query(
          'SELECT id, status, version, restaurant_id FROM carts WHERE user_id = $1',
          [u.id],
        )
      ).rows;
    const [cartBefore, writtenBefore] = [await cart(), await written()];
    const blocker = await h.pool.connect();
    try {
      const pid = (await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number;
      await blocker.query('BEGIN');
      const [sql, id] = lock(u, d);
      expect((await blocker.query(sql!, [id])).rowCount).toBe(1);
      await h.pool.query(
        `UPDATE order_previews SET expires_at = clock_timestamp() + interval '2 seconds' WHERE user_id = $1`,
        [u.id],
      );
      const outcome = pl(u, confirmation_id).then(
        (o) => ({ placed: o.order_id }),
        (e: unknown) => ({ code: (e as McpToolError).body?.code ?? String(e) }),
      );
      // the clock is read after the waiting backend was seen, so `early` proves that it waited before the expiry
      let seen: { early: boolean; left_ms: number } | undefined;
      while (!seen)
        seen = (
          await h.pool.query(
            `SELECT clock_timestamp() < p.expires_at AS early,
                    (extract(epoch FROM p.expires_at - clock_timestamp()) * 1000)::int AS left_ms
               FROM order_previews p, pg_stat_activity a
              WHERE p.user_id = $1 AND (a.pid <> pg_backend_pid() AND $2 = ANY(pg_blocking_pids(a.pid))
                    OR p.expires_at < clock_timestamp()) LIMIT 1`,
            [u.id, pid],
          )
        ).rows[0];
      expect(seen, 'waiting before the expiry').toMatchObject({ early: true });
      await blocker.query('SELECT pg_sleep($1)', [seen.left_ms / 1000 + 0.2]);
      await blocker.query('COMMIT');
      expect(await outcome).toEqual({ code: 'PREVIEW_EXPIRED' });
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
    }
    expect(await statusOf(confirmation_id)).toBe('ACTIVE');
    expect(await cart()).toEqual(cartBefore);
    expect(await written()).toEqual(writtenBefore);
    expect((await pl(u, (await pv(u)).confirmation_id)).idempotent_replay).toBe(false);
    expect(await nOrders(u)).toBe(1);
  });
});

describe('atomicity (P0-32)', () => {
  async function withFault<T>(table: string, fn: () => Promise<T>): Promise<T> {
    await h.pool.query(
      `CREATE OR REPLACE FUNCTION tg_test_fault() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected fault'; END $$`,
    );
    await h.pool.query(
      `CREATE TRIGGER tg_test_fault_t BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION tg_test_fault()`,
    );
    try {
      return await fn();
    } finally {
      await h.pool.query(`DROP TRIGGER IF EXISTS tg_test_fault_t ON ${table}`);
    }
  }
  for (const table of ['order_items', 'order_events']) {
    it(`a fault after the CAS (inserting into ${table}) rolls back everything; the preview stays ACTIVE; the retry succeeds once`, async () => {
      const { u } = await ready(200);
      const p = await pv(u);
      const v0 = (
        await h.pool.query(`SELECT version FROM carts WHERE user_id = $1 AND status = 'OPEN'`, [
          u.id,
        ])
      ).rows[0].version;
      await withFault(table, async () => {
        await expect(pl(u, p.confirmation_id)).rejects.toThrow(/injected fault/);
      });
      expect(await nOrders(u)).toBe(0);
      expect(
        await count(
          'SELECT count(*)::int AS n FROM order_items i JOIN orders o ON o.id = i.order_id WHERE o.user_id = $1',
          [u.id],
        ),
      ).toBe(0);
      expect(await statusOf(p.confirmation_id)).toBe('ACTIVE');
      expect(
        (await h.pool.query(`SELECT status, version FROM carts WHERE user_id = $1`, [u.id])).rows,
      ).toEqual([{ status: 'OPEN', version: v0 }]);
      const ok = await pl(u, p.confirmation_id);
      expect(ok.idempotent_replay).toBe(false);
      expect(await nOrders(u)).toBe(1);
    });
  }
  it('through /mcp the fault is a generic INTERNAL: nothing from the database leaks', async () => {
    const { u } = await ready(200);
    const p = await pv(u);
    const { run } = await import('../src/mcp/registry.ts');
    const { placeOrderTool } = await import('../src/mcp/tools/placeOrder.ts');
    const r = await withFault('order_items', () =>
      run(
        'place_order',
        { confirmation_id: p.confirmation_id },
        { userId: u.id, tokenId: null, pool: h.pool, restrictions: { allergens: [] } },
        {
          handlers: { place_order: placeOrderTool(deps) } as never,
          logger: { error() {} } as never,
        },
      ),
    );
    expect(toolBody<{ error: { code: string; message: string } }>(r).error.code).toBe('INTERNAL');
    expect(JSON.stringify(r)).not.toMatch(/injected|trigger|order_items/);
    expect(await statusOf(p.confirmation_id)).toBe('ACTIVE');
  });
});

describe('lock order cart -> preview -> order', () => {
  async function holdingCart(u: U, during: () => Promise<void>) {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let ready!: () => void;
    const locked = new Promise<void>((r) => (ready = r));
    const holder = withTx(
      async (tx) => {
        await tx.query(`SELECT id FROM carts WHERE user_id = $1 AND status = 'OPEN' FOR UPDATE`, [
          u.id,
        ]);
        ready();
        await held;
      },
      { pool: h.pool },
    );
    await locked;
    try {
      await during();
    } finally {
      release();
      await holder;
    }
  }
  const previewLockedByOthers = async (id: string) => {
    try {
      await withTx(
        (tx) =>
          tx.query(
            `SELECT id FROM order_previews WHERE token_hash = sha256($1::bytea) FOR UPDATE NOWAIT`,
            [Buffer.from(id)],
          ),
        { pool: h.pool },
      );
      return false;
    } catch (e) {
      expect((e as { code?: string }).code).toBe('55P03');
      return true;
    }
  };
  it('place_order waits on the cart lock BEFORE it touches the preview row', async () => {
    const { u } = await ready(200);
    const p = await pv(u);
    let done = false;
    let racer!: Promise<unknown>;
    await holdingCart(u, async () => {
      racer = pl(u, p.confirmation_id).then(() => (done = true));
      await new Promise((r) => setTimeout(r, 400));
      expect(done).toBe(false); // blocked on the cart
      expect(await previewLockedByOthers(p.confirmation_id)).toBe(false); // ...with the preview row still free
    });
    await racer;
    expect(done).toBe(true);
  });
  it('preview_order waits on the cart lock BEFORE it touches the previous preview', async () => {
    const { u } = await ready(200);
    const p = await pv(u);
    let done = false;
    let racer!: Promise<unknown>;
    await holdingCart(u, async () => {
      racer = pv(u).then(() => (done = true));
      await new Promise((r) => setTimeout(r, 400));
      expect(done).toBe(false);
      expect(await previewLockedByOthers(p.confirmation_id)).toBe(false);
    });
    await racer;
    expect(await statusOf(p.confirmation_id)).toBe('SUPERSEDED');
  });
});

describe('H02: an order only ever stores the ETA that was previewed', () => {
  it('the order row carries exactly the previewed eta_minutes and a full eta_basis (no made-up value)', async () => {
    const { u } = await ready(200);
    const p = await pv(u);
    const placed = await pl(u, p.confirmation_id);
    const o = (
      await h.pool.query('SELECT eta_minutes, eta_basis FROM orders WHERE id = $1', [
        placed.order_id,
      ])
    ).rows[0];
    expect(o.eta_minutes).toBe(p.eta_minutes);
    expect(o.eta_minutes).toBeGreaterThan(1);
    expect(o.eta_basis).toEqual(p.eta_basis);
    expect(Object.keys(o.eta_basis).length).toBeGreaterThan(5);
  });

  it('an ETA that can no longer be computed after the preview fails closed: CART_STALE, no order', async () => {
    const { u } = await ready(200); // Bengaluru, no saved location: the delivery point is the city centroid
    const p = await pv(u);
    await h.pool.query(`UPDATE users SET city = 'Atlantis' WHERE id = $1`, [u.id]); // no centroid, no location
    expect((await fail(pl(u, p.confirmation_id))).code).toBe('CART_STALE');
    expect(await statusOf(p.confirmation_id)).toBe('SUPERSEDED');
    expect(await nOrders(u)).toBe(0);
    expect((await audit(u, 'preview_superseded')).map((x) => x.reason)).toContain('state');
  });
});

describe('O20: the beneficiary split is guarded by the cart version (the fingerprint is blind to it by design)', () => {
  const version = async (u: U) =>
    (await h.pool.query(`SELECT version FROM carts WHERE user_id = $1 AND status = 'OPEN'`, [u.id]))
      .rows[0].version as number;
  const fp = async (token: string) =>
    (
      await h.pool.query(
        `SELECT encode(fingerprint, 'hex') AS f FROM order_previews WHERE token_hash = sha256($1::bytea)`,
        [Buffer.from(token)],
      )
    ).rows[0].f as string;

  it('the same per-dish totals with a different split give the SAME fingerprint', async () => {
    const d = await dish(OPEN);
    const a = await user();
    const b = await user();
    await add(a, d, { quantity: 2 });
    await add(b, d, { quantity: 1 });
    await add(b, d, { quantity: 1, beneficiary: 'Mum' });
    expect(await fp((await pv(a)).confirmation_id)).toBe(await fp((await pv(b)).confirmation_id));
  });

  it('every API call that changes the split bumps the version; a no-op does not', async () => {
    const { u, d } = await ready(200, {}, 2);
    const seen = [await version(u)];
    const step = async (args: Record<string, unknown>) => {
      await add(u, d, args);
      seen.push(await version(u));
    };
    await step({ mode: 'set', quantity: 2 }); // no-op: same quantity
    expect(seen[1]).toBe(seen[0]);
    await step({ mode: 'set', quantity: 1 }); // self 2 -> 1
    await step({ quantity: 1, beneficiary: 'Mum' }); // + Mum 1 (per-dish total back to 2)
    await step({ mode: 'set', quantity: 1, beneficiary: 'Dad' }); // Mum/Dad split
    await step({ mode: 'remove', quantity: 1, beneficiary: 'Mum' }); // Mum gone
    for (let i = 2; i < seen.length; i++)
      expect(seen[i], `step ${i}`).toBeGreaterThan(seen[i - 1]!);
  });

  it('a preview taken before a total-preserving split change is CART_STALE for cart_version, not for the fingerprint', async () => {
    const { u, d } = await ready(200, {}, 2);
    const p = await pv(u);
    await add(u, d, { mode: 'set', quantity: 1 });
    await add(u, d, { quantity: 1, beneficiary: 'Mum' }); // per-dish total and price are exactly as previewed
    expect((await fail(pl(u, p.confirmation_id))).code).toBe('CART_STALE');
    expect((await audit(u, 'preview_superseded')).map((x) => x.reason)).toContain('cart_version');
    expect(await nOrders(u)).toBe(0);
  });
});

describe('A50: nothing can commit between place_order revalidation and the order insert', () => {
  const BARRIER = 7310001;
  const waiting = () =>
    count(
      `SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND objid::bigint = ${BARRIER}`,
    );
  /**
   * Parks place_order AT `INSERT INTO orders` (a test trigger waits on an advisory lock, so every revalidation read has
   * already happened), then tries to commit `writer` from another connection.
   */
  async function parkedAtInsert(u: U, token: string, writer: () => Promise<unknown>) {
    await h.pool.query(
      `CREATE OR REPLACE FUNCTION tg_test_barrier() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(${BARRIER}); RETURN NEW; END $$`,
    );
    await h.pool.query(
      `CREATE TRIGGER tg_test_barrier_t BEFORE INSERT ON orders FOR EACH ROW EXECUTE FUNCTION tg_test_barrier()`,
    );
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const gotLock = new Promise<void>((r) => (locked = r));
    const holder = withTx(
      async (tx) => {
        await tx.query(`SELECT pg_advisory_xact_lock(${BARRIER})`);
        locked();
        await held;
      },
      { pool: h.pool },
    );
    await gotLock;
    try {
      const placed = pl(u, token).then(
        (ok) => ({ ok }),
        (err: unknown) => ({ err }),
      );
      for (let i = 0; i < 200 && (await waiting()) < 1; i++)
        await new Promise((r) => setTimeout(r, 25));
      expect(await waiting()).toBe(1); // place_order is parked at the order insert
      let writerDone = false;
      const w = writer().then(() => (writerDone = true));
      await new Promise((r) => setTimeout(r, 600));
      const committedBeforeOrder = writerDone;
      release();
      await holder;
      const res = await placed;
      await w;
      return { committedBeforeOrder, res };
    } finally {
      release();
      await h.pool.query('DROP TRIGGER IF EXISTS tg_test_barrier_t ON orders');
    }
  }

  const cases: {
    name: string;
    setup: () => Promise<{ u: U; d: string }>;
    write: (u: U, d: string) => Promise<unknown>;
    undo?: (u: U, d: string) => Promise<unknown>;
  }[] = [
    {
      name: 'user allergens (adds fish while a Fish Fry order is being written)',
      setup: async () => {
        const u = await user({ city: 'Delhi' });
        const d = await fryOpen();
        await add(u, d);
        return { u, d };
      },
      write: (u) => h.pool.query(`UPDATE users SET allergens = '{fish}' WHERE id = $1`, [u.id]),
    },
    {
      name: 'user diet (veg while a nonveg order is being written)',
      setup: async () => {
        const u = await user();
        const d = await dish(`${OPEN} AND d.veg_type = 'nonveg'`);
        await add(u, d);
        return { u, d };
      },
      write: (u) => h.pool.query(`UPDATE users SET diet = 'veg' WHERE id = $1`, [u.id]),
    },
    {
      name: 'restaurant is_open (closes)',
      setup: async () => {
        const u = await user();
        const d = await dish(OPEN);
        await add(u, d);
        return { u, d };
      },
      write: (_u, d) =>
        h.pool.query(
          'UPDATE restaurants SET is_open = false WHERE id = (SELECT restaurant_id FROM dishes WHERE id = $1)',
          [d],
        ),
    },
    {
      name: 'dish price',
      setup: async () => {
        const u = await user();
        const d = await dish(OPEN);
        await setPrice(d, 200);
        await add(u, d);
        return { u, d };
      },
      write: (_u, d) => h.pool.query('UPDATE dishes SET price_inr = 900 WHERE id = $1', [d]),
    },
    {
      name: 'dish attributes (veg_type becomes nonveg under a veg diner)',
      setup: async () => {
        const u = await user({ diet: 'veg' });
        const d = await dish(`${OPEN} AND d.veg_type = 'veg'`);
        await add(u, d);
        return { u, d };
      },
      write: (_u, d) => h.pool.query(`UPDATE dishes SET veg_type = 'nonveg' WHERE id = $1`, [d]),
      undo: (_u, d) => h.pool.query(`UPDATE dishes SET veg_type = 'veg' WHERE id = $1`, [d]),
    },
    {
      name: 'user delivery address',
      setup: async () => {
        const u = await user({ address: '1 Old Street' });
        const d = await dish(OPEN);
        await add(u, d);
        return { u, d };
      },
      write: (u) =>
        h.pool.query(`UPDATE users SET delivery_address = '2 New Street' WHERE id = $1`, [u.id]),
    },
    {
      name: 'user city',
      setup: async () => {
        const u = await user();
        const d = await dish(OPEN);
        await add(u, d);
        return { u, d };
      },
      write: (u) => h.pool.query(`UPDATE users SET city = 'Mumbai' WHERE id = $1`, [u.id]),
    },
    {
      name: 'user saved coordinates',
      setup: async () => {
        const u = await user({ lat: 12.9, lng: 77.6 });
        const d = await dish(OPEN);
        await add(u, d);
        return { u, d };
      },
      write: (u) =>
        h.pool.query('UPDATE users SET home_lat = 19.0, home_lng = 72.8 WHERE id = $1', [u.id]),
    },
  ];

  for (const c of cases)
    it(`${c.name}: the change waits for the order, which is then written from the state that was checked`, async () => {
      const { u, d } = await c.setup();
      const p = await pv(u);
      try {
        const r = await parkedAtInsert(u, p.confirmation_id, () => c.write(u, d));
        // the order is serialised BEFORE the change: the change could not commit while the order was being written
        expect({
          changeCommittedBeforeOrder: r.committedBeforeOrder,
          orderPlaced: 'ok' in r.res,
          orders: await nOrders(u),
        }).toEqual({ changeCommittedBeforeOrder: false, orderPlaced: true, orders: 1 });
      } finally {
        await c.undo?.(u, d);
      }
    });

  it('the writer is not starved or deadlocked: it completes right after the order commits', async () => {
    const { u } = await ready(200);
    const p = await pv(u);
    const r = await parkedAtInsert(u, p.confirmation_id, () =>
      h.pool.query(`UPDATE users SET allergens = '{fish}' WHERE id = $1`, [u.id]),
    );
    expect('ok' in r.res).toBe(true);
    expect(
      (await h.pool.query('SELECT allergens FROM users WHERE id = $1', [u.id])).rows[0].allergens,
    ).toEqual(['fish']);
  });
});

describe('P0-37 (lite): random interleavings never double-order, never exceed a cap, never deadlock', () => {
  it('60 users x 3 rounds of 5 concurrent random operations', async () => {
    const rnd = (n: number) => Math.floor(Math.random() * n);
    const bad: unknown[] = [];
    for (let i = 0; i < 60; i++) {
      const u = await user();
      const d = await dish(OPEN, i % 7);
      await setPrice(d, 100 + rnd(300));
      await add(u, d);
      const issued: string[] = [];
      for (let round = 0; round < 3; round++) {
        const ops = Array.from({ length: 5 }, () => {
          const k = rnd(5);
          if (k === 0) return () => add(u, d, { quantity: 1 + rnd(3) });
          if (k === 1) return () => add(u, d, { order_cap_inr: [150, 400, 3000][rnd(3)] });
          if (k === 2) return () => pv(u).then((p) => void issued.push(p.confirmation_id));
          if (k === 3)
            return () =>
              pv(u, { max_total_inr: [200, 900][rnd(2)] }).then(
                (p) => void issued.push(p.confirmation_id),
              );
          return () => (issued.length ? pl(u, issued[rnd(issued.length)]!) : Promise.resolve());
        });
        const rs = await Promise.allSettled(ops.map((f) => f()));
        for (const r of rs)
          if (r.status === 'rejected' && !(r.reason instanceof McpToolError))
            bad.push(String(r.reason));
      }
      expect(
        await count(
          'SELECT count(*)::int AS n FROM (SELECT preview_id FROM orders WHERE user_id = $1 GROUP BY preview_id HAVING count(*) > 1) x',
          [u.id],
        ),
      ).toBe(0);
      expect(await nOrders(u)).toBe(
        await count(
          `SELECT count(*)::int AS n FROM order_previews WHERE user_id = $1 AND status = 'CONSUMED'`,
          [u.id],
        ),
      );
      expect(
        await count(
          `SELECT count(*)::int AS n FROM orders o JOIN order_previews p ON p.id = o.preview_id
            WHERE o.user_id = $1 AND p.effective_cap_inr IS NOT NULL AND o.total_inr > p.effective_cap_inr`,
          [u.id],
        ),
      ).toBe(0);
      expect(
        await count(
          `SELECT count(*)::int AS n FROM order_previews WHERE user_id = $1 AND status = 'ACTIVE'`,
          [u.id],
        ),
      ).toBeLessThanOrEqual(1);
    }
    expect(bad).toEqual([]); // every failure was a clean tool error: no 40P01 deadlock, no 40001, no raw pg error
  }, 240_000);
  it('an order placed concurrently with a cart change is either exactly what was previewed or CART_STALE', async () => {
    for (let i = 0; i < 15; i++) {
      const { u, d } = await ready(150);
      const p = await pv(u);
      const [placed, added] = await Promise.allSettled([pl(u, p.confirmation_id), add(u, d)]);
      if (placed.status === 'fulfilled') {
        const items = await h.pool.query('SELECT qty FROM order_items WHERE order_id = $1', [
          placed.value.order_id,
        ]);
        expect(items.rows).toEqual([{ qty: 1 }]); // the previewed quantity, whatever the add did afterwards
        expect(placed.value.total_inr).toBe(150);
      } else {
        expect((placed.reason as McpToolError).body.code).toBe('CART_STALE');
        expect(await nOrders(u)).toBe(0);
      }
      expect(added.status).toBe('fulfilled');
    }
  });
});

describe('isolation and secrets', () => {
  it("previews and orders are per user: B cannot preview, place or observe A's cart", async () => {
    const a = await ready(200);
    const b = await user();
    expect((await fail(pv(b))).code).toBe('VALIDATION'); // B has no cart, A's is invisible
    const pa = await pv(a.u);
    expect((await fail(pl(b, pa.confirmation_id))).code).toBe('NOT_FOUND');
    expect(await nPreviews(b)).toBe(0);
  });
  it('the strict inputs reject user ids, overrides and unknown flags', () => {
    for (const bad of [
      { user_id: 'x' },
      { total_override: 1 },
      { accept_over_budget: true },
      { delivery_address: 'x' },
      { approved: true },
    ])
      expect(previewOrderIn.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    for (const bad of [
      { user_id: 'x' },
      { accept_over_budget: true },
      { total_override: 1 },
      { approved: true },
      { is_open: true },
    ])
      expect(
        placeOrderIn.safeParse({ confirmation_id: 'x', ...bad }).success,
        JSON.stringify(bad),
      ).toBe(false);
    expect(
      placeOrderIn.safeParse({ confirmation_id: 'x', confirm_high_value: 'true' }).success,
    ).toBe(false); // not coerced
    expect(placeOrderIn.safeParse({}).success).toBe(false);
  });
});

describe('through /mcp with real SDK clients (both eras)', () => {
  it('the whole protocol: preview, placement, replay, hostile arguments, and no plaintext confirmation id anywhere', async () => {
    const { Client, StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client');
    const { serve } = await import('@hono/node-server');
    const srv = await new Promise<ReturnType<typeof serve>>((resolve) => {
      const s = serve({ fetch: h.app.fetch, port: 0, hostname: '127.0.0.1' }, () => resolve(s));
    });
    const port = (srv.address() as { port: number }).port;
    const ids: string[] = [];
    try {
      for (const mode of ['legacy', 'auto'] as const) {
        const u = await user({ diet: 'veg', allergens: ['peanut'] });
        const client = new Client({ name: 't10', version: '0' }, { versionNegotiation: { mode } });
        await client.connect(
          new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
            requestInit: { headers: { Authorization: `Bearer ${u.token}` } },
          }),
        );
        type R = {
          error?: { code: string; message: string };
          confirmation_id?: string;
          order_id?: string;
          idempotent_replay?: boolean;
          next_step?: string;
        };
        const tool = async (name: string, args: Record<string, unknown>) =>
          toolBody<R>(await client.callTool({ name, arguments: args }));
        const d = await dish(
          `${OPEN} AND d.veg_type = 'veg' AND NOT ('peanut' = ANY(d.allergens_present))`,
        );
        expect((await tool('preview_order', {})).error?.code).toBe('VALIDATION'); // empty cart
        await tool('add_to_cart', { dish_id: d });
        expect((await tool('preview_order', { total_override: 1 })).error?.message).toMatch(
          /Accepted keys: max_total_inr/,
        );
        const p = await tool('preview_order', {});
        expect(p.confirmation_id).toMatch(/^tgc_/);
        ids.push(p.confirmation_id!);
        expect(
          (
            await tool('place_order', {
              confirmation_id: p.confirmation_id,
              accept_over_budget: true,
            })
          ).error?.message,
        ).toMatch(/Accepted keys: confirmation_id, confirm_over_budget, confirm_high_value/);
        expect(
          (
            await tool('place_order', {
              confirmation_id: p.confirmation_id,
              confirm_over_budget: true,
            })
          ).error?.code,
        ).toBe('VALIDATION'); // not asked for
        expect(
          (await tool('place_order', { confirmation_id: 'tgc_' + 'z'.repeat(43) })).error?.code,
        ).toBe('NOT_FOUND');
        const o = await tool('place_order', { confirmation_id: p.confirmation_id });
        expect(o.error).toBeUndefined();
        expect(o.idempotent_replay).toBe(false);
        const again = await tool('place_order', { confirmation_id: p.confirmation_id });
        expect(again).toMatchObject({ order_id: o.order_id, idempotent_replay: true });
        await client.close();
        expect(await nOrders(u)).toBe(1);
        const audited = (
          await h.pool.query(
            `SELECT tool, outcome, error_code, args_redacted FROM tool_audit WHERE user_id = $1 AND tool IN ('preview_order','place_order') ORDER BY id`,
            [u.id],
          )
        ).rows;
        expect(audited.map((r) => [r.tool, r.error_code])).toEqual([
          ['preview_order', 'VALIDATION'],
          ['preview_order', 'VALIDATION'],
          ['preview_order', null],
          ['place_order', 'VALIDATION'],
          ['place_order', 'VALIDATION'],
          ['place_order', 'NOT_FOUND'],
          ['place_order', null],
          ['place_order', null],
        ]);
        expect(
          audited
            .filter((r) => r.args_redacted.confirmation_id)
            .every((r) => r.args_redacted.confirmation_id === '[redacted]'),
        ).toBe(true);
      }
      // nothing, anywhere, holds a confirmation id in the clear: every table, every column, and the server log
      const tables = (
        await h.pool.query(
          `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`,
        )
      ).rows.map((r) => r.table_name as string);
      for (const id of ids) {
        for (const t of tables)
          expect(
            await count(
              `SELECT count(*)::int AS n FROM "${t}" x WHERE x::text LIKE '%' || $1 || '%'`,
              [id],
            ),
            `${t} holds a confirmation id`,
          ).toBe(0);
        expect(h.logs.join('\n')).not.toContain(id);
      }
    } finally {
      await new Promise<void>((r) => {
        srv.close(() => r());
        (srv as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
      });
    }
  });
});
