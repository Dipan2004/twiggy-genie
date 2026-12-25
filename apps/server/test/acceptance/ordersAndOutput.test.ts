/**
 * Independent acceptance check of two promises, over real HTTP with both official MCP SDK generations:
 * - M3: "place_order must never succeed without a valid, unexpired confirmation id" (used ids, and a first use that waits);
 * - every tool's text is the whole result as JSON, and says which allergens a dish has without ever calling it free of any.
 * Allergens are compared with the raw dataset file, not with the server's own tables.
 */
import { serve } from '@hono/node-server';
import { Client as ClientV2, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { Client as ClientV1 } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport as TransportV1 } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { call, harness, stopServer, type Harness } from '../helpers.ts';

interface Result {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  content: { type: string; text: string }[];
}
type Tool = (name: string, args?: Record<string, unknown>) => Promise<Result>;
interface RawDish {
  id: string;
  restaurant_id: string;
  name: string;
  allergens: string[];
}

const raw = JSON.parse(
  readFileSync(new URL('../../../../data/twiggy_genie_v1/dishes.json', import.meta.url), 'utf8'),
) as RawDish[];
/** What the dataset says, plus the one thing it leaves out: Fish Fry contains fish. */
const expected = new Map(
  raw.map((d) => [
    d.id,
    [...d.allergens, ...(d.name.startsWith('Fish Fry') ? ['fish'] : [])].sort(),
  ]),
);

let h: Harness;
let srv: ReturnType<typeof serve>;
let url: URL;
let dish: string;
const open: { close(): Promise<void> }[] = [];
beforeAll(async () => {
  h = await harness();
  srv = await new Promise((r) => {
    const s = serve({ fetch: h.app.fetch, port: 0, hostname: '127.0.0.1' }, () => r(s));
  });
  url = new URL(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/mcp`);
  dish = (
    await h.pool.query(
      `SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id
        WHERE r.city = 'Bengaluru' AND r.is_open AND d.price_inr BETWEEN 100 AND 400 ORDER BY d.id LIMIT 1`,
    )
  ).rows[0].id;
}, 300_000);
afterAll(async () => {
  for (const c of open) await c.close().catch(() => undefined);
  srv?.close();
  (srv as unknown as { closeAllConnections?: () => void })?.closeAllConnections?.();
  await h?.stop();
  await stopServer();
});

const mint = async (over: Record<string, unknown> = {}) =>
  (
    await call(h, 'POST', '/api/eval/token', {
      body: { diet: 'nonveg', allergens: [], city: 'Bengaluru', budget: 1500, ...over },
    })
  ).json.token as string;
/** Lists the tools first, as real clients do: that arms the client's own check of the output schema. */
const connect = async (sdk: 'v1' | 'v2', token: string): Promise<{ tool: Tool; list: string }> => {
  const requestInit = { headers: { Authorization: `Bearer ${token}` } };
  const c =
    sdk === 'v1'
      ? new ClientV1({ name: 'a1', version: '0' })
      : new ClientV2({ name: 'a2', version: '0' }, { versionNegotiation: { mode: 'auto' } });
  if (c instanceof ClientV1) await c.connect(new TransportV1(url, { requestInit }));
  else await c.connect(new StreamableHTTPClientTransport(url, { requestInit }));
  open.push(c);
  const list = JSON.stringify(await c.listTools());
  return {
    list,
    tool: async (name, args = {}) =>
      (await c.callTool({ name, arguments: args })) as unknown as Result,
  };
};
const ok = (r: Result) => {
  expect(r.isError, r.content[0]?.text.slice(0, 300)).toBeFalsy();
  return r.structuredContent as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
};
const err = (r: Result) => {
  expect(r.isError, 'must be a refusal').toBe(true);
  return JSON.parse(r.content[0]!.text).error as { code: string; message: string };
};
const preview = async (t: Tool) => {
  ok(await t('add_to_cart', { dish_id: dish }));
  return ok(await t('preview_order')).confirmation_id as string;
};
const last = async () =>
  (
    await h.pool.query(
      'SELECT id, user_id, cart_id FROM order_previews ORDER BY created_at DESC LIMIT 1',
    )
  ).rows[0] as { id: string; user_id: string; cart_id: string };
const ordersOf = async (user: string) =>
  (await h.pool.query('SELECT count(*)::int n FROM orders WHERE user_id = $1', [user])).rows[0].n;
/** Ends the preview's life `ms` from now (negative: already over). */
const expire = (id: string, ms: number) =>
  h.pool.query(
    `UPDATE order_previews SET created_at = clock_timestamp() - interval '6 minutes',
            expires_at = clock_timestamp() + $2 * interval '1 millisecond' WHERE id = $1`,
    [id, ms],
  );
/** Runs `f` while someone else holds a row it needs (its cart, or `rows`), and lets go only after the preview has expired. */
async function heldPastExpiry(
  p: { id: string; cart_id: string },
  f: () => Promise<Result>,
  rows: { from: string; id: string } = { from: 'carts', id: p.cart_id },
) {
  const holder = await h.pool.connect();
  try {
    await holder.query('BEGIN');
    await holder.query(`SELECT 1 FROM ${rows.from} WHERE id = $1 FOR UPDATE`, [rows.id]);
    await expire(p.id, 2000);
    const state = async () =>
      (
        await h.pool.query(
          `SELECT expires_at <= clock_timestamp() AS over,
                  EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
                           AND wait_event_type = 'Lock' AND query LIKE '%' || $2 || '%') AS waiting
             FROM order_previews WHERE id = $1`,
          [p.id, rows.from],
        )
      ).rows[0] as { over: boolean; waiting: boolean };
    const result = f();
    await expect
      .poll(state, { timeout: 1900, interval: 20 })
      .toEqual({ over: false, waiting: true });
    await expect
      .poll(state, { timeout: 4000, interval: 50 })
      .toEqual({ over: true, waiting: true });
    await holder.query('COMMIT');
    return await result;
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    holder.release();
  }
}

describe.each(['v1', 'v2'] as const)('T20 over SDK %s: a used confirmation id', (sdk) => {
  it('answers with its order until it expires, then refuses and names the order to its owner only', async () => {
    const { tool } = await connect(sdk, await mint());
    const { tool: stranger } = await connect(sdk, await mint());
    const id = await preview(tool);
    const p = await last();
    const args = { confirmation_id: id };
    const garbage = err(await stranger('place_order', { confirmation_id: 'tgc_nothing' }));

    // eight at once, then one more
    const first = await Promise.all(Array.from({ length: 8 }, () => tool('place_order', args)));
    const order = ok(first[0]!).order_id as string;
    expect(new Set(first.map((r) => ok(r).order_id))).toEqual(new Set([order]));
    expect(first.filter((r) => !ok(r).idempotent_replay)).toHaveLength(1);
    expect(ok(await tool('place_order', args))).toMatchObject({
      order_id: order,
      idempotent_replay: true,
    });
    expect(err(await stranger('place_order', args))).toEqual(garbage);
    expect(await ordersOf(p.user_id)).toBe(1);

    await expire(p.id, -1);
    for (const r of await Promise.all(Array.from({ length: 8 }, () => tool('place_order', args)))) {
      expect(err(r)).toMatchObject({ code: 'PREVIEW_EXPIRED' });
      expect(err(r).message).toContain(order);
    }
    // a stranger learns nothing: the same answer as for an id that never existed
    expect(err(await stranger('place_order', args))).toEqual(garbage);

    // neither a full new cart nor the confirm flags bring the old id back
    ok(await tool('add_to_cart', { dish_id: dish }));
    const flags = { ...args, confirm_over_budget: true, confirm_high_value: true };
    expect(err(await tool('place_order', flags)).code).toBe('PREVIEW_EXPIRED');
    expect(await ordersOf(p.user_id)).toBe(1);
  });

  it('after a cancellation it orders nothing, before expiry and after', async () => {
    const { tool } = await connect(sdk, await mint());
    const args = { confirmation_id: await preview(tool) };
    const p = await last();
    const { order_id } = ok(await tool('place_order', args));
    ok(await tool('cancel_order', { order_id }));
    expect(ok(await tool('place_order', args))).toMatchObject({
      order_id,
      status: 'CANCELLED',
      idempotent_replay: true,
    });
    await expire(p.id, -1);
    const late = err(await tool('place_order', args));
    expect(late.code).toBe('PREVIEW_EXPIRED');
    expect(late.message).toContain(order_id);
    expect(ok(await tool('track_order', { order_id })).status).toBe('CANCELLED');
    expect(await ordersOf(p.user_id)).toBe(1);
  });

  it('an unused id that expired is refused and orders nothing', async () => {
    const { tool } = await connect(sdk, await mint());
    const args = { confirmation_id: await preview(tool) };
    const p = await last();
    await expire(p.id, -1);
    expect(err(await tool('place_order', args)).code).toBe('PREVIEW_EXPIRED');
    expect(await ordersOf(p.user_id)).toBe(0);
  });
});

describe('T20: the id expires while place_order waits for the cart lock', () => {
  it('a used id is refused', async () => {
    const { tool } = await connect('v2', await mint());
    const args = { confirmation_id: await preview(tool) };
    const p = await last();
    ok(await tool('place_order', args));
    const r = await heldPastExpiry(p, () => tool('place_order', args));
    expect(err(r).code).toBe('PREVIEW_EXPIRED');
    expect(await ordersOf(p.user_id)).toBe(1);
  });

  /** Everything a placement writes, for this person. */
  const written = async (p: { id: string; user_id: string; cart_id: string }) =>
    (
      await h.pool.query(
        `SELECT v.status, v.consumed_at, c.status AS cart, c.version,
                (SELECT json_agg(l ORDER BY l.dish_id) FROM cart_lines l WHERE l.cart_id = c.id) AS lines,
                (SELECT count(*)::int FROM orders WHERE user_id = $2) AS orders,
                (SELECT count(*)::int FROM order_items) AS items,
                (SELECT count(*)::int FROM order_events) AS events,
                (SELECT count(*)::int FROM audit_log WHERE user_id = $2) AS audit
           FROM order_previews v JOIN carts c ON c.id = v.cart_id WHERE v.id = $1`,
        [p.id, p.user_id],
      )
    ).rows[0];
  it.each(['carts', 'users', 'dishes', 'restaurants'])(
    'a first use that waits for a row of %s is refused, and everything is rolled back',
    async (from) => {
      const { tool } = await connect('v2', await mint());
      const args = { confirmation_id: await preview(tool) };
      const p = await last();
      const restaurant = raw.find((d) => d.id === dish)!.restaurant_id;
      const id = { carts: p.cart_id, users: p.user_id, dishes: dish, restaurants: restaurant }[
        from
      ]!;
      const before = await written(p);
      expect(before).toMatchObject({ status: 'ACTIVE', cart: 'OPEN', orders: 0 });
      const r = await heldPastExpiry(p, () => tool('place_order', args), { from, id });
      expect(err(r).code).toBe('PREVIEW_EXPIRED');
      expect(await written(p)).toEqual(before);
      expect(err(await tool('place_order', args)).code).toBe('PREVIEW_EXPIRED'); // and it stays refused
      // the cart is as it was: a new preview of it can be placed, once
      const { confirmation_id } = ok(await tool('preview_order'));
      ok(await tool('place_order', { confirmation_id }));
      expect(await ordersOf(p.user_id)).toBe(1);
    },
  );

  it('a wait that ends before the expiry still places the order', async () => {
    const { tool } = await connect('v2', await mint());
    const args = { confirmation_id: await preview(tool) };
    const p = await last();
    const holder = await h.pool.connect();
    await holder.query('BEGIN');
    await holder.query('SELECT 1 FROM dishes WHERE id = $1 FOR UPDATE', [dish]);
    const r = tool('place_order', args);
    await new Promise((f) => setTimeout(f, 500));
    expect(await ordersOf(p.user_id)).toBe(0);
    await holder.query('COMMIT');
    holder.release();
    ok(await r);
    expect(await ordersOf(p.user_id)).toBe(1);
  });

  it('20 placements at once: one order; replays name it before the expiry, refusals after', async () => {
    const { tool } = await connect('v1', await mint());
    const args = { confirmation_id: await preview(tool) };
    const p = await last();
    const twenty = () => Promise.all(Array.from({ length: 20 }, () => tool('place_order', args)));
    const first = (await twenty()).map(ok);
    expect(new Set(first.map((o) => o.order_id)).size).toBe(1);
    expect(first.filter((o) => !o.idempotent_replay)).toHaveLength(1);
    expect((await twenty()).map(ok).every((o) => o.idempotent_replay)).toBe(true);
    await expire(p.id, -1);
    for (const r of await twenty()) {
      expect(err(r).code).toBe('PREVIEW_EXPIRED');
      expect(err(r).message).toContain(first[0]!.order_id);
    }
    expect(await ordersOf(p.user_id)).toBe(1);
  });
});

describe.each(['v1', 'v2'] as const)('T3 over SDK %s: what a tool answers', (sdk) => {
  /** One text part, complete JSON, equal to the structured result, and no claim that anything is free of an allergen. */
  const whole = (r: Result, label: string) => {
    const body = ok(r);
    expect(r.content, label).toHaveLength(1);
    expect(JSON.parse(r.content[0]!.text), label).toEqual(body);
    expect(r.content[0]!.text, label).not.toMatch(/allergen[_ -]?free/i);
    return body;
  };

  it('every menu, with every dish: complete, and allergens as in the dataset', async () => {
    const { tool, list } = await connect(sdk, await mint());
    expect(list).not.toMatch(/allergen[_-]?free/i);
    const seen = new Set<string>();
    const wrong: unknown[] = [];
    let largest = 0;
    for (const id of new Set(raw.map((d) => d.restaurant_id))) {
      const r = await tool('get_menu', { restaurant_id: id, include_ineligible: true });
      const { dishes } = whole(r, id);
      largest = Math.max(largest, r.content[0]!.text.length);
      for (const d of dishes) {
        seen.add(d.dish_id);
        if (
          JSON.stringify([...d.allergens_present].sort()) !==
          JSON.stringify(expected.get(d.dish_id))
        )
          wrong.push([d.dish_id, d.allergens_present, expected.get(d.dish_id)]);
        if (!('eta_basis' in d) || (d.eta_minutes !== null && !d.eta_basis?.distance_km))
          wrong.push([d.dish_id, 'eta_basis', d.eta_basis]);
      }
    }
    expect(wrong).toEqual([]);
    expect(seen.size).toBe(3000);
    expect(largest).toBeGreaterThan(8000); // the text used to be cut
  }, 180_000);

  it('the largest searches, and each of the other tools', async () => {
    const { tool } = await connect(sdk, await mint());
    const found = whole(
      await tool('search_restaurants', { limit: 20, include_ineligible: true, open_only: false }),
      'search',
    );
    const dishes = found.restaurants.flatMap(
      (r: { matching_dishes: unknown[] }) => r.matching_dishes,
    ) as { dish_id: string; allergens_present: string[]; eta_basis: unknown }[];
    expect(dishes.length).toBeGreaterThan(50);
    for (const d of dishes) {
      expect([...d.allergens_present].sort(), d.dish_id).toEqual(expected.get(d.dish_id));
      expect(d, d.dish_id).toHaveProperty('eta_basis');
    }
    whole(await tool('add_to_cart', { dish_id: dish }), 'add_to_cart');
    whole(await tool('view_cart'), 'view_cart');
    const { confirmation_id } = whole(await tool('preview_order'), 'preview_order');
    const { order_id } = whole(await tool('place_order', { confirmation_id }), 'place_order');
    whole(await tool('track_order', { order_id }), 'track_order');
    whole(await tool('cancel_order', { order_id }), 'cancel_order');
  });

  it('an allergen the data does not know is blocked everywhere, and so is fish in Fish Fry', async () => {
    const restaurant_id = raw.find((d) => d.id === dish)!.restaurant_id;
    const { tool: sesame } = await connect(sdk, await mint({ allergens: ['sesame'] }));
    expect(whole(await sesame('search_restaurants'), 'search').restaurants).toEqual([]);
    expect(whole(await sesame('get_menu', { restaurant_id }), 'menu').dishes).toEqual([]);
    const all = whole(await sesame('get_menu', { restaurant_id, include_ineligible: true }), 'all');
    expect(all.dishes).toHaveLength(25);
    for (const d of all.dishes) {
      expect(d.eligible, d.dish_id).toBe(false);
      expect(d.blocked_reasons, d.dish_id).toContain('ALLERGEN_UNVERIFIABLE');
      expect(d.allergens_present, d.dish_id).not.toContain('sesame'); // unknown is not "present" either
    }
    expect(err(await sesame('add_to_cart', { dish_id: dish })).code).toBe('ALLERGEN_UNVERIFIABLE');

    const fry = (
      await h.pool.query(
        `SELECT d.id, r.id AS rid, r.city FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id
          WHERE d.name LIKE 'Fish Fry%' AND r.is_open ORDER BY d.id LIMIT 1`,
      )
    ).rows[0] as { id: string; rid: string; city: string };
    const { tool: fish } = await connect(sdk, await mint({ allergens: ['fish'], city: fry.city }));
    const shown = whole(await fish('get_menu', { restaurant_id: fry.rid }), 'fish menu').dishes;
    expect(shown.map((d: { dish_id: string }) => d.dish_id)).not.toContain(fry.id);
    expect(err(await fish('add_to_cart', { dish_id: fry.id })).code).toBe('ALLERGEN_BLOCKED');
    expect(ok(await fish('view_cart')).cart.items).toEqual([]);
  });
});
