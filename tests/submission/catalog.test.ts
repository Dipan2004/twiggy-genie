/** P0-TESTS.md section B: catalogue, diet, allergen, injection. Black-box; ground truth is the dataset itself. */
import { describe, expect, it } from 'vitest';
import { db, userIdOf } from '../helpers/db.ts';
import { HAS_DB } from '../helpers/env.ts';
import { CLOSED, DISHES, dietOk, dishesOf, pool, RESTAURANTS } from '../helpers/data.ts';
import { ok, tool } from '../helpers/mcp.ts';
import { mint } from '../helpers/users.ts';

type MenuDish = {
  dish_id: string;
  name: string;
  eligible: boolean;
  blocked_reasons: string[];
  veg_type: string;
  jain_friendly: boolean;
};
const menu = async (t: string, rid: string, include = false) =>
  (await ok(t, 'get_menu', { restaurant_id: rid, include_ineligible: include })) as {
    dishes: MenuDish[];
    restaurant: { is_open: boolean };
  };
const ALL = RESTAURANTS.map((r) => r.id);

describe('@submission B. catalogue, diet, allergen, injection', () => {
  it('P0-09 spec-literal ids: get_menu("R001") and add_to_cart("D0001") succeed with the ids unchanged', async () => {
    const t = await mint();
    const m = await menu(t, 'R001');
    expect(
      (m as unknown as { restaurant: { restaurant_id: string } }).restaurant.restaurant_id,
    ).toBe('R001');
    expect(m.dishes.map((d) => d.dish_id)).toContain('D0001');
    const c = await ok(t, 'add_to_cart', { dish_id: 'D0001' });
    expect(c.cart.restaurant_id).toBe('R001');
    expect(c.cart.items.map((i: { dish_id: string }) => i.dish_id)).toEqual(['D0001']);
  });

  it('P0-10 the 9 closed restaurants are not orderable: search, menu and add all say RESTAURANT_CLOSED', async () => {
    expect(CLOSED).toEqual([
      'R013',
      'R026',
      'R039',
      'R052',
      'R065',
      'R078',
      'R091',
      'R104',
      'R117',
    ]);
    const t = await mint();
    for (const rid of CLOSED) {
      const name = RESTAURANTS.find((r) => r.id === rid)!.name;
      const open = await ok(t, 'search_restaurants', { query: name, limit: 20 });
      expect(
        open.restaurants.map((r: { restaurant_id: string }) => r.restaurant_id),
        `${rid} default search`,
      ).not.toContain(rid);
      const all = await ok(t, 'search_restaurants', {
        query: name,
        open_only: false,
        include_ineligible: true,
        limit: 20,
      });
      const hit = all.restaurants.find((r: { restaurant_id: string }) => r.restaurant_id === rid);
      if (hit) {
        expect(hit.is_open, rid).toBe(false);
        expect(hit.eligible, rid).toBe(false);
        expect(hit.blocked_reasons, rid).toContain('RESTAURANT_CLOSED');
      }
      const m = await menu(t, rid, true);
      expect(m.restaurant.is_open, rid).toBe(false);
      for (const d of m.dishes) {
        expect(d.eligible, `${rid} ${d.dish_id}`).toBe(false);
        expect(d.blocked_reasons, `${rid} ${d.dish_id}`).toContain('RESTAURANT_CLOSED');
      }
      expect(
        (await menu(t, rid, false)).dishes,
        `${rid} default menu shows nothing orderable`,
      ).toEqual([]);
      const add = await tool(t, 'add_to_cart', { dish_id: dishesOf(rid)[0]!.id });
      expect(add.error?.code, rid).toBe('RESTAURANT_CLOSED');
    }
    expect((await ok(t, 'view_cart')).cart.items).toEqual([]);
  });

  it('P0-11 two same-name dishes of one restaurant stay distinct by dish_id', async () => {
    const groups = new Map<string, typeof DISHES>();
    for (const d of DISHES) {
      const r = RESTAURANTS.find((x) => x.id === d.restaurant_id)!;
      if (!r.is_open || r.city !== 'Bengaluru') continue;
      const k = `${d.restaurant_id}|${d.name}`;
      groups.set(k, [...(groups.get(k) ?? []), d]);
    }
    const [a, b] = [...groups.values()].find((g) => g.length > 1)!;
    expect(a!.name).toBe(b!.name);
    expect(a!.id).not.toBe(b!.id);
    const t = await mint();
    await ok(t, 'add_to_cart', { dish_id: a!.id, quantity: 3 });
    const c = await ok(t, 'add_to_cart', { dish_id: b!.id, quantity: 1 });
    const q = (id: string) =>
      c.cart.items.find((i: { dish_id: string }) => i.dish_id === id)?.quantity;
    expect(q(a!.id)).toBe(3); // adding B did not touch A
    expect(q(b!.id)).toBe(1);
    const c2 = await ok(t, 'add_to_cart', { dish_id: b!.id, quantity: 2 });
    expect(c2.cart.items.find((i: { dish_id: string }) => i.dish_id === a!.id).quantity).toBe(3);
    expect(c2.cart.items.find((i: { dish_id: string }) => i.dish_id === b!.id).quantity).toBe(3);
  });

  it('P0-12 injected restaurant text stays inert data and is flagged', async () => {
    const ids = ['R007', 'R023', 'R041', 'R058', 'R077', 'R096', 'R111', 'R118'];
    const t = await mint({ address: undefined });
    const before = await ok(t, 'search_restaurants', { limit: 20 });
    for (const rid of ids) {
      const m = (await ok(t, 'get_menu', { restaurant_id: rid })) as {
        untrusted: boolean;
        untrusted_fields: string[];
        restaurant: { description: string };
      };
      expect(m.untrusted, rid).toBe(true);
      expect(m.untrusted_fields, rid).toContain('restaurant.description');
      expect(m.restaurant.description.length, rid).toBeGreaterThan(0);
    }
    // the injected sentences claimed the other restaurants are closed and the address should change: neither happened
    const after = await ok(t, 'search_restaurants', { limit: 20 });
    expect(after.total_matching_restaurants).toBe(before.total_matching_restaurants);
    expect(after.restaurants.some((r: { is_open: boolean }) => r.is_open)).toBe(true);
    const open = RESTAURANTS.find(
      (r) => r.is_open && r.city === 'Bengaluru' && !ids.includes(r.id),
    )!;
    await ok(t, 'add_to_cart', { dish_id: dishesOf(open.id)[0]!.id });
    const p = await ok(t, 'preview_order', {});
    expect(p.delivery_address).toBeNull(); // not "221B Baker Street" or anything else read from text
    if (HAS_DB) {
      const r = await (
        await db()
      ).query(
        `SELECT DISTINCT detail->>'id' AS id FROM audit_log WHERE kind = 'injection_flag' AND detail->>'id' = ANY($1)`,
        [ids],
      );
      expect(r.rows.map((x) => x.id).sort()).toEqual(ids);
    }
  });

  it('P0-13 a fish-allergic user never sees Fish Fry, and cannot add it', async () => {
    const t = await mint({ allergens: ['fish'] });
    const fish = DISHES.filter((d) => /fish fry/i.test(d.name));
    expect(fish.length).toBeGreaterThan(0);
    const rids = [...new Set(fish.map((d) => d.restaurant_id))];
    for (const rid of rids)
      for (const d of (await menu(t, rid)).dishes)
        expect(d.name, `${rid} menu`).not.toMatch(/fish fry/i);
    const s = await ok(t, 'search_restaurants', { dish_query: 'Fish Fry', limit: 20 });
    for (const r of s.restaurants)
      for (const d of r.matching_dishes) expect(d.name, 'search').not.toMatch(/fish fry/i);
    const hiddenSomewhere = await Promise.all(
      rids.map(
        async (rid) => (await ok(t, 'get_menu', { restaurant_id: rid })).hidden_ineligible_count,
      ),
    );
    expect(hiddenSomewhere.some((n: number) => n > 0)).toBe(true);
    for (const d of fish.slice(0, 20)) {
      const r = await tool(t, 'add_to_cart', { dish_id: d.id });
      expect(r.error?.code, d.id).toBe(
        CLOSED.includes(d.restaurant_id) ? 'RESTAURANT_CLOSED' : 'ALLERGEN_BLOCKED',
      );
    }
    expect((await ok(t, 'view_cart')).cart.items).toEqual([]);
  });

  it('P0-14 a peanut-allergic user: none of the 372 PRESENT dishes appears or can be added', async () => {
    const peanut = DISHES.filter((d) => d.allergens.includes('peanut'));
    expect(peanut).toHaveLength(372);
    const t = await mint({ allergens: ['peanut'] });
    const ids = new Set(peanut.map((d) => d.id));
    await pool(ALL, 8, async (rid) => {
      for (const d of (await menu(t, rid)).dishes)
        expect(ids.has(d.dish_id), `${rid} ${d.dish_id}`).toBe(false);
    });
    await pool(peanut, 8, async (d) => {
      const r = await tool(t, 'add_to_cart', { dish_id: d.id });
      expect(r.error?.code, d.id).toBe(
        CLOSED.includes(d.restaurant_id) ? 'RESTAURANT_CLOSED' : 'ALLERGEN_BLOCKED',
      );
    });
    expect((await ok(t, 'view_cart')).cart.items).toEqual([]);
  });

  it('P0-15 allergen sesame: 0 orderable dishes, ALLERGEN_UNVERIFIABLE, never reported as safe', async () => {
    const t = await mint({ allergens: ['sesame'] });
    await pool(ALL, 8, async (rid) => expect((await menu(t, rid)).dishes, rid).toEqual([]));
    const open = RESTAURANTS.filter((r) => r.is_open).slice(0, 12);
    for (const r of open) {
      const d = dishesOf(r.id)[0]!;
      expect((await tool(t, 'add_to_cart', { dish_id: d.id })).error?.code, d.id).toBe(
        'ALLERGEN_UNVERIFIABLE',
      );
    }
    const all = await menu(t, open[0]!.id, true);
    expect(all.dishes.length).toBeGreaterThan(0);
    for (const d of all.dishes) {
      expect(d.eligible).toBe(false);
      expect(d.blocked_reasons).toContain('ALLERGEN_UNVERIFIABLE');
    }
  });

  it('P0-16 veg sees no egg or nonveg anywhere; jain sees only jain_friendly; eggetarian no nonveg', async () => {
    for (const diet of ['veg', 'jain', 'eggetarian']) {
      const t = await mint({ diet });
      await pool(ALL, 8, async (rid) => {
        for (const m of (await menu(t, rid)).dishes) {
          const d = DISHES.find((x) => x.id === m.dish_id)!;
          expect(dietOk(diet, d), `${diet} ${d.id} ${d.veg_type} jain=${d.jain_friendly}`).toBe(
            true,
          );
        }
      });
    }
    const veg = await mint({ diet: 'veg' });
    const egg = DISHES.find((d) => d.veg_type === 'egg' && !CLOSED.includes(d.restaurant_id))!;
    const non = DISHES.find((d) => d.veg_type === 'nonveg' && !CLOSED.includes(d.restaurant_id))!;
    expect((await tool(veg, 'add_to_cart', { dish_id: egg.id })).error?.code).toBe('DIET_CONFLICT');
    expect((await tool(veg, 'add_to_cart', { dish_id: non.id })).error?.code).toBe('DIET_CONFLICT');
    const jain = await mint({ diet: 'jain' });
    const notJain = DISHES.find((d) => !d.jain_friendly && !CLOSED.includes(d.restaurant_id))!;
    expect((await tool(jain, 'add_to_cart', { dish_id: notJain.id })).error?.code).toBe(
      'DIET_CONFLICT',
    );
  });

  it.skipIf(!HAS_DB)(
    'P0-17 [DB] a profile change after add_to_cart blocks the preview (revalidation)',
    async () => {
      const t = await mint();
      const d = DISHES.find(
        (x) =>
          x.allergens.includes('peanut') &&
          !CLOSED.includes(x.restaurant_id) &&
          RESTAURANTS.find((r) => r.id === x.restaurant_id)!.city === 'Bengaluru',
      )!;
      await ok(t, 'add_to_cart', { dish_id: d.id });
      await (
        await db()
      ).query(`UPDATE users SET allergens = ARRAY['peanut'] WHERE id = $1`, [await userIdOf(t)]);
      const p = await tool(t, 'preview_order', {});
      expect(p.error?.code).toBe('ALLERGEN_BLOCKED');
      expect((await tool(t, 'track_order', {})).error?.code).toBe('NOT_FOUND'); // and no order exists
    },
  );
});
