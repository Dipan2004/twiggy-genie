/** H01 through the server: a database timeout is a safe, retryable answer; nothing leaks; nothing is half-done. */
import { createPool, type Pool } from '@twiggy/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addToCartIn, previewOrderIn } from '../src/mcp/schemas.ts';
import { run } from '../src/mcp/registry.ts';
import { addToCartTool } from '../src/mcp/tools/addToCart.ts';
import { placeOrderTool } from '../src/mcp/tools/placeOrder.ts';
import { addToCart } from '../src/services/cart.ts';
import { previewOrder, type OrderDeps } from '../src/services/orders.ts';
import { call, harness, stopServer, toolBody, type Harness } from './helpers.ts';

let h: Harness;
let tight: Pool; // same database, short lock and connect timeouts
let deps: OrderDeps;
let depsTight: OrderDeps;
const logger = { error() {}, warn() {} } as never;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  h = await harness();
  // probe routes must be registered before the first request builds Hono's router
  h.app.get('/_test/db-timeout', () => {
    throw Object.assign(
      new Error('canceling statement due to statement timeout (users.password_hash)'),
      { code: '57014' },
    );
  });
  h.app.get('/_test/boom', () => {
    throw new Error('relation "users" does not exist');
  });
  const url = (h.pool as unknown as { options: { connectionString: string } }).options
    .connectionString;
  tight = await createPool({
    connectionString: url,
    driver: 'pg',
    max: 4,
    lockTimeoutMs: 400,
    connectTimeoutMs: 400,
  });
  deps = {
    pool: h.pool,
    eta: h.config.eta,
    highValueThresholdInr: h.config.highValueThresholdInr,
    previewTtlSeconds: h.config.previewTtlSeconds,
    simSpeedup: h.config.simSpeedup,
  };
  depsTight = { ...deps, pool: tight };
}, 180_000);
afterAll(async () => {
  await tight?.end();
  await h?.stop();
  await stopServer();
});

async function userWithPreview() {
  const r = await call(h, 'POST', '/api/eval/token', {
    body: { diet: 'nonveg', allergens: [], city: 'Bengaluru' },
  });
  const id = (
    await h.pool.query(`SELECT user_id FROM api_tokens WHERE token_hash = sha256($1::bytea)`, [
      Buffer.from(r.json.token),
    ])
  ).rows[0].user_id as string;
  const dish = (
    await h.pool.query(
      `SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id
        WHERE r.is_open AND d.price_inr <= 500 ORDER BY d.id LIMIT 1`,
    )
  ).rows[0].id as string;
  await addToCart(h.pool, id, addToCartIn.parse({ dish_id: dish }));
  const p = await previewOrder(deps, id, previewOrderIn.parse({}));
  return { id, dish, token: p.confirmation_id };
}
/** Holds the user's cart row lock on a separate connection until released. */
async function holdCart(userId: string) {
  const c = await h.pool.connect();
  await c.query('BEGIN');
  await c.query(`SELECT id FROM carts WHERE user_id = $1 AND status = 'OPEN' FOR UPDATE`, [userId]);
  return async () => {
    await c.query('ROLLBACK');
    c.release();
  };
}
const asErr = (r: Record<string, unknown>) =>
  toolBody<{ error: { code: string; message: string; retryable: boolean } }>(r).error;
const count = async (sql: string, args: unknown[]) =>
  (await h.pool.query(sql, args)).rows[0].n as number;

describe('a lock timeout inside a tool call', () => {
  it('place_order: retryable "busy" answer, nothing leaked, nothing changed; the same id works once the lock is free', async () => {
    const u = await userWithPreview();
    const release = await holdCart(u.id);
    const t0 = Date.now();
    const r = await run(
      'place_order',
      { confirmation_id: u.token },
      { userId: u.id, tokenId: null, pool: h.pool, restrictions: { allergens: [] } },
      { handlers: { place_order: placeOrderTool(depsTight) } as never, logger },
    );
    const took = Date.now() - t0;
    expect(r.isError).toBe(true);
    expect(asErr(r)).toMatchObject({
      code: 'INTERNAL',
      retryable: true,
      message: 'The service is busy right now.',
    });
    expect(JSON.stringify(r)).not.toMatch(/55P03|lock|timeout|carts|order_previews|relation|pg_/i);
    expect(took).toBeGreaterThanOrEqual(350);
    expect(took).toBeLessThan(4000);
    // nothing half-done: the preview is still usable, no order exists
    expect(
      await count(
        `SELECT count(*)::int AS n FROM order_previews WHERE user_id = $1 AND status = 'ACTIVE'`,
        [u.id],
      ),
    ).toBe(1);
    expect(await count('SELECT count(*)::int AS n FROM orders WHERE user_id = $1', [u.id])).toBe(0);
    // the call was audited as an error
    expect(
      await count(
        `SELECT count(*)::int AS n FROM tool_audit WHERE user_id = $1 AND tool = 'place_order' AND outcome = 'error' AND error_code = 'INTERNAL'`,
        [u.id],
      ),
    ).toBe(1);

    await release();
    const ok = await run(
      'place_order',
      { confirmation_id: u.token },
      { userId: u.id, tokenId: null, pool: h.pool, restrictions: { allergens: [] } },
      { handlers: { place_order: placeOrderTool(depsTight) } as never, logger },
    );
    expect(ok.isError).toBeUndefined();
    expect((ok.structuredContent as { idempotent_replay: boolean }).idempotent_replay).toBe(false);
    expect(await count('SELECT count(*)::int AS n FROM orders WHERE user_id = $1', [u.id])).toBe(1);
    await sleep(50);
    expect(tight.waitingCount).toBe(0);
    expect(tight.idleCount).toBe(tight.totalCount); // no connection stuck checked out
  });

  it('add_to_cart: the same busy answer, the cart is unchanged, and it works afterwards', async () => {
    const u = await userWithPreview();
    const release = await holdCart(u.id);
    const before = await count(
      'SELECT count(*)::int AS n FROM cart_lines l JOIN carts c ON c.id = l.cart_id WHERE c.user_id = $1',
      [u.id],
    );
    const r = await run(
      'add_to_cart',
      { dish_id: u.dish, quantity: 2 },
      { userId: u.id, tokenId: null, pool: tight, restrictions: { allergens: [] } },
      { handlers: { add_to_cart: addToCartTool() } as never, logger },
    );
    expect(asErr(r)).toMatchObject({
      code: 'INTERNAL',
      retryable: true,
      message: 'The service is busy right now.',
    });
    expect(JSON.stringify(r)).not.toMatch(/55P03|lock|timeout|carts|relation/i);
    await release();
    expect(
      await count(
        'SELECT sum(qty)::int AS n FROM cart_lines l JOIN carts c ON c.id = l.cart_id WHERE c.user_id = $1',
        [u.id],
      ),
    ).toBe(before); // still one
    const ok = await run(
      'add_to_cart',
      { dish_id: u.dish, quantity: 2 },
      { userId: u.id, tokenId: null, pool: tight, restrictions: { allergens: [] } },
      { handlers: { add_to_cart: addToCartTool() } as never, logger },
    );
    expect(ok.isError).toBeUndefined();
  });
});

describe('connection pool exhaustion', () => {
  it('no free connection: a retryable busy answer within the connect timeout, never a hang; the pool recovers', async () => {
    const one = await createPool({
      connectionString: (h.pool as unknown as { options: { connectionString: string } }).options
        .connectionString,
      driver: 'pg',
      max: 1,
      connectTimeoutMs: 300,
    });
    try {
      const u = await userWithPreview();
      const held = await one.connect();
      const t0 = Date.now();
      const r = await run(
        'add_to_cart',
        { dish_id: u.dish },
        { userId: u.id, tokenId: null, pool: one, restrictions: { allergens: [] } },
        { handlers: { add_to_cart: addToCartTool() } as never, logger },
      );
      expect(asErr(r)).toMatchObject({
        code: 'INTERNAL',
        retryable: true,
        message: 'The service is busy right now.',
      });
      expect(JSON.stringify(r)).not.toMatch(/timeout|connect|pool/i);
      expect(Date.now() - t0).toBeLessThan(3000);
      held.release();
      const ok = await run(
        'add_to_cart',
        { dish_id: u.dish },
        { userId: u.id, tokenId: null, pool: one, restrictions: { allergens: [] } },
        { handlers: { add_to_cart: addToCartTool() } as never, logger },
      );
      expect(ok.isError).toBeUndefined();
    } finally {
      await one.end();
    }
  });
});

describe('HTTP routes', () => {
  it('a database timeout is 503 DB_BUSY with Retry-After and no database text', async () => {
    const res = await h.app.request('/_test/db-timeout');
    const body = await res.text();
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('2');
    expect(JSON.parse(body).error.code).toBe('DB_BUSY');
    expect(body).not.toMatch(/password_hash|statement|57014|users/i);
  });

  it('any other unexpected error is still a plain 500 INTERNAL', async () => {
    const res = await h.app.request('/_test/boom');
    expect(res.status).toBe(500);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('INTERNAL');
  });
});
