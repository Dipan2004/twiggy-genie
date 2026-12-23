/** Extended rows of P0-TESTS.md section A and G: cookie plane, eras, statelessness, origin. */
import { describe, expect, it } from 'vitest';
import { baseUrl2, HAS_URL2 } from '../helpers/env.ts';
import { http } from '../helpers/http.ts';
import { message, ok, rpc, rpcRaw } from '../helpers/mcp.ts';
import { mint } from '../helpers/users.ts';
import { openDish } from '../helpers/data.ts';

describe('@extended A. contract', () => {
  it('P0-06 an MCP token on the cookie-only profile routes is refused', async () => {
    const t = await mint();
    const auth = { authorization: `Bearer ${t}` };
    expect([401, 403]).toContain((await http('GET', '/api/profile', { headers: auth })).status);
    for (const body of [
      { budget_inr: 99999 },
      { delivery_address: 'elsewhere' },
      { diet: 'nonveg' },
    ])
      expect([401, 403], JSON.stringify(body)).toContain(
        (await http('PUT', '/api/profile', { body, headers: { ...auth, 'x-csrf-token': 'x' } }))
          .status,
      );
  });

  it('P0-08b a modern-era request (server/discover, version header, _meta) works or is a documented clean error', async () => {
    const t = await mint();
    const MODERN = '2026-07-28';
    const h = { 'mcp-protocol-version': MODERN };
    for (const [method, params] of [
      ['server/discover', {}],
      ['tools/list', { _meta: { 'io.modelcontextprotocol/protocolVersion': MODERN } }],
    ] as const) {
      const r = await rpcRaw(t, { jsonrpc: '2.0', id: 1, method, params }, h);
      expect(r.status, method).toBeLessThan(500);
      const m = message(r);
      expect(
        m && (m.result !== undefined || m.error !== undefined),
        `${method}: a JSON-RPC answer`,
      ).toBe(true);
      if (m.error)
        expect(typeof m.error.message, `${method}: a documented clean error`).toBe('string');
    }
  });

  it.skipIf(!HAS_URL2)(
    'P0-08c requests alternated across two server instances both work (no per-instance state)',
    async () => {
      const [a, b] = [undefined, baseUrl2()];
      const t = await mint();
      const d = openDish();
      const call = (base: string | undefined, name: string, args = {}) =>
        rpc(t, 'tools/call', { name, arguments: args }, {}, base).then(
          (x) => x.msg.result.structuredContent,
        );
      expect((await call(a, 'add_to_cart', { dish_id: d.id })).cart.items[0].quantity).toBe(1);
      expect((await call(b, 'add_to_cart', { dish_id: d.id })).cart.items[0].quantity).toBe(2); // the other instance saw the first add
      expect((await call(a, 'view_cart')).cart.items[0].quantity).toBe(2);
      const p = await call(b, 'preview_order');
      const placed = await call(a, 'place_order', { confirmation_id: p.confirmation_id }); // previewed on one, placed on the other
      expect(placed.status).toBe('PLACED');
      expect((await call(b, 'track_order')).order_id).toBe(placed.order_id);
      expect((await rpc(t, 'tools/list', {}, {}, a)).res.status).toBe(200);
      expect((await rpc(t, 'tools/list', {}, {}, b)).res.status).toBe(200);
    },
  );
});

describe('@extended G. robustness', () => {
  it('P0-54 a foreign Origin on /mcp is 403; GET /mcp is 405', async () => {
    const t = await mint();
    const evil = await rpcRaw(
      t,
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      { origin: 'https://evil.example' },
    );
    expect(evil.status).toBe(403);
    const get = await http('GET', '/mcp', {
      headers: { authorization: `Bearer ${t}`, accept: 'text/event-stream' },
    });
    expect(get.status).toBe(405);
    expect((await ok(t, 'view_cart')).cart).toBeTruthy(); // the token itself is fine
  });
});
