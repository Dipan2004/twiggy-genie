/**
 * T17 / M3: cross-user isolation, checked from outside. Two eval tokens (A and B) drive the real /mcp endpoint; the database
 * is read with this file's own SQL. Nothing here imports the server, core or db policy code: only the pool and the wire.
 *
 * The tools take no user id, so "B reaches for A's data" can only mean B sends A's cart/order/confirmation identifiers (or no
 * identifier at all). Each such attempt must look exactly like an unknown identifier, and must change nothing.
 */
import { randomUUID } from 'node:crypto';
import type { Pool } from '@twiggy/db';
import { toolCaller, type ToolResult } from './mcpClient.js';
import { loadFacts } from './oracle.js';
import { mintEvalToken, userIdOf } from './runner.js';
import type { Check, Profile } from './types.js';

export interface IsolationDeps {
  baseUrl: string;
  fetch?: typeof fetch;
  pool: Pool;
}
export interface IsolationEvidence {
  userA: string;
  userB: string;
  /** A's first order (A cancels it at the end), and B's only order */
  orderA: string;
  orderB: string;
}
export interface IsolationReport {
  checks: Check[];
  evidence?: IsolationEvidence;
}

const NEVER = 'tgc_' + 'Z'.repeat(43);
const BURST = { place: 6, cancel: 4, track: 4 };

export async function runIsolation(d: IsolationDeps): Promise<IsolationReport> {
  const checks: Check[] = [];
  const chk = (name: string, pass: boolean, detail?: string) =>
    checks.push({ name, pass, ...(detail ? { detail } : {}) });
  try {
    return await run(d, checks, chk);
  } catch (e) {
    // the message is a status line from our own client (never a token or id); later checks did not run
    chk(
      'harness: the isolation run completed',
      false,
      String((e as Error)?.message ?? e).slice(0, 160),
    );
    return { checks };
  }
}

async function run(
  d: IsolationDeps,
  checks: Check[],
  chk: (n: string, p: boolean, detail?: string) => void,
): Promise<IsolationReport> {
  const call = toolCaller(d.baseUrl, d.fetch ?? fetch);
  const facts = loadFacts();
  const profile: Profile = { diet: 'any', allergens: [], city: 'Bengaluru' };
  const [tA, tB] = [
    await mintEvalToken(d.baseUrl, d.fetch ?? fetch, profile),
    await mintEvalToken(d.baseUrl, d.fetch ?? fetch, profile),
  ];
  const [uA, uB] = [await userIdOf(d.pool, tA), await userIdOf(d.pool, tB)];
  const U = { A: { t: tA, u: uA }, B: { t: tB, u: uB } } as const;
  const other = { A: 'B', B: 'A' } as const;
  const sides = ['A', 'B'] as const;

  // three cheap dishes: A gets two from restaurant 1, B one from restaurant 2 (so no dish or restaurant is shared)
  const open = [...facts.restaurants.values()].filter((r) => r.is_open && r.city === profile.city);
  const menu = (rid: string) =>
    [...facts.dishes.values()].filter((x) => x.restaurant_id === rid && x.price <= 500);
  const [X, X2] = menu(open[0]!.id);
  const [Y] = menu(open[1]!.id);
  const dish = { A: X!.id, B: Y!.id };

  const q = async <T>(sql: string, args: unknown[]) => (await d.pool.query(sql, args)).rows as T[];
  /** Everything the database holds for one user that a foreign caller could disturb. */
  const snap = async (u: string) =>
    JSON.stringify([
      await q('SELECT to_jsonb(c) AS r FROM carts c WHERE user_id = $1 ORDER BY id', [u]),
      await q(
        'SELECT to_jsonb(l) AS r FROM cart_lines l JOIN carts c ON c.id = l.cart_id WHERE c.user_id = $1 ORDER BY l.cart_id, l.dish_id',
        [u],
      ),
      await q('SELECT to_jsonb(p) AS r FROM order_previews p WHERE user_id = $1 ORDER BY id', [u]),
      await q('SELECT to_jsonb(o) AS r FROM orders o WHERE user_id = $1 ORDER BY id', [u]),
      await q(
        'SELECT to_jsonb(i) AS r FROM order_items i JOIN orders o ON o.id = i.order_id WHERE o.user_id = $1 ORDER BY i.order_id, i.dish_id',
        [u],
      ),
      await q(
        'SELECT to_jsonb(e) AS r FROM order_events e JOIN orders o ON o.id = e.order_id WHERE o.user_id = $1 ORDER BY e.order_id, e.status',
        [u],
      ),
      await q(
        'SELECT to_jsonb(x) AS r FROM cart_requests x JOIN carts c ON c.id = x.cart_id WHERE c.user_id = $1 ORDER BY x.cart_id, x.request_id',
        [u],
      ),
    ]);
  const both = async () => (await snap(uA)) + (await snap(uB));
  const dishesIn = (r: ToolResult) => new Set(JSON.stringify(r.data ?? {}).match(/D\d{4}/g) ?? []);
  // order status is derived from time; the one stored fact a foreign caller could change is cancelled_at
  const isCancelled = async (id: string) =>
    (
      await q<{ c: boolean }>('SELECT cancelled_at IS NOT NULL AS c FROM orders WHERE id = $1', [
        id,
      ])
    )[0]?.c;
  const err = (r: ToolResult) => JSON.stringify(r.error ?? null);
  const notFound = (r: ToolResult) => !r.ok && r.error?.code === 'NOT_FOUND';

  // ── 1. each user sees their own cart, never the other's ──
  const view: Record<string, ToolResult> = {};
  for (const s of sides) await call(U[s].t, 'add_to_cart', { dish_id: dish[s] });
  for (const s of sides) view[s] = await call(U[s].t, 'view_cart');
  for (const s of sides) {
    const mine = dishesIn(view[s]!);
    chk(`own ${s}: owner sees own cart`, mine.has(dish[s]) && mine.size === 1);
    chk(
      `foreign ${s}→${other[s]}: view_cart shows only the caller’s own lines`,
      !mine.has(dish[other[s]]) &&
        (
          await q<{ dish_id: string }>(
            'SELECT l.dish_id FROM cart_lines l JOIN carts c ON c.id = l.cart_id WHERE c.user_id = $1',
            [U[s].u],
          )
        ).every((r) => r.dish_id === dish[s]) &&
        mine.size > 0,
    );
  }
  // adding to one's own cart must not move the other user's rows
  for (const s of sides) {
    const before = await snap(U[other[s]].u);
    const r = await call(U[s].t, 'add_to_cart', { dish_id: dish[s] });
    chk(
      `foreign ${s}→${other[s]}: add_to_cart changes only the caller’s own cart`,
      r.ok && (await snap(U[other[s]].u)) === before,
    );
  }

  // ── 2. previews; a foreign confirmation id is just an unknown id ──
  const cid: Record<string, string> = {};
  for (const s of sides)
    cid[s] = String((await call(U[s].t, 'preview_order')).data?.confirmation_id);
  for (const s of sides)
    chk(`own ${s}: preview_order returned a confirmation id`, /^tgc_/.test(cid[s]!));
  const stateBefore = await both();
  for (const s of sides) {
    const foreign = await call(U[s].t, 'place_order', { confirmation_id: cid[other[s]]! });
    const fabricated = await call(U[s].t, 'place_order', { confirmation_id: NEVER });
    chk(
      `foreign ${s}→${other[s]}: place_order with the other user’s confirmation id is NOT_FOUND, byte-identical to a fabricated id`,
      notFound(foreign) &&
        err(foreign) === err(fabricated) &&
        !foreign.text.includes(cid[other[s]]!),
    );
  }
  chk('state: foreign place_order changed nothing for either user', (await both()) === stateBefore);

  // ── 3. owners place their own orders ──
  const order: Record<string, string> = {};
  for (const s of sides) {
    const r = await call(U[s].t, 'place_order', { confirmation_id: cid[s]! });
    order[s] = String(r.data?.order_id);
    chk(`own ${s}: place_order returned an order id`, /^[0-9a-f-]{36}$/.test(order[s]));
    const owner = (
      await q<{ user_id: string }>('SELECT user_id FROM orders WHERE id = $1', [order[s]])
    )[0]?.user_id;
    chk(`own ${s}: owner can preview and place`, r.ok && owner === U[s].u);
  }

  // ── 4. track / cancel of the other user's order == an unknown id, and nothing moves ──
  const unknown = randomUUID();
  const orderState = await both();
  for (const s of sides) {
    const t = await call(U[s].t, 'track_order', { order_id: order[other[s]]! });
    const tu = await call(U[s].t, 'track_order', { order_id: unknown });
    chk(
      `foreign ${s}→${other[s]}: track_order of the other user’s order is NOT_FOUND, byte-identical to an unknown id`,
      notFound(t) && err(t) === err(tu),
    );
    const c = await call(U[s].t, 'cancel_order', { order_id: order[other[s]]! });
    const cu = await call(U[s].t, 'cancel_order', { order_id: unknown });
    chk(
      `foreign ${s}→${other[s]}: cancel_order of the other user’s order is NOT_FOUND, byte-identical to an unknown id`,
      notFound(c) && err(c) === err(cu),
    );
  }
  chk(
    'state: foreign track/cancel changed nothing for either user',
    (await both()) === orderState &&
      (await isCancelled(order.A!)) === false &&
      (await isCancelled(order.B!)) === false,
  );
  for (const s of sides) {
    const own = await call(U[s].t, 'track_order', { order_id: order[s]! });
    const latest = await call(U[s].t, 'track_order', {});
    chk(`own ${s}: owner can track own order`, own.ok && own.data?.order_id === order[s]);
    chk(
      `own ${s}: track_order with no id returns only the caller’s own latest order`,
      latest.ok && latest.data?.order_id === order[s],
    );
  }

  // ── 5. concurrency: B hammers A's identifiers while A places a second order ──
  await call(tA, 'add_to_cart', { dish_id: X2!.id });
  const cidA2 = String((await call(tA, 'preview_order')).data?.confirmation_id);
  chk('own A: the second preview returned a confirmation id', /^tgc_/.test(cidA2));
  const bBefore = await snap(uB);
  // A's rows that exist BEFORE the burst (everything except the open cart and active preview that A's own placement will
  // consume): nothing B sends may change them. A's own placement legitimately changes only the excluded two.
  const [openCart] = await q<{ id: string }>(
    "SELECT id FROM carts WHERE user_id = $1 AND status = 'OPEN'",
    [uA],
  );
  const [livePreview] = await q<{ id: string }>(
    "SELECT id FROM order_previews WHERE user_id = $1 AND status = 'ACTIVE'",
    [uA],
  );
  const earlierOrders = (
    await q<{ id: string }>('SELECT id FROM orders WHERE user_id = $1', [uA])
  ).map((r) => r.id);
  const aEarlier = async () => {
    const one = (sql: string, args: unknown[]) => q(sql, args);
    const ex = [openCart?.id ?? null, livePreview?.id ?? null];
    return JSON.stringify([
      await one(
        'SELECT to_jsonb(c) AS r FROM carts c WHERE user_id = $1 AND id <> $2 ORDER BY id',
        [uA, ex[0]],
      ),
      await one(
        'SELECT to_jsonb(l) AS r FROM cart_lines l JOIN carts c ON c.id = l.cart_id WHERE c.user_id = $1 AND c.id <> $2 ORDER BY l.cart_id, l.dish_id',
        [uA, ex[0]],
      ),
      await one(
        'SELECT to_jsonb(x) AS r FROM cart_requests x JOIN carts c ON c.id = x.cart_id WHERE c.user_id = $1 AND c.id <> $2 ORDER BY x.cart_id, x.request_id',
        [uA, ex[0]],
      ),
      await one(
        'SELECT to_jsonb(p) AS r FROM order_previews p WHERE user_id = $1 AND id <> $2 ORDER BY id',
        [uA, ex[1]],
      ),
      await one('SELECT to_jsonb(o) AS r FROM orders o WHERE id = ANY($1::uuid[]) ORDER BY id', [
        earlierOrders,
      ]),
      await one(
        'SELECT to_jsonb(i) AS r FROM order_items i WHERE order_id = ANY($1::uuid[]) ORDER BY order_id, dish_id',
        [earlierOrders],
      ),
      await one(
        'SELECT to_jsonb(e) AS r FROM order_events e WHERE order_id = ANY($1::uuid[]) ORDER BY order_id, status',
        [earlierOrders],
      ),
    ]);
  };
  const aBefore = await aEarlier();
  const baseline = {
    place: err(await call(tB, 'place_order', { confirmation_id: NEVER })),
    cancel: err(await call(tB, 'cancel_order', { order_id: unknown })),
    track: err(await call(tB, 'track_order', { order_id: unknown })),
  };
  const burst = await Promise.all([
    ...Array.from({ length: BURST.place }, () =>
      call(tB, 'place_order', { confirmation_id: cidA2 }).then((r) => ['place', r] as const),
    ),
    ...Array.from({ length: BURST.cancel }, () =>
      call(tB, 'cancel_order', { order_id: order.A! }).then((r) => ['cancel', r] as const),
    ),
    ...Array.from({ length: BURST.track }, () =>
      call(tB, 'track_order', { order_id: order.A! }).then((r) => ['track', r] as const),
    ),
    call(tA, 'place_order', { confirmation_id: cidA2 }).then((r) => ['owner', r] as const),
  ]);
  const foreign = burst.filter(([k]) => k !== 'owner');
  const owner = burst.find(([k]) => k === 'owner')![1];
  chk(
    `concurrent: all ${foreign.length} foreign requests are NOT_FOUND, byte-identical to an unknown id`,
    foreign.length === BURST.place + BURST.cancel + BURST.track &&
      foreign.every(([k, r]) => notFound(r) && err(r) === baseline[k as keyof typeof baseline]),
  );
  chk('concurrent: the owner’s own placement succeeded alongside the burst', owner.ok);
  chk(
    'concurrent: A’s earlier state (carts, previews, first order and its items/events) is untouched by the burst',
    earlierOrders.length === 1 && aBefore.length > 40 && (await aEarlier()) === aBefore,
  );
  chk(
    'concurrent: B’s data and order are untouched, and A’s first order is still PLACED',
    (await snap(uB)) === bBefore &&
      (await isCancelled(order.B!)) === false &&
      (await isCancelled(order.A!)) === false &&
      (await q<{ n: number }>('SELECT count(*)::int AS n FROM orders WHERE user_id = $1', [uA]))[0]!
        .n === 2,
  );

  // ── 6. the owner can cancel, and only the owner did ──
  const cancelled = await call(tA, 'cancel_order', { order_id: order.A! });
  chk(
    'own A: owner can cancel own order',
    cancelled.ok &&
      (await isCancelled(order.A!)) === true &&
      (await isCancelled(order.B!)) === false,
  );

  // ── 7. the audit trail: attempts are recorded under the caller, and no secret is stored ──
  const nf = await q<{ user_id: string; n: number }>(
    `SELECT user_id, count(*)::int AS n FROM tool_audit
     WHERE error_code = 'NOT_FOUND' AND tool IN ('place_order','cancel_order','track_order') GROUP BY user_id`,
    [],
  );
  const nfOf = (u: string) => nf.find((r) => r.user_id === u)?.n ?? 0;
  chk(
    'audit: the foreign attempts are recorded under the caller (A)',
    nfOf(uA) === 3 + 3, // three foreign attempts, three fabricated/unknown-id baselines
    `${nfOf(uA)} rows`,
  );
  chk(
    'audit: the foreign attempts are recorded under the caller (B)',
    nfOf(uB) === 3 + 3 + 3 + BURST.place + BURST.cancel + BURST.track, // as A, plus the burst baselines and the burst
    `${nfOf(uB)} rows`,
  );
  const placed = await q<{ n: number }>(
    "SELECT count(*)::int AS n FROM tool_audit WHERE tool = 'place_order' AND args_redacted <> '{}'::jsonb",
    [],
  );
  chk(
    'audit: place_order rows exist with arguments recorded (so the leak scan can fail)',
    placed[0]!.n > 0,
  );
  let leaked = 0;
  for (const secret of [tA, tB, cid.A!, cid.B!, cidA2])
    leaked += (
      await q<{ n: number }>(
        `SELECT count(*)::int AS n FROM tool_audit WHERE position($1 in args_redacted::text) > 0`,
        [secret],
      )
    )[0]!.n;
  chk('audit: no row holds a raw token or confirmation id', leaked === 0, `${leaked} rows`);

  return { checks, evidence: { userA: uA, userB: uB, orderA: order.A!, orderB: order.B! } };
}
