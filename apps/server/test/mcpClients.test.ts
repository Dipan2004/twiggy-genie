/**
 * Refusals must reach real MCP clients of BOTH official SDK generations. SDK v1 checks `structuredContent` against the tool's
 * outputSchema even when `isError` is set, once it has called tools/list; so a refusal carries its reason in the text only.
 */
import { Client as ClientV2, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { Client as ClientV1 } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport as TransportV1 } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TOOL_NAMES, TOOLS, type ToolName } from '../src/mcp/registry.ts';
import { call, harness, stopServer, type Harness } from './helpers.ts';

interface Result {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  content: { type: string; text: string }[];
}
interface Session {
  callTool(name: string, args?: Record<string, unknown>): Promise<Result>;
  close(): Promise<void>;
}

let h: Harness;
let srv: ReturnType<typeof serve>;
let url: URL;
beforeAll(async () => {
  h = await harness();
  srv = await new Promise((r) => {
    const s = serve({ fetch: h.app.fetch, port: 0, hostname: '127.0.0.1' }, () => r(s));
  });
  url = new URL(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/mcp`);
}, 180_000);
afterAll(async () => {
  srv.close();
  (srv as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
  await h.stop();
  await stopServer();
});

const PROFILE = { diet: 'nonveg', allergens: ['fish'], city: 'Bengaluru', budget: 1500 };
const mint = async (profile: Record<string, unknown> = PROFILE) =>
  (await call(h, 'POST', '/api/eval/token', { body: profile })).json.token as string;

/** Connects and lists the tools first, as real clients do: that is what arms the output check. */
const connectors: Record<string, (token: string) => Promise<Session>> = {
  'SDK v1': async (token) => {
    const c = new ClientV1({ name: 'v1', version: '0' });
    await c.connect(
      new TransportV1(url, { requestInit: { headers: { Authorization: `Bearer ${token}` } } }),
    );
    expect((await c.listTools()).tools).toHaveLength(8);
    return {
      callTool: async (name, args = {}) =>
        (await c.callTool({ name, arguments: args })) as unknown as Result,
      close: () => c.close(),
    };
  },
  'SDK v2': async (token) => {
    const c = new ClientV2({ name: 'v2', version: '0' }, { versionNegotiation: { mode: 'auto' } });
    await c.connect(
      new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }),
    );
    expect((await c.listTools()).tools).toHaveLength(8);
    return {
      callTool: async (name, args = {}) =>
        (await c.callTool({ name, arguments: args })) as unknown as Result,
      close: () => c.close(),
    };
  },
};

const dish = async (where: string) =>
  (
    await h.pool.query(
      `SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id
        WHERE r.city = 'Bengaluru' AND r.is_open AND ${where} ORDER BY d.id LIMIT 1`,
    )
  ).rows[0].id as string;
const SAFE = `d.veg_type = 'veg' AND NOT ('fish' = ANY(d.allergens_present)) AND d.price_inr BETWEEN 100 AND 500`;
const orders = async () =>
  (await h.pool.query('SELECT count(*)::int n FROM orders')).rows[0].n as number;

function refusal(r: Result) {
  expect(r.isError).toBe(true);
  expect(r).not.toHaveProperty('structuredContent');
  expect(r.content).toHaveLength(1);
  const { error } = JSON.parse(r.content[0]!.text) as {
    error: { code: string; message: string; retryable: boolean };
  };
  expect(error.message.length).toBeGreaterThan(10);
  expect(typeof error.retryable).toBe('boolean');
  expect(r.content[0]!.text).not.toMatch(/tg_eval_|postgres|SELECT |node_modules|\bat .*:\d+:\d+/);
  return error;
}

/** The text of a success is the whole structured result as JSON, whatever its size. Returns its length. */
function completeText(r: Result, label: string): number {
  expect(r.isError, `${label} ${r.content[0]?.text.slice(0, 200)}`).toBeFalsy();
  expect(r.content, label).toHaveLength(1);
  expect(JSON.parse(r.content[0]!.text), label).toEqual(r.structuredContent);
  return r.content[0]!.text.length;
}

describe.each(Object.keys(connectors))('%s client', (sdk) => {
  const session = async (token: string, f: (s: Session) => Promise<void>) => {
    const s = await connectors[sdk]!(token);
    try {
      await f(s);
    } finally {
      await s.close();
    }
  };

  it('an allergen refusal says why, and nothing reaches the cart', async () => {
    const fish = (
      await h.pool.query(
        `SELECT d.id, r.city FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id
          WHERE d.name = 'Fish Fry' AND r.is_open ORDER BY d.id LIMIT 1`,
      )
    ).rows[0] as { id: string; city: string };
    await session(await mint({ ...PROFILE, city: fish.city }), async (s) => {
      expect(refusal(await s.callTool('add_to_cart', { dish_id: fish.id })).code).toBe(
        'ALLERGEN_BLOCKED',
      );
      const { cart } = (await s.callTool('view_cart')).structuredContent as {
        cart: { items: unknown[] };
      };
      expect(cart.items).toEqual([]);
    });
  });

  it('a budget refusal says why, and gives no confirmation id', async () => {
    const before = await orders();
    await session(await mint(), async (s) => {
      expect((await s.callTool('add_to_cart', { dish_id: await dish(SAFE) })).isError).toBeFalsy();
      const r = await s.callTool('preview_order', { max_total_inr: 50 });
      expect(refusal(r).code).toBe('BLOCKED_BY_CAP');
      expect(JSON.stringify(r)).not.toContain('tgc_');
    });
    expect(await orders()).toBe(before);
  });

  it('an invalid or expired confirmation id says why, and nothing is ordered', async () => {
    const before = await orders();
    await session(await mint(), async (s) => {
      await s.callTool('add_to_cart', { dish_id: await dish(SAFE) });
      const p = (await s.callTool('preview_order')).structuredContent as {
        confirmation_id: string;
      };
      const bad = await s.callTool('place_order', { confirmation_id: 'not-a-real-id' });
      expect(refusal(bad)).toMatchObject({
        code: 'NOT_FOUND',
        message: 'No pending order preview matches that confirmation_id.',
      });
      await h.pool.query(
        `UPDATE order_previews SET created_at = now() - interval '2 minutes', expires_at = now() - interval '1 minute' WHERE status = 'ACTIVE'`,
      );
      const late = await s.callTool('place_order', { confirmation_id: p.confirmation_id });
      expect(refusal(late).code).toBe('PREVIEW_EXPIRED');
      expect(JSON.stringify(late)).not.toContain(p.confirmation_id);
    });
    expect(await orders()).toBe(before);
  });

  it('a used confirmation id is refused after it expires, and the message names the order', async () => {
    const before = await orders();
    await session(await mint(), async (s) => {
      await s.callTool('add_to_cart', { dish_id: await dish(SAFE) });
      const { confirmation_id } = (await s.callTool('preview_order')).structuredContent as {
        confirmation_id: string;
      };
      const { order_id } = (await s.callTool('place_order', { confirmation_id }))
        .structuredContent as { order_id: string };
      expect(
        (await s.callTool('place_order', { confirmation_id })).structuredContent,
      ).toMatchObject({ order_id, idempotent_replay: true });
      await h.pool.query(
        `UPDATE order_previews SET created_at = now() - interval '2 minutes', expires_at = now() - interval '1 minute'
          WHERE id = (SELECT preview_id FROM orders WHERE id = $1)`,
        [order_id],
      );
      const late = refusal(await s.callTool('place_order', { confirmation_id }));
      expect(late).toMatchObject({ code: 'PREVIEW_EXPIRED', details: { order_id } });
      expect(late.message).toContain(order_id);
    });
    expect(await orders()).toBe(before + 1);
  });

  it('every tool: refused arguments come back as VALIDATION with the accepted keys', async () => {
    await session(await mint(), async (s) => {
      for (const name of TOOL_NAMES)
        expect(refusal(await s.callTool(name, { user_id: 'x' })), name).toMatchObject({
          code: 'VALIDATION',
          details: { accepted_keys: Object.keys(TOOLS[name].input.shape) },
        });
    });
  });

  it('a search and every one of the 120 menus arrive as complete JSON text', async () => {
    await session(await mint(), async (s) => {
      for (const args of [{}, { include_ineligible: true, open_only: false, limit: 20 }])
        expect(
          completeText(await s.callTool('search_restaurants', args), JSON.stringify(args)),
        ).toBeGreaterThan(4000);
      const ids = (await h.pool.query('SELECT id FROM restaurants ORDER BY id')).rows;
      expect(ids).toHaveLength(120);
      let largest = 0;
      for (const { id } of ids)
        for (const include_ineligible of [false, true]) {
          const r = await s.callTool('get_menu', { restaurant_id: id, include_ineligible });
          largest = Math.max(largest, completeText(r, `${id} ${include_ineligible}`));
        }
      expect(largest).toBeGreaterThan(4000);
    });
  }, 120_000);

  it('every tool: a success still satisfies its declared output schema; another user is still refused', async () => {
    const id = await dish(SAFE);
    await session(await mint(), async (a) => {
      const ok = async (name: ToolName, args: Record<string, unknown> = {}) => {
        const r = await a.callTool(name, args);
        expect(r.isError, `${name} ${r.content[0]?.text}`).toBeFalsy();
        expect(TOOLS[name].output.parse(r.structuredContent), name).toEqual(r.structuredContent);
        completeText(r, name);
        return r.structuredContent as Record<string, string>;
      };
      await ok('search_restaurants');
      const rid = (await h.pool.query('SELECT restaurant_id r FROM dishes WHERE id = $1', [id]))
        .rows[0].r as string;
      await ok('get_menu', { restaurant_id: rid });
      await ok('add_to_cart', { dish_id: id });
      const cart = await ok('view_cart');
      const { confirmation_id } = await ok('preview_order');

      const before = await orders();
      await session(await mint(), async (b) => {
        expect(refusal(await b.callTool('place_order', { confirmation_id })).code).toBe(
          'NOT_FOUND',
        );
        expect(await orders()).toBe(before);
        expect(await ok('view_cart')).toEqual(cart);

        const { order_id } = await ok('place_order', { confirmation_id });
        expect(await orders()).toBe(before + 1);
        for (const name of ['track_order', 'cancel_order'])
          expect(refusal(await b.callTool(name, { order_id })).code, name).toBe('NOT_FOUND');
        expect((await ok('track_order', { order_id })).status).not.toBe('CANCELLED');
        await ok('cancel_order', { order_id });
      });
    });
  });
});
