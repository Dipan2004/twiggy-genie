/** T19: the REST catalogue answers exactly what the MCP tools answer, for the same user, and only reads. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { call, harness, stopServer, type Harness } from './helpers.ts';

let h: Harness;
beforeAll(async () => {
  h = await harness({ MCP_MAX_INFLIGHT: '1', MCP_MAX_QUEUE: '40' });
}, 180_000);
afterAll(async () => {
  await h?.stop();
  await stopServer();
});

const mint = async (body: object): Promise<string> =>
  (await call(h, 'POST', '/api/eval/token', { body })).json.token;
const get = (path: string, token?: string) =>
  call(h, 'GET', path, token ? { headers: { authorization: `Bearer ${token}` } } : {});
const tool = async (token: string, name: string, args: object) => {
  const r = await call(h, 'POST', '/mcp', {
    headers: { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream' },
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  });
  return JSON.parse(/^data: (.*)$/m.exec(r.text)?.[1] ?? r.text).result.structuredContent;
};

describe('GET /api/restaurants', () => {
  it('same answers as search_restaurants and get_menu: diets, allergies, every kind of filter', async () => {
    const people = [
      { diet: 'nonveg', city: 'Bengaluru' },
      { diet: 'veg', allergens: ['dairy'], city: 'Pune' },
      { diet: 'jain', city: 'Delhi' },
      { diet: 'nonveg', allergens: ['fish'], city: 'Bengaluru' },
      { diet: 'nonveg', allergens: ['sesame'], city: 'Bengaluru' },
    ];
    const filters = [
      {},
      { limit: 20, open_only: false },
      { spice_min: 3, max_dish_price_inr: 300, veg_only: true },
      { spice_max: 1, dish_query: 'paneer', min_rating: 4.2 },
      { cuisine: 'south indian', include_ineligible: true, limit: 3 },
      { query: '7', max_eta_minutes: 45 },
    ];
    let dishes = 0;
    for (const p of people) {
      const token = await mint(p);
      for (const f of filters) {
        const query = new URLSearchParams(
          Object.entries(f).map(([k, v]): [string, string] => [k, String(v)]),
        );
        const rest = await get(`/api/restaurants?${query}`, token);
        expect(rest.status).toBe(200);
        expect(rest.json, JSON.stringify([p, f])).toEqual(
          await tool(token, 'search_restaurants', f),
        );
        for (const r of rest.json.restaurants) dishes += r.matching_dishes.length;
      }
      for (const [id, include_ineligible] of [
        ['R001', false],
        ['R002', true],
      ] as const)
        expect(
          (await get(`/api/restaurants/${id}/menu?include_ineligible=${include_ineligible}`, token))
            .json,
        ).toEqual(await tool(token, 'get_menu', { restaurant_id: id, include_ineligible }));
    }
    expect(dishes).toBeGreaterThan(50); // the comparison is not of empty lists
  }, 120_000);

  it('needs a bearer token, reads only, refuses unknown keys and says 404 for an unknown restaurant', async () => {
    const token = await mint({ diet: 'nonveg' });
    expect((await get('/api/restaurants')).status).toBe(401);
    expect((await get('/api/restaurants/R001/menu')).status).toBe(401);
    for (const bad of ['user_id=1', 'address=x', 'spice_max=9', 'limit=abc', 'open_only=maybe'])
      expect((await get(`/api/restaurants?${bad}`, token)).status, bad).toBe(400);
    expect((await get('/api/restaurants/R999/menu', token)).status).toBe(404);
    expect((await get('/api/restaurants/nope/menu', token)).status).toBe(400);
    const post = await call(h, 'POST', '/api/restaurants', {
      headers: { authorization: `Bearer ${token}` },
      body: {},
    });
    expect(post.status).toBe(404);
  });

  it('goes through the gate of /mcp: too many at once wait, then are refused with 503', async () => {
    const token = await mint({ diet: 'nonveg' });
    const all = await Promise.all(Array.from({ length: 60 }, () => get('/api/restaurants', token)));
    const busy = all.filter((r) => r.status === 503);
    expect(busy.length).toBeGreaterThan(0);
    expect(all.filter((r) => r.status === 200).length).toBe(60 - busy.length);
    for (const r of busy) {
      expect(r.json.error.code).toBe('BUSY');
      expect(r.headers.get('retry-after')).toBe('5');
    }
  });
});
