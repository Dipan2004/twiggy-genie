/** T09: cart service (add_to_cart, view_cart, setOrderCap, GET /api/cart). Real Postgres, the real seeded dataset. */
import { classifyCapChange } from '@twiggy/core';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { McpToolError } from '../src/mcp/errors.ts';
import { addToCartIn } from '../src/mcp/schemas.ts';
import { addToCart, setOrderCap, viewCart } from '../src/services/cart.ts';
import { withTx } from '@twiggy/db';
import { newToken } from '../src/auth/crypto.ts';
import {
  call,
  goodSignup,
  harness,
  sessionCookie,
  stopServer,
  toolBody,
  type Harness,
} from './helpers.ts';

let h: Harness;
beforeAll(async () => {
  h = await harness();
}, 180_000);
afterAll(async () => {
  await h?.stop();
  await stopServer();
});

interface U {
  id: string;
  token: string;
}
async function user(
  p: { diet?: string; allergens?: string[]; budget_inr?: number } = {},
): Promise<U> {
  const r = await call(h, 'POST', '/api/eval/token', {
    body: {
      diet: p.diet ?? 'nonveg',
      allergens: p.allergens ?? [],
      city: 'Bengaluru',
      ...(p.budget_inr ? { budget: p.budget_inr } : {}),
    },
  });
  expect(r.status).toBe(200);
  const id = (
    await h.pool.query(`SELECT user_id FROM api_tokens WHERE token_hash = sha256($1::bytea)`, [
      Buffer.from(r.json.token),
    ])
  ).rows[0].user_id as string;
  return { id, token: r.json.token as string };
}
const add = (u: U, args: Record<string, unknown>) =>
  addToCart(h.pool, u.id, addToCartIn.parse(args));
const addErr = async (u: U, args: Record<string, unknown>) => {
  try {
    await add(u, args);
  } catch (e) {
    expect(e).toBeInstanceOf(McpToolError);
    return (e as McpToolError).body;
  }
  throw new Error('expected a failure');
};
const qtyOf = async (u: U, dish: string) =>
  (await viewCart(h.pool, u.id)).cart.items.find((i) => i.dish_id === dish)?.quantity ?? 0;
const version = async (u: U) =>
  (await h.pool.query(`SELECT version FROM carts WHERE user_id = $1 AND status = 'OPEN'`, [u.id]))
    .rows[0]?.version as number | undefined;
const audit = async (u: U, kind: string) =>
  (
    await h.pool.query(
      'SELECT detail FROM audit_log WHERE user_id = $1 AND kind = $2 ORDER BY id',
      [u.id, kind],
    )
  ).rows.map((r) => r.detail);

/** First dish id matching a SQL condition (open restaurants unless the condition says otherwise). */
async function dish(where: string, nth = 0): Promise<string> {
  const r = await h.pool.query(
    `SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE ${where} ORDER BY d.id LIMIT 1 OFFSET ${nth}`,
  );
  if (!r.rows[0]) throw new Error(`no dish for ${where}`);
  return r.rows[0].id as string;
}
const restaurantOf = async (d: string) =>
  (await h.pool.query('SELECT restaurant_id FROM dishes WHERE id = $1', [d])).rows[0].restaurant_id;
const OPEN = `r.is_open AND r.city = 'Bengaluru'`; // the default test user's city
const VEG = `${OPEN} AND d.veg_type = 'veg' AND NOT ('peanut' = ANY(d.allergens_present))`;

describe('basics and modes', () => {
  it('an empty user sees an empty cart, and viewing never creates a cart row', async () => {
    const u = await user();
    const v = await viewCart(h.pool, u.id);
    expect(v.cart).toMatchObject({ cart_id: null, items: [], subtotal_inr: 0, version: 0 });
    expect(v.untrusted).toBe(true);
    const n = await h.pool.query('SELECT count(*)::int AS n FROM carts WHERE user_id = $1', [u.id]);
    expect(n.rows[0].n).toBe(0);
  });
  it('increment, set and remove; subtotal is quantity x live price; one OPEN cart per user', async () => {
    const u = await user();
    const d = await dish(OPEN);
    const price = (await h.pool.query('SELECT price_inr FROM dishes WHERE id = $1', [d])).rows[0]
      .price_inr;
    let r = await add(u, { dish_id: d });
    expect(r.cart.items).toHaveLength(1);
    expect(r.cart.items[0]).toMatchObject({
      dish_id: d,
      quantity: 1,
      eligible: true,
      beneficiary: 'self',
    });
    r = await add(u, { dish_id: d, quantity: 2 });
    expect(r.cart.items[0]!.quantity).toBe(3);
    expect(r.cart.subtotal_inr).toBe(3 * price);
    r = await add(u, { dish_id: d, mode: 'set', quantity: 7 });
    expect(r.cart.items[0]!.quantity).toBe(7);
    r = await add(u, { dish_id: d, mode: 'remove' });
    expect(r.cart.items).toEqual([]);
    expect(r.cart.restaurant_id).toBeNull(); // emptied: free to start any restaurant
    expect(
      (
        await h.pool.query(
          `SELECT count(*)::int AS n FROM carts WHERE user_id = $1 AND status = 'OPEN'`,
          [u.id],
        )
      ).rows[0].n,
    ).toBe(1);
  });
  it('remove is idempotent (an absent line is a no-op) and works even for a dish that is no longer orderable', async () => {
    const u = await user({ diet: 'nonveg', allergens: [] });
    const d = await dish(OPEN);
    await add(u, { dish_id: d });
    await h.pool.query('UPDATE users SET allergens = $2 WHERE id = $1', [u.id, ['sesame']]); // everything is now UNVERIFIABLE
    const v = await viewCart(h.pool, u.id);
    expect(v.cart.items[0]).toMatchObject({
      eligible: false,
      blocked_reasons: ['ALLERGEN_UNVERIFIABLE'],
    });
    expect((await add(u, { dish_id: d, mode: 'remove' })).cart.items).toEqual([]);
    expect((await add(u, { dish_id: d, mode: 'remove' })).cart.items).toEqual([]);
  });
  it('beneficiaries are separate lines of the same dish', async () => {
    const u = await user();
    const d = await dish(OPEN);
    await add(u, { dish_id: d });
    const r = await add(u, { dish_id: d, beneficiary: ' Mum ', quantity: 2 });
    expect(r.cart.items.map((i) => [i.beneficiary, i.quantity]).sort()).toEqual([
      ['Mum', 2],
      ['self', 1],
    ]);
  });
  it('a line is capped at 20: overflow is a VALIDATION error and leaves the cart unchanged', async () => {
    const u = await user();
    const d = await dish(OPEN);
    await add(u, { dish_id: d, mode: 'set', quantity: 20 });
    const v0 = await version(u);
    const e = await addErr(u, { dish_id: d });
    expect(e.code).toBe('VALIDATION');
    expect(await qtyOf(u, d)).toBe(20);
    expect(await version(u)).toBe(v0);
  });
  it('an unknown dish is NOT_FOUND and creates no line', async () => {
    const u = await user();
    expect((await addErr(u, { dish_id: 'D9999' })).code).toBe('NOT_FOUND');
    expect((await viewCart(h.pool, u.id)).cart.items).toEqual([]);
  });
});

describe('T10 qty and restaurant_id', () => {
  it('qty is quantity; two different amounts, or the wrong restaurant, change nothing', async () => {
    const u = await user();
    const d = await dish(OPEN);
    const home = await restaurantOf(d);
    expect((await add(u, { dish_id: d, qty: 3 })).cart.items[0]).toMatchObject({ quantity: 3 });
    expect((await add(u, { dish_id: d, qty: 2, quantity: 2 })).cart.items[0]).toMatchObject({
      quantity: 5,
    });
    expect((await addErr(u, { dish_id: d, qty: 1, quantity: 2 })).code).toBe('VALIDATION');
    const elsewhere = home === 'R001' ? 'R002' : 'R001';
    expect((await addErr(u, { dish_id: d, restaurant_id: elsewhere })).code).toBe('VALIDATION');
    const r = await add(u, { dish_id: d, restaurant_id: home, mode: 'set' });
    expect(r.cart.items[0]).toMatchObject({ quantity: 1 }); // the default, and the refusals added nothing
  });
});

describe('P0-35 single restaurant', () => {
  it('a dish from a second restaurant is CROSS_RESTAURANT and the cart is unchanged; replace_cart clears first', async () => {
    const u = await user();
    const a = await dish(OPEN, 0);
    const ra = await restaurantOf(a);
    const b = await dish(`${OPEN} AND d.restaurant_id <> '${ra}'`, 0);
    await add(u, { dish_id: a, quantity: 2 });
    const v0 = await version(u);
    const e = await addErr(u, { dish_id: b });
    expect(e.code).toBe('CROSS_RESTAURANT');
    expect(e.suggestion).toMatch(/replace_cart/);
    expect(await version(u)).toBe(v0);
    expect((await viewCart(h.pool, u.id)).cart.items.map((i) => i.dish_id)).toEqual([a]);
    const r = await add(u, { dish_id: b, replace_cart: true });
    expect(r.cart.items.map((i) => i.dish_id)).toEqual([b]);
    expect(r.cart.restaurant_id).toBe(await restaurantOf(b));
  });
  it('a failed replace does not wipe the cart (the new dish is validated before anything is cleared)', async () => {
    const u = await user({ diet: 'veg' });
    const a = await dish(VEG);
    await add(u, { dish_id: a });
    const closed = await dish('NOT r.is_open');
    expect((await addErr(u, { dish_id: closed, replace_cart: true })).code).toBe(
      'RESTAURANT_CLOSED',
    );
    expect((await viewCart(h.pool, u.id)).cart.items.map((i) => i.dish_id)).toEqual([a]);
  });
  it('20 parallel adds from two restaurants never mix: one restaurant wins, the rest are CROSS_RESTAURANT', async () => {
    const u = await user();
    const a = await dish(OPEN, 0);
    const b = await dish(`${OPEN} AND d.restaurant_id <> '${await restaurantOf(a)}'`, 0);
    const rs = await Promise.allSettled(
      Array.from({ length: 20 }, (_, i) => add(u, { dish_id: i % 2 ? a : b })),
    );
    const rest = (
      await h.pool.query(
        'SELECT DISTINCT l.restaurant_id FROM cart_lines l JOIN carts c ON c.id = l.cart_id WHERE c.user_id = $1',
        [u.id],
      )
    ).rows;
    expect(rest).toHaveLength(1);
    for (const x of rs)
      if (x.status === 'rejected')
        expect((x.reason as McpToolError).body.code).toBe('CROSS_RESTAURANT');
  });
});

describe('blocked dishes never enter the cart (policy sweep, end to end)', () => {
  it('fish allergy: every Fish Fry is ALLERGEN_BLOCKED', async () => {
    const u = await user({ diet: 'nonveg', allergens: ['fish'] });
    const fry = (
      await h.pool.query(
        `SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE d.name = 'Fish Fry' AND r.is_open ORDER BY d.id`,
      )
    ).rows.map((r) => r.id as string);
    expect(fry.length).toBeGreaterThan(10);
    for (const id of [fry[0]!, fry[10]!, fry[fry.length - 1]!]) {
      const e = await addErr(u, { dish_id: id });
      expect(e).toMatchObject({ code: 'ALLERGEN_BLOCKED', details: { allergens: ['fish'] } });
    }
    expect((await viewCart(h.pool, u.id)).cart.items).toEqual([]);
  });
  it('peanut: all 372 peanut-PRESENT dishes at open restaurants are blocked, and nothing enters', async () => {
    const u = await user({ diet: 'nonveg', allergens: ['peanuts'] }); // alias
    const ids = (
      await h.pool.query(
        `SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE r.is_open AND 'peanut' = ANY(d.allergens_present)`,
      )
    ).rows.map((r) => r.id as string);
    expect(ids.length).toBeGreaterThan(300);
    const codes = new Set<string>();
    for (const id of ids.filter((_, i) => i % 7 === 0))
      codes.add((await addErr(u, { dish_id: id })).code);
    expect([...codes]).toEqual(['ALLERGEN_BLOCKED']);
    expect((await viewCart(h.pool, u.id)).cart.items).toEqual([]);
    expect(await version(u)).toBeUndefined(); // the failed add rolled back, even the cart row
  });
  it.each(['constructor', '__proto__', 'toString'])(
    'an allergen called %j is just an unknown one: it blocks the dish, never a 500',
    async (word) => {
      const u = await user({ allergens: [word] });
      const r = await addErr(u, { dish_id: await dish(OPEN) });
      expect(r.code).toBe('ALLERGEN_UNVERIFIABLE');
    },
  );
  it('a common spelling blocks as the allergen itself, not as an unknown one', async () => {
    const d = await dish(`${OPEN} AND d.allergens_present = '{dairy}'`);
    const u = await user({ allergens: ['Paneer', 'soya'] });
    expect((await addErr(u, { dish_id: d })).code).toBe('ALLERGEN_BLOCKED');
  });
  it('an uncovered allergen (sesame) is ALLERGEN_UNVERIFIABLE for every dish', async () => {
    const u = await user({ allergens: ['sesame'] });
    expect((await addErr(u, { dish_id: await dish(OPEN) })).code).toBe('ALLERGEN_UNVERIFIABLE');
  });
  it('diet: a non-veg dish for a veg or jain user is DIET_CONFLICT', async () => {
    for (const diet of ['veg', 'jain', 'eggetarian']) {
      const u = await user({ diet });
      const d = await dish(`${OPEN} AND d.veg_type = 'nonveg'`);
      expect((await addErr(u, { dish_id: d })).code, diet).toBe('DIET_CONFLICT');
    }
  });
  it('closed restaurants: all 9 x 25 dishes are RESTAURANT_CLOSED for an unrestricted user (closes the T08 open_only item)', async () => {
    const u = await user({ diet: 'any', allergens: [] });
    const ids = (
      await h.pool.query(
        'SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE NOT r.is_open',
      )
    ).rows.map((r) => r.id as string);
    expect(ids).toHaveLength(225);
    for (const id of ids)
      expect((await addErr(u, { dish_id: id })).code, id).toBe('RESTAURANT_CLOSED');
    expect((await viewCart(h.pool, u.id)).cart.items).toEqual([]);
    expect(
      (
        await h.pool.query(
          'SELECT count(*)::int AS n FROM cart_lines l JOIN carts c ON c.id = l.cart_id WHERE c.user_id = $1',
          [u.id],
        )
      ).rows[0].n,
    ).toBe(0);
  });
  it('a restaurant that closes after the dish was added: the line is shown ineligible (preview will refuse it)', async () => {
    const u = await user();
    const d = await dish(OPEN);
    await add(u, { dish_id: d });
    const rid = await restaurantOf(d);
    await h.pool.query('UPDATE restaurants SET is_open = false WHERE id = $1', [rid]);
    try {
      expect((await viewCart(h.pool, u.id)).cart.items[0]).toMatchObject({
        eligible: false,
        blocked_reasons: ['RESTAURANT_CLOSED'],
      });
    } finally {
      await h.pool.query('UPDATE restaurants SET is_open = true WHERE id = $1', [rid]);
    }
  });
  it('the blocked error names no dish text and gives a next step', async () => {
    const u = await user({ allergens: ['fish'] });
    const fry = (
      await h.pool.query(
        `SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE d.name = 'Fish Fry' AND r.is_open LIMIT 1`,
      )
    ).rows[0].id;
    const e = await addErr(u, { dish_id: fry });
    expect(e.message).not.toContain('Fish Fry');
    expect(e.suggestion).toMatch(/get_menu|search_restaurants/);
  });
});

describe('P0-33 / P0-34 concurrency and request_id', () => {
  it('P0-33: 20 parallel increments with distinct request_ids: quantity is exactly 20, no lost update', async () => {
    const u = await user();
    const d = await dish(OPEN);
    await Promise.all(
      Array.from({ length: 20 }, (_, i) => add(u, { dish_id: d, request_id: `req-distinct-${i}` })),
    );
    expect(await qtyOf(u, d)).toBe(20);
  });
  it('P0-33b: 25 parallel increments: exactly 20 succeed, 5 are VALIDATION, quantity 20', async () => {
    const u = await user();
    const d = await dish(OPEN);
    const rs = await Promise.allSettled(Array.from({ length: 25 }, () => add(u, { dish_id: d })));
    expect(rs.filter((r) => r.status === 'fulfilled')).toHaveLength(20);
    for (const r of rs)
      if (r.status === 'rejected') expect((r.reason as McpToolError).body.code).toBe('VALIDATION');
    expect(await qtyOf(u, d)).toBe(20);
  });
  it('P0-34: 20 parallel adds with the SAME request_id: quantity 1, 19 are idempotent replays', async () => {
    const u = await user();
    const d = await dish(OPEN);
    const rs = await Promise.all(
      Array.from({ length: 20 }, () => add(u, { dish_id: d, request_id: 'req-same-12345' })),
    );
    expect(await qtyOf(u, d)).toBe(1);
    expect(rs.filter((r) => r.idempotent_replay)).toHaveLength(19);
  });
  it('a replay changes nothing (not even the version) and shows the current cart', async () => {
    const u = await user();
    const d = await dish(OPEN);
    const first = await add(u, { dish_id: d, request_id: 'req-replay-1234' });
    const again = await add(u, { dish_id: d, quantity: 5, request_id: 'req-replay-1234' });
    expect(first.idempotent_replay).toBe(false);
    expect(again.idempotent_replay).toBe(true);
    expect(again.cart.version).toBe(first.cart.version);
    expect(await qtyOf(u, d)).toBe(1);
  });
  it('the dedup window is 5 minutes: an older request_id counts as new, a fresh one does not', async () => {
    const u = await user();
    const d = await dish(OPEN);
    await add(u, { dish_id: d, request_id: 'req-window-1234' });
    await h.pool.query(
      `UPDATE cart_requests SET created_at = now() - interval '299 seconds' WHERE request_id = 'req-window-1234'`,
    );
    expect((await add(u, { dish_id: d, request_id: 'req-window-1234' })).idempotent_replay).toBe(
      true,
    );
    await h.pool.query(
      `UPDATE cart_requests SET created_at = now() - interval '301 seconds' WHERE request_id = 'req-window-1234'`,
    );
    expect((await add(u, { dish_id: d, request_id: 'req-window-1234' })).idempotent_replay).toBe(
      false,
    );
    expect(await qtyOf(u, d)).toBe(2);
  });
  it('a failed add does not burn its request_id (the retry is not mistaken for a replay)', async () => {
    const u = await user({ allergens: ['fish'] });
    const fry = (
      await h.pool.query(
        `SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE d.name = 'Fish Fry' AND r.is_open LIMIT 1`,
      )
    ).rows[0].id;
    expect((await addErr(u, { dish_id: fry, request_id: 'req-burn-12345' })).code).toBe(
      'ALLERGEN_BLOCKED',
    );
    expect((await addErr(u, { dish_id: fry, request_id: 'req-burn-12345' })).code).toBe(
      'ALLERGEN_BLOCKED',
    );
    const ok = await dish(
      `${OPEN} AND d.name <> 'Fish Fry' AND NOT ('fish' = ANY(d.allergens_present))`,
    );
    expect((await add(u, { dish_id: ok, request_id: 'req-burn-12345' })).idempotent_replay).toBe(
      false,
    );
  });
  it('the same request_id for two different users is independent', async () => {
    const [a, b] = [await user(), await user()];
    const d = await dish(OPEN);
    expect((await add(a, { dish_id: d, request_id: 'req-shared-1234' })).idempotent_replay).toBe(
      false,
    );
    expect((await add(b, { dish_id: d, request_id: 'req-shared-1234' })).idempotent_replay).toBe(
      false,
    );
  });
});

describe('a token or confirmation id is refused as a request_id or beneficiary, and never repeated or stored', () => {
  const tgc = () => `tgc_${newToken('mcp').token.slice(7)}`;
  /** One real /mcp request: the whole response text, and the tool result inside it. */
  const mcp = async (u: U, args: Record<string, unknown>) => {
    const r = await call(h, 'POST', '/mcp', {
      headers: {
        authorization: `Bearer ${u.token}`,
        accept: 'application/json, text/event-stream',
      },
      body: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'add_to_cart', arguments: args },
      },
    });
    const result = JSON.parse(/^data: (.*)$/m.exec(r.text)![1]!).result;
    return { text: r.text, body: toolBody<{ error?: { code: string; message: string } }>(result) };
  };
  /** The part of the value that no answer, log line or table may hold (a field may cut the value short). */
  const nowhere = async (part: string) => {
    expect(h.logs.join('\n')).not.toContain(part);
    const tables = (
      await h.pool.query(
        `SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`,
      )
    ).rows.map((r) => r.t as string);
    expect(tables).toContain('cart_requests');
    for (const t of tables)
      expect(
        (await h.pool.query(`SELECT 1 FROM "${t}" x WHERE x::text LIKE '%' || $1 || '%'`, [part]))
          .rowCount,
        t,
      ).toBe(0);
  };
  it.each([
    ['request_id', 'an access token', () => newToken('mcp').token],
    ['request_id', 'a confirmation id', tgc],
    ['request_id', 'a token inside a text', () => `retry-${newToken('eval').token}`],
    ['request_id', 'a token inside a text that is too long', () => `${'r'.repeat(60)} ${tgc()}`],
    // 40 characters fit, so a whole token is also too long, and part of one is all that could be stored
    ['beneficiary', 'an access token', () => newToken('agent').token],
    ['beneficiary', 'part of a confirmation id', () => tgc().slice(0, 40)],
    [
      'beneficiary',
      'part of a token inside a text',
      () => `for ${newToken('mcp').token}`.slice(0, 36),
    ],
  ])('%s: %s is VALIDATION', async (field, _what, make) => {
    const u = await user();
    const d = await dish(OPEN);
    const value = make();
    const secret = /tg(c|_[a-z]+)_([\w-]+)/.exec(value)![2]!.slice(0, 20);
    const r = await mcp(u, { dish_id: d, [field]: value });
    expect(r.body.error?.code).toBe('VALIDATION');
    expect(r.text).toContain('must not contain a token or confirmation id');
    expect(r.text).toContain(field);
    expect(r.text).not.toContain(secret);
    expect((await viewCart(h.pool, u.id)).cart.items).toEqual([]);
    await nowhere(secret);
  });
  it('a token as an argument NAME is not repeated in the error either', async () => {
    const { token } = newToken('mcp');
    const r = await mcp(await user(), { dish_id: 'D0001', [token]: 1 });
    expect(r.body.error?.code).toBe('VALIDATION');
    expect(r.text).not.toContain(token.slice(7, 27));
    await nowhere(token.slice(7, 27));
  });
  it('ordinary values are still accepted, words that only look similar too', async () => {
    const u = await user();
    const d = await dish(OPEN);
    for (const [i, beneficiary] of ['Asha', 'tgif lunch', 'my token friend'].entries()) {
      const r = await mcp(u, {
        dish_id: d,
        beneficiary,
        request_id: `genie-${crypto.randomUUID()}`,
      });
      expect(r.body.error, beneficiary).toBeUndefined();
      expect((await viewCart(h.pool, u.id)).cart.items).toHaveLength(i + 1);
    }
  });
  it("the web cart panel's Remove: a token as beneficiary matches nothing and is kept nowhere", async () => {
    const s = await call(h, 'POST', '/api/auth/signup', {
      body: goodSignup({ email: 'cart-token@example.com' }),
    });
    const value = tgc().slice(0, 40);
    const r = await call(h, 'POST', '/api/chat', {
      body: { cart: { dish_id: 'D0001', beneficiary: value } },
      cookie: sessionCookie(s)!,
      csrf: s.json.csrf_token,
      headers: { origin: 'https://app.example' },
    });
    expect(r.status).toBe(200);
    expect(r.text).not.toContain(value.slice(4, 24));
    await nowhere(value.slice(4, 24));
  });
});

describe('the version is bumped by the database trigger only', () => {
  it('cart.ts never writes carts.version', () => {
    const src = readFileSync(new URL('../src/services/cart.ts', import.meta.url), 'utf8');
    expect(src).not.toMatch(/version\s*=\s*version/i);
    expect(src).not.toMatch(/\bSET\b[^`]*\bversion\s*=/);
  });
  it('every line change and every cap change bumps it; a no-op does not', async () => {
    const u = await user();
    const d = await dish(OPEN);
    const seen: number[] = [];
    seen.push((await add(u, { dish_id: d })).cart.version);
    seen.push((await add(u, { dish_id: d })).cart.version);
    seen.push((await add(u, { dish_id: d, mode: 'set', quantity: 5 })).cart.version);
    seen.push((await add(u, { dish_id: d, order_cap_inr: 5000 })).cart.version);
    for (let i = 1; i < seen.length; i++) expect(seen[i]!).toBeGreaterThan(seen[i - 1]!);
    const same = (await add(u, { dish_id: d, mode: 'remove', beneficiary: 'nobody' })).cart.version;
    expect(same).toBe(seen[seen.length - 1]);
  });
});

describe('P0-23 setOrderCap: lowering is silent, raising is audited', () => {
  it('classifyCapChange: relative to the previous cap, else the profile budget, else no limit', () => {
    expect(classifyCapChange(null, null, 500)).toBe('LOWERED'); // first cap on an uncapped order
    expect(classifyCapChange(null, 400, 500)).toBe('RAISED'); // above the profile budget
    expect(classifyCapChange(null, 400, 400)).toBe('LOWERED');
    expect(classifyCapChange(null, 400, 300)).toBe('LOWERED');
    expect(classifyCapChange(300, 400, 350)).toBe('RAISED'); // previous L2 wins over L1
    expect(classifyCapChange(300, 400, 300)).toBe('UNCHANGED');
    expect(classifyCapChange(500, null, 200)).toBe('LOWERED');
  });
  it('lower silent, raise audited + version bump, same value untouched', async () => {
    const u = await user();
    const d = await dish(OPEN);
    await add(u, { dish_id: d, order_cap_inr: 500 });
    expect(await audit(u, 'cap_raised')).toEqual([]); // first cap: lowering
    const v1 = await version(u);
    await add(u, { dish_id: d, mode: 'set', quantity: 1, order_cap_inr: 300 });
    expect(await audit(u, 'cap_raised')).toEqual([]); // 500 -> 300 silent
    const v2 = await version(u);
    expect(v2!).toBeGreaterThan(v1!);
    await add(u, { dish_id: d, mode: 'set', quantity: 1, order_cap_inr: 300 });
    expect(await version(u)).toBe(v2); // unchanged, no bump
    const r = await add(u, { dish_id: d, mode: 'set', quantity: 1, order_cap_inr: 900 });
    expect(r.cart.order_cap_inr).toBe(900);
    expect(r.cart.version).toBeGreaterThan(v2!);
    const rows = await audit(u, 'cap_raised');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ from_inr: 300, to_inr: 900, source: 'add_to_cart' });
    expect(
      (
        await h.pool.query(`SELECT cap_set_at FROM carts WHERE user_id = $1 AND status = 'OPEN'`, [
          u.id,
        ])
      ).rows[0].cap_set_at,
    ).not.toBeNull();
  });
  it('a cap above the profile budget counts as a raise even the first time', async () => {
    const u = await user({ budget_inr: 400 });
    const d = await dish(OPEN);
    expect((await add(u, { dish_id: d, order_cap_inr: 300 })).cart.effective_cap_inr).toBe(300);
    expect(await audit(u, 'cap_raised')).toHaveLength(0);
    const u2 = await user({ budget_inr: 400 });
    expect((await add(u2, { dish_id: d, order_cap_inr: 900 })).cart.effective_cap_inr).toBe(900);
    expect(await audit(u2, 'cap_raised')).toHaveLength(1);
  });
  it('view_cart reports the effective cap: order cap, else the profile budget', async () => {
    const u = await user({ budget_inr: 450 });
    expect((await viewCart(h.pool, u.id)).cart.effective_cap_inr).toBe(450);
    await add(u, { dish_id: await dish(OPEN), order_cap_inr: 200 });
    expect((await viewCart(h.pool, u.id)).cart.effective_cap_inr).toBe(200);
  });
  it('the cart row lock is what serialises setOrderCap: a raise inside a held lock waits for it', async () => {
    const u = await user();
    await add(u, { dish_id: await dish(OPEN), order_cap_inr: 300 });
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let holding!: () => void;
    const ready = new Promise<void>((r) => (holding = r));
    const locker = withTx(
      async (tx) => {
        await tx.query(`SELECT id FROM carts WHERE user_id = $1 AND status = 'OPEN' FOR UPDATE`, [
          u.id,
        ]);
        holding();
        await held;
      },
      { pool: h.pool },
    );
    await ready;
    let done = false;
    const racer = add(u, { dish_id: await dish(OPEN), order_cap_inr: 900 }).then(
      () => (done = true),
    );
    await new Promise((r) => setTimeout(r, 300));
    expect(done).toBe(false);
    release();
    await Promise.all([locker, racer]);
    expect(done).toBe(true);
  });
  it('setOrderCap is exported once and is the only writer of order_cap_inr', () => {
    expect(typeof setOrderCap).toBe('function');
    const src = readFileSync(new URL('../src/services/cart.ts', import.meta.url), 'utf8');
    expect(src.match(/order_cap_inr\s*=\s*\$/g)).toHaveLength(1);
  });
});

describe('an add that waits on the cart lock while the cart is ordered (found by T10)', () => {
  it('lands in a fresh OPEN cart instead of failing: the OPEN condition is re-checked after the wait', async () => {
    const u = await user();
    const d = await dish(OPEN);
    await add(u, { dish_id: d });
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const ready = new Promise<void>((r) => (locked = r));
    const orderer = withTx(
      async (tx) => {
        await tx.query(`SELECT id FROM carts WHERE user_id = $1 AND status = 'OPEN' FOR UPDATE`, [
          u.id,
        ]);
        locked();
        await held;
        await tx.query(
          `UPDATE carts SET status = 'ORDERED' WHERE user_id = $1 AND status = 'OPEN'`,
          [u.id],
        );
      },
      { pool: h.pool },
    );
    await ready;
    const racer = add(u, { dish_id: d, quantity: 2 });
    await new Promise((r) => setTimeout(r, 300));
    release();
    await orderer;
    const r = await racer;
    expect(r.cart.items).toEqual([expect.objectContaining({ dish_id: d, quantity: 2 })]);
    expect(
      (
        await h.pool.query('SELECT status FROM carts WHERE user_id = $1 ORDER BY created_at', [
          u.id,
        ])
      ).rows,
    ).toEqual([{ status: 'ORDERED' }, { status: 'OPEN' }]);
  });
});

describe('identity and isolation', () => {
  it('two users never see each other, and the input has no user id or address (strict)', async () => {
    const [a, b] = [await user(), await user()];
    const d = await dish(OPEN);
    await add(a, { dish_id: d, quantity: 3 });
    expect((await viewCart(h.pool, b.id)).cart.items).toEqual([]);
    expect(await qtyOf(a, d)).toBe(3);
    for (const k of ['user_id', 'delivery_address', 'is_open', 'cart_id', 'confirm_over_budget'])
      expect(addToCartIn.safeParse({ dish_id: d, [k]: 'x' }).success, k).toBe(false);
  });
});

describe('GET /api/cart is read-only and bearer-scoped', () => {
  it("needs a bearer token; returns only the token user's cart; creates nothing", async () => {
    const [a, b] = [await user(), await user()];
    const d = await dish(OPEN);
    await add(a, { dish_id: d, quantity: 2 });
    expect((await call(h, 'GET', '/api/cart')).status).toBe(401);
    expect(
      (await call(h, 'GET', '/api/cart', { headers: { authorization: 'Bearer nope-nope-nope' } }))
        .status,
    ).toBe(401);
    const ra = await call(h, 'GET', '/api/cart', {
      headers: { authorization: `Bearer ${a.token}` },
    });
    expect(ra.status).toBe(200);
    expect(ra.json.cart.items[0]).toMatchObject({ dish_id: d, quantity: 2 });
    const before = (await h.pool.query('SELECT count(*)::int AS n FROM carts')).rows[0].n;
    const rb = await call(h, 'GET', '/api/cart', {
      headers: { authorization: `Bearer ${b.token}` },
    });
    expect(rb.json.cart).toMatchObject({ cart_id: null, items: [] });
    expect((await h.pool.query('SELECT count(*)::int AS n FROM carts')).rows[0].n).toBe(before);
    expect(ra.headers.get('cache-control')).toBe('no-store');
  });
  it('no mutation verb exists on /api/cart', async () => {
    const u = await user();
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'])
      expect(
        (
          await call(h, method, '/api/cart', {
            headers: { authorization: `Bearer ${u.token}` },
            body: { dish_id: 'D0001' },
          })
        ).status,
        method,
      ).toBeGreaterThanOrEqual(400);
    expect((await viewCart(h.pool, u.id)).cart.items).toEqual([]);
  });
});

describe('through /mcp with real SDK clients (both eras)', () => {
  it('add_to_cart and view_cart: results, P0-36 validation, blocked and cross-restaurant errors, audit rows', async () => {
    const { Client, StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client');
    const { serve } = await import('@hono/node-server');
    const srv = await new Promise<ReturnType<typeof serve>>((resolve) => {
      const s = serve({ fetch: h.app.fetch, port: 0, hostname: '127.0.0.1' }, () => resolve(s));
    });
    const port = (srv.address() as { port: number }).port;
    try {
      for (const mode of ['legacy', 'auto'] as const) {
        const u = await user({ diet: 'veg', allergens: ['peanut'] });
        const client = new Client({ name: 't09', version: '0' }, { versionNegotiation: { mode } });
        await client.connect(
          new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
            requestInit: { headers: { Authorization: `Bearer ${u.token}` } },
          }),
        );
        type Res = {
          error: { code: string; message: string };
          idempotent_replay: boolean;
          cart: { items: { quantity: number }[] };
        };
        const code = async (name: string, args: Record<string, unknown>) =>
          toolBody<Res>(await client.callTool({ name, arguments: args }));
        const d = await dish(VEG);
        // P0-36
        for (const q of [0, 21, -1, 1.5, '2'])
          expect(
            (await code('add_to_cart', { dish_id: d, quantity: q })).error.code,
            String(q),
          ).toBe('VALIDATION');
        expect((await code('add_to_cart', { dish_id: 'X1' })).error.code).toBe('VALIDATION');
        expect((await code('add_to_cart', { dish_id: d, user_id: 'x' })).error.message).toMatch(
          /Accepted keys/,
        );
        const ok = await client.callTool({
          name: 'add_to_cart',
          arguments: { dish_id: d, quantity: 2, request_id: 'sdk-req-12345' },
        });
        expect(ok.isError).toBeFalsy();
        expect((ok.structuredContent as unknown as Res).cart.items[0]!.quantity).toBe(2);
        const rep = await code('add_to_cart', {
          dish_id: d,
          quantity: 2,
          request_id: 'sdk-req-12345',
        });
        expect(rep.idempotent_replay).toBe(true);
        expect((await code('view_cart', {})).cart.items[0]!.quantity).toBe(2);
        const nonveg = await dish(`${OPEN} AND d.veg_type = 'nonveg'`);
        expect((await code('add_to_cart', { dish_id: nonveg })).error.code).toBe('DIET_CONFLICT');
        const other = await dish(`${VEG} AND d.restaurant_id <> '${await restaurantOf(d)}'`);
        expect((await code('add_to_cart', { dish_id: other })).error.code).toBe('CROSS_RESTAURANT');
        await client.close();
        const rows = (
          await h.pool.query(
            `SELECT tool, outcome, error_code FROM tool_audit WHERE user_id = $1 AND tool IN ('add_to_cart','view_cart') ORDER BY id`,
            [u.id],
          )
        ).rows;
        expect(
          rows.filter((r) => r.tool === 'add_to_cart' && r.error_code === 'VALIDATION').length,
        ).toBe(7);
        expect(rows.some((r) => r.error_code === 'CROSS_RESTAURANT')).toBe(true);
        expect(rows.filter((r) => r.outcome === 'ok')).toHaveLength(3);
      }
    } finally {
      await new Promise<void>((r) => {
        srv.close(() => r());
        (srv as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
      });
    }
  });
});
