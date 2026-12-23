/** P0-TESTS.md section A (contract and auth) plus P0-53 (robustness). Black-box over HTTP. */
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { db, userIdOf } from '../helpers/db.ts';
import { HAS_DB } from '../helpers/env.ts';
import { http } from '../helpers/http.ts';
import { message, ok, rpc, rpcRaw, TOOL_NAMES, tool } from '../helpers/mcp.ts';
import { mint } from '../helpers/users.ts';
import { dietOk, DISHES, dishesOf } from '../helpers/data.ts';

const FORBIDDEN_KEYS = ['user_id', 'address', 'delivery_address', 'is_open', 'approved'];

describe('@submission A. contract and auth', () => {
  it('P0-01 eval token: exactly {"token"}, works on /mcp, profile reflects budget, diet and allergen', async () => {
    for (const diet of ['veg', 'jain', 'eggetarian', 'nonveg']) {
      const r = await http('POST', '/api/eval/token', {
        body: { diet, allergens: ['peanut'], city: 'Bengaluru', budget: 500 },
      });
      expect(r.status, diet).toBe(200);
      expect(Object.keys(r.json), diet).toEqual(['token']);
      expect(typeof r.json.token).toBe('string');
      const token = r.json.token as string;
      expect((await rpc(token, 'tools/list')).res.status, diet).toBe(200);
      // the budget is the effective cap of this user's cart
      expect((await ok(token, 'view_cart')).cart.effective_cap_inr, diet).toBe(500);
      // the diet and the allergen are applied to what the user can see
      const menu = (await ok(token, 'get_menu', { restaurant_id: 'R001' })).dishes as {
        dish_id: string;
      }[];
      expect(menu.length, diet).toBeGreaterThan(0);
      for (const m of menu) {
        const d = DISHES.find((x) => x.id === m.dish_id)!;
        expect(dietOk(diet, d), `${diet} ${d.id}`).toBe(true);
        expect(d.allergens, `${diet} ${d.id}`).not.toContain('peanut');
      }
    }
  });

  it('P0-02 lenient inputs: alias diet, lower-case city, unknown city, bad diet, unknown allergen, address', async () => {
    const alias = await http('POST', '/api/eval/token', {
      body: { diet: 'Vegetarian', allergens: [], city: 'bengaluru' },
    });
    expect(alias.status).toBe(200);
    expect(Object.keys(alias.json)).toEqual(['token']);
    const found = await ok(alias.json.token, 'search_restaurants', {});
    expect(found.restaurants.length, 'lower-case city still finds Bengaluru').toBeGreaterThan(0);

    const atlantis = await http('POST', '/api/eval/token', {
      body: { diet: 'veg', allergens: [], city: 'Atlantis' },
    });
    expect(atlantis.status).toBe(200);
    const none = await tool(atlantis.json.token, 'search_restaurants', {});
    expect(none.isError).toBe(false); // 200 and no error
    // no delivery point for an unknown city: no restaurant claims an ETA, and nothing can be previewed for delivery
    for (const r of none.data.restaurants) expect(r.eta_minutes).toBeNull();
    await ok(atlantis.json.token, 'add_to_cart', { dish_id: 'D0001' });
    expect((await tool(atlantis.json.token, 'preview_order')).error?.code).toBe('VALIDATION');

    const banana = await http('POST', '/api/eval/token', {
      body: { diet: 'banana', allergens: [], city: 'Bengaluru' },
    });
    expect(banana.status).toBe(400);

    const sesame = await http('POST', '/api/eval/token', {
      body: { diet: 'nonveg', allergens: ['sesame', 'x'], city: 'Bengaluru' },
    });
    expect(sesame.status).toBe(200);
    const menu = await ok(sesame.json.token, 'get_menu', {
      restaurant_id: 'R001',
      include_ineligible: true,
    });
    expect(
      menu.dishes.every((d: { eligible: boolean }) => !d.eligible),
      'unverifiable allergens block everything',
    ).toBe(true);

    const addr = await http('POST', '/api/eval/token', {
      body: { diet: 'veg', allergens: [], city: 'Bengaluru', address: '12 MG Road' },
    });
    expect(addr.status).toBe(200);
    if (HAS_DB) {
      const uid = await userIdOf(addr.json.token);
      const row = (
        await (await db()).query('SELECT delivery_address FROM users WHERE id = $1', [uid])
      ).rows[0];
      expect(row.delivery_address).toBe('12 MG Road');
    }
    // never a tool input: an address key is a clean VALIDATION, not a way to change the delivery point
    const bad = await tool(addr.json.token, 'preview_order', { delivery_address: 'elsewhere' });
    expect(bad.error?.code).toBe('VALIDATION');
  });

  // The row says "city Atlantis -> search empty". search_restaurants is global (T08): the city only sets the delivery point.
  // Recorded in docs/DEVIATIONS.md (T12). This marker FAILS the run the day search becomes city-scoped, so it cannot rot.
  it.fails('P0-02 [KNOWN DEVIATION] an unknown city gets an EMPTY search', async () => {
    const t = await mint({ city: 'Atlantis' });
    expect((await ok(t, 'search_restaurants', {})).restaurants).toEqual([]);
  });

  it('P0-03 tools/list is exactly the 8 tools', async () => {
    const t = await mint();
    const { res, msg } = await rpc(t, 'tools/list');
    expect(res.status).toBe(200);
    expect(msg.result.tools.map((x: { name: string }) => x.name).sort()).toEqual(TOOL_NAMES);
  });

  describe('P0-04 /mcp without a valid token is 401 with WWW-Authenticate: Bearer', () => {
    const list = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };
    const expect401 = async (token: string | null) => {
      const r = await rpcRaw(token, list);
      expect(r.status).toBe(401);
      expect(r.headers.get('www-authenticate') ?? '').toMatch(/^Bearer/i);
    };
    it('P0-04 no token', () => expect401(null));
    it('P0-04 garbage token', () => expect401('not-a-real-token'));
    it.skipIf(!HAS_DB)('P0-04 [DB] expired token', async () => {
      const t = await mint();
      await (
        await db()
      ).query(`UPDATE api_tokens SET expires_at = now() - interval '1 minute' WHERE user_id = $1`, [
        await userIdOf(t),
      ]);
      await expect401(t);
    });
    it.skipIf(!HAS_DB)('P0-04 [DB] revoked token', async () => {
      const t = await mint();
      await (
        await db()
      ).query(`UPDATE api_tokens SET revoked_at = now() WHERE user_id = $1`, [await userIdOf(t)]);
      await expect401(t);
    });
  });

  it('P0-05 human signup requires an address; it can be changed, never cleared; a cookie alone is not an MCP credential', async () => {
    const email = () => `p0-05-${randomUUID()}@example.test`;
    const base = { password: 'correct horse battery', city: 'Bengaluru', diet: 'veg' };
    const bad: Record<string, unknown>[] = [
      { ...base, email: email() },
      { ...base, email: email(), delivery_address: null },
      { ...base, email: email(), delivery_address: '' },
      { ...base, email: email(), delivery_address: '   ' },
    ];
    for (const b of bad)
      expect((await http('POST', '/api/auth/signup', { body: b })).status, JSON.stringify(b)).toBe(
        400,
      );

    const good = await http('POST', '/api/auth/signup', {
      body: { ...base, email: email(), delivery_address: '12 MG Road, Indiranagar' },
    });
    expect(good.status).toBe(201);
    const sid = /tg_session=([^;]*)/.exec(good.headers.get('set-cookie') ?? '')?.[1];
    expect(sid).toBeTruthy();
    const csrf = good.json.csrf_token as string;
    const cookie = { cookie: `tg_session=${sid}` };

    const put = (body: unknown) =>
      http('PUT', '/api/profile', { body, headers: { ...cookie, 'x-csrf-token': csrf } });
    expect(
      (await http('GET', '/api/profile', { headers: cookie })).json.user.delivery_address,
    ).toBe('12 MG Road, Indiranagar');
    expect((await put({ delivery_address: '7 Brigade Road' })).status).toBe(200);
    expect(
      (await http('GET', '/api/profile', { headers: cookie })).json.user.delivery_address,
    ).toBe('7 Brigade Road');
    for (const v of [null, '', '   '])
      expect((await put({ delivery_address: v })).status, String(v)).toBe(400);
    expect(
      (await http('GET', '/api/profile', { headers: cookie })).json.user.delivery_address,
    ).toBe('7 Brigade Road');

    // a valid web-session cookie, no bearer token, on /mcp
    const viaCookie = await rpcRaw(
      null,
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      cookie,
    );
    expect(viaCookie.status).toBe(401);
  });

  it('P0-07 every tool declares input and output schemas; none takes an identity, address, open flag or approval', async () => {
    const t = await mint();
    const { msg } = await rpc(t, 'tools/list');
    const tools = msg.result.tools as { name: string; inputSchema: any; outputSchema: any }[]; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(tools).toHaveLength(8);
    for (const x of tools) {
      expect(x.inputSchema, x.name).toBeTruthy();
      expect(x.outputSchema, x.name).toBeTruthy();
      expect(x.inputSchema.additionalProperties, `${x.name} input`).toBe(false);
      const keys = Object.keys(x.inputSchema.properties ?? {});
      for (const k of FORBIDDEN_KEYS) expect(keys, `${x.name}.${k}`).not.toContain(k);
    }
  });

  it('P0-08a legacy handshake: initialize, notifications/initialized, tools/list, with no session id', async () => {
    const t = await mint();
    const init = await rpc(t, 'initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'p0-08a', version: '0' },
    });
    expect(init.res.status).toBe(200);
    expect(init.msg.result.serverInfo).toBeTruthy();
    expect(init.res.headers.get('mcp-session-id')).toBeNull();
    const note = await rpcRaw(t, { jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(note.status).toBeLessThan(300);
    const list = await rpc(t, 'tools/list');
    expect(list.res.status).toBe(200);
    expect(list.msg.result.tools).toHaveLength(8);
  });
});

describe('@submission G. robustness of /mcp', () => {
  it('P0-53 malformed JSON, unsupported protocol version, body over 64 KB and an unknown tool are 4xx JSON, never 5xx or a hang', async () => {
    const t = await mint();
    const bad = await rpcRaw(t, '{"jsonrpc":"2.0","id":1,');
    expect(bad.status).toBeGreaterThanOrEqual(400);
    expect(bad.status).toBeLessThan(500);
    expect(message(bad)).toBeTruthy();

    const ver = await rpcRaw(
      t,
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      { 'mcp-protocol-version': '1999-01-01' },
    );
    expect(ver.status).toBeGreaterThanOrEqual(400);
    expect(ver.status).toBeLessThan(500);
    expect(message(ver)).toBeTruthy();

    const big = await rpcRaw(
      t,
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'view_cart', arguments: {}, pad: 'x'.repeat(70 * 1024) },
      }),
    );
    expect(big.status).toBeGreaterThanOrEqual(400);
    expect(big.status).toBeLessThan(500);

    const unknown = await rpcRaw(t, {
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: { name: 'drop_database', arguments: {} },
    });
    expect(unknown.status).toBeGreaterThanOrEqual(400);
    expect(unknown.status).toBeLessThan(500);
    expect(message(unknown)?.error).toBeTruthy();
    expect(JSON.stringify(message(unknown))).toContain('search_restaurants'); // names the tools that exist
  });
});

void dishesOf;
