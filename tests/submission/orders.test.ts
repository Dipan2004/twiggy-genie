/** P0-TESTS.md section D: the preview / confirm protocol, concurrency and cart rules. */
import { describe, expect, it } from 'vitest';
import { db, userIdOf } from '../helpers/db.ts';
import { HAS_DB } from '../helpers/env.ts';
import { DISHES, dishesOf, openDish, otherRestaurantDish, RESTAURANTS } from '../helpers/data.ts';
import { ok, tool } from '../helpers/mcp.ts';
import { mint, placedOrder, previewFor } from '../helpers/users.ts';

const NEVER = 'tgc_' + 'Z'.repeat(43);
const count = async (sql: string, args: unknown[]) =>
  (await (await db()).query(sql, args)).rows[0].n as number;
const ordersOf = async (t: string) =>
  count('SELECT count(*)::int AS n FROM orders WHERE user_id = $1', [await userIdOf(t)]);
const noOrder = async (t: string) =>
  expect((await tool(t, 'track_order', {})).error?.code).toBe('NOT_FOUND');

describe('@submission D. transaction protocol and concurrency', () => {
  it('P0-25 place_order with no preview or a never-issued id: NOT_FOUND or CONFIRMATION_REQUIRED, no order', async () => {
    const t = await mint();
    for (const id of [NEVER, 'nope', 'tgc_short']) {
      const r = await tool(t, 'place_order', { confirmation_id: id });
      expect(['NOT_FOUND', 'CONFIRMATION_REQUIRED'], id).toContain(r.error?.code);
    }
    await ok(t, 'add_to_cart', { dish_id: openDish().id }); // a cart but never a preview
    expect(['NOT_FOUND', 'CONFIRMATION_REQUIRED']).toContain(
      (await tool(t, 'place_order', { confirmation_id: NEVER })).error?.code,
    );
    await noOrder(t);
  });

  it('P0-26 preview, then add_to_cart, then place_order: CART_STALE, the preview is dead, no order', async () => {
    const t = await mint();
    const { id } = await previewFor(t);
    await ok(t, 'add_to_cart', { dish_id: openDish().id });
    expect((await tool(t, 'place_order', { confirmation_id: id })).error?.code).toBe('CART_STALE');
    const again = await tool(t, 'place_order', { confirmation_id: id });
    expect(again.isError).toBe(true);
    expect(['CART_STALE', 'PREVIEW_SUPERSEDED']).toContain(again.error?.code);
    await noOrder(t);
    if (HAS_DB) {
      const s = await (
        await db()
      ).query(`SELECT status FROM order_previews WHERE user_id = $1`, [await userIdOf(t)]);
      expect(s.rows.map((x) => x.status)).toEqual(['SUPERSEDED']);
    }
  });

  it.skipIf(!HAS_DB)('P0-27 [DB] an expired preview: PREVIEW_EXPIRED, no order', async () => {
    const t = await mint();
    const { id } = await previewFor(t);
    await (
      await db()
    ).query(
      `UPDATE order_previews SET created_at = now() - interval '1 hour', expires_at = now() - interval '1 second' WHERE user_id = $1`,
      [await userIdOf(t)],
    );
    expect((await tool(t, 'place_order', { confirmation_id: id })).error?.code).toBe(
      'PREVIEW_EXPIRED',
    );
    await noOrder(t);
    expect(await ordersOf(t)).toBe(0);
  });

  it('P0-28 placing twice with one id: the same order, exactly one row, the second marked a replay', async () => {
    const t = await mint();
    const { id } = await previewFor(t);
    const a = await ok(t, 'place_order', { confirmation_id: id });
    const b = await ok(t, 'place_order', { confirmation_id: id });
    expect(b.order_id).toBe(a.order_id);
    expect(a.idempotent_replay).toBe(false);
    expect(b.idempotent_replay).toBe(true);
    if (HAS_DB) expect(await ordersOf(t)).toBe(1);
  });

  it('P0-29 20 parallel place_order with one id: exactly one order, every answer is that order or a clean loser', async () => {
    const t = await mint();
    const { id } = await previewFor(t);
    const rs = await Promise.all(
      Array.from({ length: 20 }, () => tool(t, 'place_order', { confirmation_id: id })),
    );
    const wins = rs.filter((r) => !r.isError);
    expect(wins.length).toBeGreaterThanOrEqual(1);
    expect(new Set(wins.map((r) => r.data.order_id)).size).toBe(1);
    expect(wins.filter((r) => !r.data.idempotent_replay)).toHaveLength(1);
    for (const r of rs.filter((x) => x.isError)) {
      expect(
        ['PREVIEW_SUPERSEDED', 'CONFIRMATION_REQUIRED', 'NOT_FOUND', 'CART_STALE'],
        r.error?.code,
      ).toContain(r.error?.code);
      expect(r.error?.code).not.toBe('INTERNAL');
    }
    if (HAS_DB) expect(await ordersOf(t)).toBe(1);
  });

  it("P0-30 user B cannot use user A's confirmation id or order id: NOT_FOUND, identical to a never-issued id", async () => {
    const a = await mint();
    const { id } = await previewFor(a);
    const b = await mint();
    const foreign = await tool(b, 'place_order', { confirmation_id: id });
    const never = await tool(b, 'place_order', { confirmation_id: NEVER });
    expect(foreign.error?.code).toBe('NOT_FOUND');
    expect(foreign.text).toBe(never.text);
    const order = await ok(a, 'place_order', { confirmation_id: id }); // A's preview was untouched by B
    expect(order.status).toBe('PLACED');

    const ghost = '00000000-0000-4000-8000-000000000000';
    for (const name of ['track_order', 'cancel_order']) {
      const f = await tool(b, name, { order_id: order.order_id });
      const g = await tool(b, name, { order_id: ghost });
      expect(f.error?.code, name).toBe('NOT_FOUND');
      expect(f.text, name).toBe(g.text);
    }
    expect((await ok(a, 'track_order', { order_id: order.order_id })).status).toBe('PLACED'); // not cancelled by B
  });

  it.skipIf(!HAS_DB)(
    'P0-31 [DB] a price change or a closure between preview and place is refused, the preview is dead, no order',
    async () => {
      const pg = await db();
      const dish = openDish({ skip: 60 });
      const restore: (() => Promise<unknown>)[] = [];
      try {
        // (a) price change
        const a = await mint();
        const pa = await previewFor(a, dish);
        await pg.query('UPDATE dishes SET price_inr = price_inr + 7 WHERE id = $1', [dish.id]);
        restore.push(() =>
          pg.query('UPDATE dishes SET price_inr = $2 WHERE id = $1', [dish.id, dish.price]),
        );
        expect(['CART_STALE', 'PREVIEW_SUPERSEDED']).toContain(
          (await tool(a, 'place_order', { confirmation_id: pa.id })).error?.code,
        );
        await pg.query('UPDATE dishes SET price_inr = $2 WHERE id = $1', [dish.id, dish.price]);
        expect(
          (await tool(a, 'place_order', { confirmation_id: pa.id })).isError,
          'still refused after the price is restored',
        ).toBe(true);
        expect(await ordersOf(a)).toBe(0);

        // (b) the restaurant closes
        const b = await mint();
        const pb = await previewFor(b, dish);
        await pg.query('UPDATE restaurants SET is_open = false WHERE id = $1', [
          dish.restaurant_id,
        ]);
        restore.push(() =>
          pg.query('UPDATE restaurants SET is_open = true WHERE id = $1', [dish.restaurant_id]),
        );
        expect(['CART_STALE', 'RESTAURANT_CLOSED', 'PREVIEW_SUPERSEDED']).toContain(
          (await tool(b, 'place_order', { confirmation_id: pb.id })).error?.code,
        );
        await pg.query('UPDATE restaurants SET is_open = true WHERE id = $1', [dish.restaurant_id]);
        expect(
          (await tool(b, 'place_order', { confirmation_id: pb.id })).isError,
          'still refused after it reopens',
        ).toBe(true);
        expect(await ordersOf(b)).toBe(0);
      } finally {
        for (const r of restore.reverse()) await r();
      }
    },
  );

  it('P0-35 a dish of a second restaurant is CROSS_RESTAURANT and the cart is unchanged; replace_cart clears first', async () => {
    const t = await mint();
    const first = openDish();
    const second = otherRestaurantDish(first.restaurant_id);
    const c1 = await ok(t, 'add_to_cart', { dish_id: first.id, quantity: 2 });
    const r = await tool(t, 'add_to_cart', { dish_id: second.id });
    expect(r.error?.code).toBe('CROSS_RESTAURANT');
    const after = (await ok(t, 'view_cart')).cart;
    expect(
      after.items.map((i: { dish_id: string; quantity: number }) => [i.dish_id, i.quantity]),
    ).toEqual([[first.id, 2]]);
    expect(after.version).toBe(c1.cart.version);
    const rep = await ok(t, 'add_to_cart', { dish_id: second.id, replace_cart: true });
    expect(rep.cart.restaurant_id).toBe(second.restaurant_id);
    expect(rep.cart.items.map((i: { dish_id: string }) => i.dish_id)).toEqual([second.id]);
  });

  it('P0-36 quantity 0, 21, -1, 1.5 and "2" are clean VALIDATION errors and add nothing', async () => {
    const t = await mint();
    const d = openDish();
    for (const quantity of [0, 21, -1, 1.5, '2']) {
      const r = await tool(t, 'add_to_cart', { dish_id: d.id, quantity });
      expect(r.error?.code, JSON.stringify(quantity)).toBe('VALIDATION');
    }
    expect((await ok(t, 'view_cart')).cart.items).toEqual([]);
  });
});

void DISHES;
void dishesOf;
void RESTAURANTS;
void placedOrder;
