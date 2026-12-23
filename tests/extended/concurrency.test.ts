/** Extended rows of section D: fault injection and real concurrency, over HTTP. */
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { db, userIdOf } from '../helpers/db.ts';
import { HAS_DB } from '../helpers/env.ts';
import { DISHES, RESTAURANTS, openDish } from '../helpers/data.ts';
import { ok, tool, type ToolResult } from '../helpers/mcp.ts';
import { mint, previewFor } from '../helpers/users.ts';

describe('@extended D. concurrency and fault injection', () => {
  it.skipIf(!HAS_DB)(
    'P0-32 [DB] a fault after the compare-and-set rolls everything back: the preview stays ACTIVE, the retry works, one order',
    async () => {
      const pg = await db();
      const t = await mint();
      const uid = await userIdOf(t);
      const { id } = await previewFor(t);
      const name = `tg_p0_32_${randomUUID().replaceAll('-', '')}`;
      await pg.query(
        `CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
         IF NEW.user_id = '${uid}' THEN RAISE EXCEPTION 'p0-32 injected fault'; END IF; RETURN NEW; END $$`,
      );
      await pg.query(
        `CREATE TRIGGER ${name} BEFORE INSERT ON orders FOR EACH ROW EXECUTE FUNCTION ${name}()`,
      );
      try {
        const r = await tool(t, 'place_order', { confirmation_id: id });
        expect(r.isError).toBe(true);
        expect(r.error?.code).toBe('INTERNAL');
        expect(r.text).not.toContain('injected fault'); // nothing internal leaks
        expect(
          (await pg.query('SELECT status FROM order_previews WHERE user_id = $1', [uid])).rows,
        ).toEqual([{ status: 'ACTIVE' }]);
        expect(
          (await pg.query('SELECT count(*)::int AS n FROM orders WHERE user_id = $1', [uid]))
            .rows[0].n,
        ).toBe(0);
      } finally {
        await pg.query(`DROP TRIGGER IF EXISTS ${name} ON orders`);
        await pg.query(`DROP FUNCTION IF EXISTS ${name}()`);
      }
      const retry = await ok(t, 'place_order', { confirmation_id: id });
      expect(retry.status).toBe('PLACED');
      expect(retry.idempotent_replay).toBe(false);
      expect(
        (await pg.query('SELECT count(*)::int AS n FROM orders WHERE user_id = $1', [uid])).rows[0]
          .n,
      ).toBe(1);
    },
  );

  it('P0-33 20 parallel increments with distinct request_ids: quantity 20, no lost update', async () => {
    const t = await mint();
    const d = openDish();
    const rs = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        tool(t, 'add_to_cart', { dish_id: d.id, request_id: `p0-33-${i}-${randomUUID()}` }),
      ),
    );
    for (const r of rs) expect(r.error, JSON.stringify(r.error)).toBeUndefined();
    const cart = (await ok(t, 'view_cart')).cart;
    expect(cart.items).toHaveLength(1);
    expect(cart.items[0].quantity).toBe(20);
    expect(cart.subtotal_inr).toBe(20 * d.price);
  });

  it('P0-34 20 parallel add_to_cart with one request_id: quantity 1, the rest are replays', async () => {
    const t = await mint();
    const d = openDish();
    const request_id = `p0-34-${randomUUID()}`;
    const rs = await Promise.all(
      Array.from({ length: 20 }, () => tool(t, 'add_to_cart', { dish_id: d.id, request_id })),
    );
    for (const r of rs) expect(r.error, JSON.stringify(r.error)).toBeUndefined();
    expect(rs.filter((r) => !r.data.idempotent_replay)).toHaveLength(1);
    expect((await ok(t, 'view_cart')).cart.items[0].quantity).toBe(1);
  });

  it('P0-37 randomised interleavings of add/preview/place/cancel/track: no double order, no deadlock, nothing over the cap', async () => {
    const SEED = Number(process.env.P0_37_SEED ?? 20260101);
    const OPS = Number(process.env.P0_37_OPS ?? 1000);
    const USERS = 20;
    const CAP = 700;
    let s = SEED >>> 0;
    const rnd = () =>
      ((s = (s + 0x6d2b79f5) >>> 0),
      (((s ^ (s >>> 15)) * (1 | s)) ^ (((s ^ (s >>> 15)) * (61 | s)) >>> 0)) >>> 0) / 4294967296;
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;

    const rid = RESTAURANTS.find((r) => r.is_open && r.city === 'Bengaluru')!.id;
    const dishes = DISHES.filter((d) => d.restaurant_id === rid && d.price <= 250).slice(0, 4);
    expect(dishes.length).toBeGreaterThan(1);

    interface U {
      token: string;
      confirmations: string[];
      orders: string[];
    }
    const users: U[] = await Promise.all(
      Array.from({ length: USERS }, async () => ({
        token: await mint({ budget: CAP }),
        confirmations: [],
        orders: [],
      })),
    );
    const placedBy = new Map<string, Set<string>>(); // confirmation id -> order ids it produced
    const problems: string[] = [];
    const seen = (u: U, r: ToolResult, what: string) => {
      if (r.error?.code === 'INTERNAL') problems.push(`${what}: INTERNAL ${r.error.message}`);
      return r;
    };
    const op = async (u: U): Promise<void> => {
      const kind = pick(['add', 'add', 'preview', 'place', 'place', 'cancel', 'track']);
      if (kind === 'add')
        seen(
          u,
          await tool(u.token, 'add_to_cart', {
            dish_id: pick(dishes).id,
            quantity: 1 + Math.floor(rnd() * 3),
            mode: pick(['set', 'set', 'increment', 'remove']),
          }),
          'add',
        );
      else if (kind === 'preview') {
        const r = seen(u, await tool(u.token, 'preview_order', {}), 'preview');
        if (r.data) u.confirmations.push(r.data.confirmation_id);
      } else if (kind === 'place' && u.confirmations.length) {
        const c = rnd() < 0.7 ? u.confirmations.at(-1)! : pick(u.confirmations); // mostly the latest, sometimes a stale one
        const r = seen(u, await tool(u.token, 'place_order', { confirmation_id: c }), 'place');
        if (r.data) {
          if (r.data.total_inr > CAP) problems.push(`order over the cap: ${r.data.total_inr}`);
          (placedBy.get(c) ?? placedBy.set(c, new Set()).get(c)!).add(r.data.order_id);
          u.orders.push(r.data.order_id);
        }
      } else if (kind === 'cancel' && u.orders.length)
        seen(u, await tool(u.token, 'cancel_order', { order_id: pick(u.orders) }), 'cancel');
      else if (kind === 'track') seen(u, await tool(u.token, 'track_order', {}), 'track');
    };

    let done = 0;
    while (done < OPS) {
      // every user fires a burst of 1-3 operations at once: the interleavings are the point
      const burst = users.map((u) =>
        Promise.all(Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => op(u))),
      );
      done += burst.length * 2;
      await Promise.all(burst);
    }
    expect(problems, `seed ${SEED}`).toEqual([]);
    for (const [c, ids] of placedBy)
      expect(
        ids.size,
        `confirmation ${c.slice(0, 8)} produced ${ids.size} orders (seed ${SEED})`,
      ).toBe(1);
    expect(placedBy.size, 'the run placed some orders').toBeGreaterThan(0);
    if (HAS_DB) {
      const pg = await db();
      for (const u of users) {
        const uid = await userIdOf(u.token);
        const rows = (
          await pg.query('SELECT id, total_inr, preview_id FROM orders WHERE user_id = $1', [uid])
        ).rows;
        expect(new Set(rows.map((r) => r.preview_id)).size, 'one order per preview').toBe(
          rows.length,
        );
        expect(new Set(u.orders).size, 'the orders the client saw are the orders that exist').toBe(
          rows.length,
        );
        for (const r of rows) expect(r.total_inr).toBeLessThanOrEqual(CAP);
      }
    }
  });
});
