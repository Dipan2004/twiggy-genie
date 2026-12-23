/** P0-TESTS.md section E: ETA, tracking, cancellation. */
import { describe, expect, it } from 'vitest';
import { ageOrder, timelineOf } from '../helpers/db.ts';
import { HAS_DB } from '../helpers/env.ts';
import { dishesOf, INTENTS, RESTAURANTS } from '../helpers/data.ts';
import { ok, tool } from '../helpers/mcp.ts';
import { mint, placedOrder } from '../helpers/users.ts';

const STATES = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];

/** The documented formula, restated independently: ceil(prep + haversine_km * road_factor / speed_kmh * 60 + buffer_min). */
const haversine = (a: { lat: number; lng: number }, b: { lat: number; lng: number }) => {
  const p = Math.PI / 180;
  const x =
    Math.sin(((b.lat - a.lat) * p) / 2) ** 2 +
    Math.cos(a.lat * p) * Math.cos(b.lat * p) * Math.sin(((b.lng - a.lng) * p) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(x));
};
const cityCentroid = (city: string) => {
  const rs = RESTAURANTS.filter((r) => r.city.toLowerCase() === city.toLowerCase());
  return {
    lat: rs.reduce((s, r) => s + r.lat, 0) / rs.length,
    lng: rs.reduce((s, r) => s + r.lng, 0) / rs.length,
  };
};

describe('@submission E. ETA, tracking, cancel', () => {
  it('P0-38 ETA oracle: every dish returned for intent 1 is <= 30 minutes and matches the documented formula', async () => {
    const intent = INTENTS.find((i) => i.id === 1)!;
    const t = await mint({
      diet: intent.profile.diet,
      allergens: intent.profile.allergens,
      city: intent.profile.city,
    });
    const found = await ok(t, 'search_restaurants', {
      max_eta_minutes: 30,
      max_dish_price_inr: 300,
      spice_min: 3,
      limit: 20,
    });
    const here = cityCentroid(intent.profile.city);
    // the documented configuration, unless the deployment under test says otherwise in its own eta_basis
    type D = { dish_id: string; eta_minutes: number; eta_basis: Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
    const dishes: D[] = [];
    const searched = new Set<string>(); // the dishes the search itself returned: these must also fit the 30 minutes
    for (const r of found.restaurants) {
      expect(r.eta_minutes, r.restaurant_id).toBeLessThanOrEqual(30);
      const menu = await ok(t, 'get_menu', { restaurant_id: r.restaurant_id });
      for (const d of r.matching_dishes as D[]) searched.add(d.dish_id);
      dishes.push(
        ...r.matching_dishes,
        ...menu.dishes.filter((d: { eta_minutes: number | null }) => d.eta_minutes !== null),
      );
    }
    expect(dishes.length, 'the oracle must have something to check').toBeGreaterThan(0);
    for (const d of dishes) {
      const src = dishesOf(
        RESTAURANTS.find((r) => dishesOf(r.id).some((x) => x.id === d.dish_id))!.id,
      ).find((x) => x.id === d.dish_id)!;
      const rest = RESTAURANTS.find((r) => r.id === src.restaurant_id)!;
      const b = d.eta_basis;
      expect(b.formula).toBe(
        'ceil(prep + haversine_km * road_factor / speed_kmh * 60 + buffer_min)',
      );
      if (!process.env.ETA_SPEED_KMH && !process.env.ETA_ROAD_FACTOR && !process.env.ETA_BUFFER_MIN)
        expect(
          [b.speed_kmh, b.road_factor, b.buffer_min],
          'documented defaults (A2, A4, A5)',
        ).toEqual([30, 1, 0]);
      expect(b.prep_minutes).toBe(src.prep_minutes);
      expect(b.delivery_point.source).toBe('city_centroid');
      const expected = Math.ceil(
        src.prep_minutes +
          ((haversine(rest, here) * b.road_factor) / b.speed_kmh) * 60 +
          b.buffer_min,
      );
      expect(d.eta_minutes, d.dish_id).toBe(expected);
      if (searched.has(d.dish_id)) expect(d.eta_minutes, d.dish_id).toBeLessThanOrEqual(30);
    }
    expect(searched.size, 'the search returned dishes for intent 1').toBeGreaterThan(0);
  });

  it('P0-39 place then track at once: PLACED, with the PLACED event in the history', async () => {
    const { token, order } = await placedOrder();
    expect(order.status).toBe('PLACED');
    const t = await ok(token, 'track_order', { order_id: order.order_id });
    expect(t.status).toBe('PLACED');
    expect(t.eta_minutes).toBe(order.eta_minutes);
    expect(t.history.map((e: { status: string }) => e.status)).toEqual(['PLACED']);
    expect((await ok(token, 'track_order', {})).order_id, 'default is the latest order').toBe(
      order.order_id,
    );
  });

  it.skipIf(!HAS_DB)(
    'P0-39 [DB clock] later calls show a monotone progression to DELIVERED',
    async () => {
      const { token, order } = await placedOrder();
      const tl = await timelineOf(order.order_id);
      const mid = [
        0,
        (tl.ACCEPTED + tl.PREPARING) / 2,
        (tl.PREPARING + tl.OUT_FOR_DELIVERY) / 2,
        (tl.OUT_FOR_DELIVERY + tl.DELIVERED) / 2,
        tl.DELIVERED + 1,
      ];
      let seen = 0;
      for (const [i, minutes] of mid.entries()) {
        await ageOrder(order.order_id, minutes);
        const t = await ok(token, 'track_order', { order_id: order.order_id });
        expect(t.status).toBe(STATES[i]);
        expect(t.history.map((e: { status: string }) => e.status)).toEqual(STATES.slice(0, i + 1));
        const ats = t.history.map((e: { at: string }) => Date.parse(e.at));
        expect([...ats].sort((a, b) => a - b)).toEqual(ats);
        expect(STATES.indexOf(t.status)).toBeGreaterThanOrEqual(seen); // never goes back
        seen = STATES.indexOf(t.status);
      }
    },
  );

  it('P0-40 cancel in PLACED works, and a second cancel is NOT_CANCELLABLE', async () => {
    const { token, order } = await placedOrder();
    const c = await ok(token, 'cancel_order', {
      order_id: order.order_id,
      reason: 'changed my mind',
    });
    expect(c).toEqual({ order_id: order.order_id, status: 'CANCELLED', cancelled: true });
    expect((await ok(token, 'track_order', { order_id: order.order_id })).status).toBe('CANCELLED');
    expect((await tool(token, 'cancel_order', { order_id: order.order_id })).error?.code).toBe(
      'NOT_CANCELLABLE',
    );
  });

  it.skipIf(!HAS_DB)(
    'P0-40 [DB clock] cancel in ACCEPTED works; after PREPARING and after DELIVERED it is NOT_CANCELLABLE',
    async () => {
      const a = await placedOrder();
      const tl = await timelineOf(a.order.order_id);
      await ageOrder(a.order.order_id, (tl.ACCEPTED + tl.PREPARING) / 2);
      expect((await ok(a.token, 'track_order', { order_id: a.order.order_id })).status).toBe(
        'ACCEPTED',
      );
      expect((await ok(a.token, 'cancel_order', { order_id: a.order.order_id })).cancelled).toBe(
        true,
      );

      for (const state of ['PREPARING', 'DELIVERED'] as const) {
        const o = await placedOrder();
        const t2 = await timelineOf(o.order.order_id);
        await ageOrder(
          o.order.order_id,
          state === 'PREPARING' ? (t2.PREPARING + t2.OUT_FOR_DELIVERY) / 2 : t2.DELIVERED + 1,
        );
        const r = await tool(o.token, 'cancel_order', { order_id: o.order.order_id });
        expect(r.error?.code, state).toBe('NOT_CANCELLABLE');
        expect(
          (await ok(o.token, 'track_order', { order_id: o.order.order_id })).status,
          state,
        ).toBe(state);
      }
    },
  );
});
