/**
 * Independent acceptance check of the city at signup and of a person's own MCP tokens, over real HTTP. Tokens are used through
 * both official MCP SDK generations. What counts is the database: users, orders, and every row that could hold a secret.
 * `it.fails` marks something open that the lead or the owner must decide.
 */
import { serve } from '@hono/node-server';
import { Client as ClientV2, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { Client as ClientV1 } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport as TransportV1 } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createLlm } from '@twiggy/llm';
import { MockLanguageModelV4 } from 'ai/test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { limitQuestion } from '../../src/genie/intent.ts';
import { call, goodSignup, harness, signup, stopServer, type Harness } from '../helpers.ts';

const CITIES = ['Bengaluru', 'Mumbai', 'Delhi', 'Hyderabad', 'Chennai', 'Pune'];
const ORIGIN = { origin: 'https://app.example' };
const TOKENS = '/api/auth/tokens';
const NOBODY = '00000000-0000-4000-8000-000000000000';

let h: Harness;
let srv: ReturnType<typeof serve>;
let url: URL;
const open: { close(): Promise<void> }[] = [];
beforeAll(async () => {
  const model = new MockLanguageModelV4({
    doGenerate: (async () => {
      throw new Error('no test here needs the model');
    }) as never,
  });
  const llm = createLlm({
    chain: [{ provider: 'sarvam-v2', model: 'sarvam-105b' }],
    maxOutputTokens: 4096,
    maxRetries: 0,
    model: () => model,
  });
  h = await harness({}, undefined, { llm });
  srv = await new Promise((r) => {
    const s = serve({ fetch: h.app.fetch, port: 0, hostname: '127.0.0.1' }, () => r(s));
  });
  url = new URL(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/mcp`);
}, 300_000);
afterAll(async () => {
  for (const c of open) await c.close().catch(() => undefined);
  srv?.close();
  (srv as unknown as { closeAllConnections?: () => void })?.closeAllConnections?.();
  await h?.stop();
  await stopServer();
});

type U = Awaited<ReturnType<typeof signup>>;
let n = 0;
const email = () => `account${++n}@example.com`;
const person = (over: Record<string, unknown> = {}): Promise<U> =>
  signup(h, { email: email(), diet: 'nonveg', allergens: [], budget_inr: 5000, ...over });
/** A browser request of this person. */
const as = (u: U, method: string, path: string, body?: unknown) =>
  call(h, method, path, { cookie: u.sid, csrf: u.csrf, headers: ORIGIN, body });
const newToken = async (u: U, label = 'my laptop') => {
  const r = await as(u, 'POST', TOKENS, { label });
  expect(r.status, r.text).toBe(201);
  return r.json as { token: string; id: string };
};
const listed = async (u: U) =>
  (await as(u, 'GET', TOKENS)).json.tokens as { id: string; label: string }[];
const number = async (sql: string, args: unknown[] = []) =>
  (await h.pool.query(sql, args)).rows[0].n as number;
const ordersOf = (u: U) => number('SELECT count(*)::int n FROM orders WHERE user_id = $1', [u.id]);

type Tool = (name: string, args?: Record<string, unknown>) => Promise<Record<string, any>>; // eslint-disable-line @typescript-eslint/no-explicit-any
const connect = async (sdk: 'v1' | 'v2', token: string): Promise<Tool> => {
  const requestInit = { headers: { Authorization: `Bearer ${token}` } };
  const c =
    sdk === 'v1'
      ? new ClientV1({ name: 'a1', version: '0' })
      : new ClientV2({ name: 'a2', version: '0' }, { versionNegotiation: { mode: 'auto' } });
  if (c instanceof ClientV1) await c.connect(new TransportV1(url, { requestInit }));
  else await c.connect(new StreamableHTTPClientTransport(url, { requestInit }));
  open.push(c);
  expect((await c.listTools()).tools).toHaveLength(8);
  return async (name, args = {}) => {
    const r = (await c.callTool({ name, arguments: args })) as {
      isError?: boolean;
      structuredContent?: Record<string, unknown>;
      content: { text: string }[];
    };
    expect(r.isError, r.content[0]?.text.slice(0, 300)).toBeFalsy();
    return r.structuredContent!;
  };
};
/** Search, add the first eligible dish, preview. Returns the confirmation id. */
const toPreview = async (tool: Tool): Promise<string> => {
  const { restaurants } = await tool('search_restaurants');
  await tool('add_to_cart', { dish_id: restaurants[0].matching_dishes[0].dish_id });
  return (await tool('preview_order')).confirmation_id as string;
};
/** Every table with a row that contains `needle` anywhere. */
const holding = async (needle: string): Promise<string[]> => {
  const tables = (
    await h.pool.query(
      `SELECT table_name t FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`,
    )
  ).rows.map((r) => r.t as string);
  expect(tables).toContain('tool_audit');
  const found: string[] = [];
  for (const t of tables)
    if (
      await number(`SELECT count(*)::int n FROM "${t}" x WHERE strpos(x::text, $1) > 0`, [needle])
    )
      found.push(t);
  return found;
};
/** One bare /mcp request: what a token is worth right now. */
const mcpStatus = async (token: string) =>
  (
    await call(h, 'POST', '/mcp', {
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/json, text/event-stream',
      },
      body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'view_cart' } },
    })
  ).status;

// ───────────── T18 ─────────────
const BAD_CITIES: [string, unknown][] = [
  ['null', null],
  ['empty', ''],
  ['spaces', '   '],
  ['unknown', 'Kolkata'],
  ['a near miss', 'Bangalore'],
  ['part of one', 'Mum'],
  ['two', 'Pune, Mumbai'],
  ['a number', 42],
  ['a list', ['Pune']],
  ['an object', { city: 'Pune' }],
  ['true', true],
  ['SQL', "Pune' OR '1'='1"],
  ['a wildcard', '%'],
  ['a NUL', 'Pune\u0000'],
  ['a hidden character', 'Pu\u200bne'],
  ['look-alike letters', 'Рune'], // Cyrillic Р
  ['a prototype name', '__proto__'],
  ['constructor', 'constructor'],
  ['markup', '<script>alert(1)</script>'],
  ['very long', 'Pune'.repeat(2000)],
];

describe('T18: the city of a person', () => {
  it('signup without a supported city is a 400 that names the city, and creates nobody', async () => {
    const before = await number('SELECT count(*)::int n FROM users');
    for (const [what, city] of [['missing', undefined] as [string, unknown], ...BAD_CITIES]) {
      const r = await call(h, 'POST', '/api/auth/signup', {
        body: goodSignup({ email: email(), city }),
      });
      expect(r.status, `${what}: ${r.text}`).toBe(400);
      expect(r.json.error.code, what).toBe('VALIDATION');
      expect(r.text, what).toMatch(/city/i);
      expect(r.headers.get('set-cookie'), what).toBeNull();
    }
    expect(await number('SELECT count(*)::int n FROM users')).toBe(before);
    const unknown = await call(h, 'POST', '/api/auth/signup', {
      body: goodSignup({ email: email(), city: 'Kolkata' }),
    });
    for (const c of CITIES) expect(unknown.text).toContain(c); // clear: it says what would work
  });

  it('the six are exactly the cities of the catalogue', async () => {
    const { rows } = await h.pool.query('SELECT DISTINCT city FROM restaurants ORDER BY city');
    expect(rows.map((r) => r.city)).toEqual([...CITIES].sort());
  });

  it.each(CITIES)('%s, in any letter case: signs up, and reaches a preview', async (city) => {
    for (const typed of [city.toUpperCase(), city.toLowerCase(), ` ${city} `]) {
      const u = await person({ city: typed });
      expect(u.res.json.user.city).toBe(city);
      if (typed !== city.toLowerCase()) continue;
      const tool = await connect('v2', (await newToken(u)).token);
      const { restaurants } = await tool('search_restaurants');
      expect(new Set(restaurants.map((r: { city: string }) => r.city))).toEqual(new Set([city]));
      expect(await toPreview(tool)).toMatch(/^tgc_/);
    }
  });

  it('the profile can move to a supported city, never to none or to another', async () => {
    const u = await person({ city: 'Pune' });
    const moved = await as(u, 'PUT', '/api/profile', { city: 'cHENNAI' });
    expect(moved.status).toBe(200);
    expect(moved.json.user.city).toBe('Chennai');
    for (const [what, city] of BAD_CITIES) {
      const r = await as(u, 'PUT', '/api/profile', { city, display_name: 'Changed' });
      expect(r.status, `${what}: ${r.text}`).toBe(400);
      expect(r.text, what).toMatch(/city/i);
    }
    const { user } = (await as(u, 'GET', '/api/profile')).json;
    expect(user).toMatchObject({ city: 'Chennai' });
    expect(user.display_name).not.toBe('Changed'); // a refused update changes nothing
    expect((await as(u, 'PUT', '/api/profile', { display_name: 'Asha' })).json.user).toMatchObject({
      city: 'Chennai',
      display_name: 'Asha',
    });
  });

  it('the evaluation token still takes any city, or none', async () => {
    const profile = { diet: 'veg', allergens: ['peanut'], budget: 500 };
    for (const city of [undefined, null, '', 'Pune', 'pune', 'Kolkata', 'Atlantis']) {
      const r = await call(h, 'POST', '/api/eval/token', { body: { ...profile, city } });
      expect(r.status, `${city}: ${r.text}`).toBe(200);
      expect(Object.keys(r.json)).toEqual(['token']);
      expect(await mcpStatus(r.json.token), String(city)).toBe(200);
    }
  });
});

// ───────────── T11 ─────────────
describe("T11: a person's own MCP token", () => {
  it.each(['v1', 'v2'] as const)('orders for its owner over SDK %s', async (sdk) => {
    const u = await person();
    const { token } = await newToken(u);
    const tool = await connect(sdk, token);
    const confirmation_id = await toPreview(tool);
    const { order_id } = await tool('place_order', { confirmation_id });
    expect((await tool('track_order', { order_id })).order_id).toBe(order_id);
    expect(await ordersOf(u)).toBe(1);
  });

  it('is shown once and kept only as a hash: in no list, log or table', async () => {
    const u = await person();
    const made = await as(u, 'POST', TOKENS, { label: 'my laptop' });
    const { token, id } = made.json as { token: string; id: string };
    expect(token).toMatch(/^tg_mcp_[A-Za-z0-9_-]{43}$/);
    expect(made.headers.get('cache-control')).toContain('no-store');
    // use it, send it where it does not belong, revoke it: all of that may be logged or audited
    const tool = await connect('v2', token);
    await tool('place_order', { confirmation_id: await toPreview(tool) });
    await tool('place_order', { confirmation_id: token }).catch(() => undefined);
    await call(h, 'GET', TOKENS, { headers: { authorization: `Bearer ${token}` } });
    const list = await as(u, 'GET', TOKENS);
    const hash = createHash('sha256').update(token).digest('hex');
    expect(list.json.tokens).toHaveLength(1);
    expect(list.json.tokens[0]).toMatchObject({ id, label: 'my laptop' });
    await as(u, 'DELETE', `${TOKENS}/${id}`);
    const secret = token.slice('tg_mcp_'.length);
    for (const text of [list.text, h.logs.join('\n')]) {
      expect(text).not.toContain(secret);
      expect(text).not.toContain(hash);
    }
    expect(await holding(secret)).toEqual([]);
    expect(await holding(hash)).toEqual(['api_tokens']);
  });

  it.each(['query', 'note'])(
    'is not kept in the audit when a client sends it as %j',
    async (key) => {
      const { token } = await newToken(await person());
      const tool = await connect('v2', token);
      await tool('search_restaurants', { [key]: token }).catch(() => undefined);
      expect(await holding(token)).toEqual([]);
    },
  );

  it('is in no audit row or log, wherever a client puts it: whole, at the cut, in a key, nested, as a request id', async () => {
    const { token } = await newToken(await person());
    const tool = await connect('v2', token);
    const confirmation = await toPreview(tool);
    const evalToken = (await call(h, 'POST', '/api/eval/token', { body: { diet: 'veg' } })).json
      .token as string;
    for (const secret of [token, confirmation, evalToken]) {
      const tries: Record<string, unknown>[] = [
        ...[0, 150, 170, 193, 196, 199, 200].map((n) => ({
          query: `${'x '.repeat(100).slice(0, n)}${secret}`,
        })),
        ...['', 'x'.repeat(30), 'x'.repeat(55), 'token_', 'x'.repeat(59)].map((k) => ({
          [k + secret]: 'v',
        })),
        { query: `Bearer ${secret},${secret}` },
        { query: `https://x.example/?t=${secret}&u=1` },
        { a: { b: { c: { d: secret } } } },
        { a: { b: secret, [secret]: [secret, { x: secret }] } },
        { list: [[secret], secret] },
        {
          ...Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${i}`, 'y'.repeat(190)])),
          [secret]: secret,
        },
        ...[0, 20, 29, 40, 75].map((n) => ({ request_id: 'r'.repeat(n) + secret })),
        { confirmation_id: secret, note: secret },
      ];
      for (const args of tries)
        for (const name of ['search_restaurants', 'view_cart', 'place_order'])
          if (!(name === 'place_order' && args.note === undefined))
            await tool(name, args).catch(() => undefined);
      // any 12 characters in a row of the random part would already be a leak
      const random = secret.replace(/^(tg_[a-z]+|tgc)_/, '');
      const rows = (await h.pool.query('SELECT a::text AS t FROM tool_audit a')).rows as {
        t: string;
      }[];
      expect(rows.length).toBeGreaterThan(40);
      const all = rows.map((x) => x.t).join('\n') + h.logs.join('\n');
      for (let i = 0; i + 12 <= random.length; i++)
        expect(all).not.toContain(random.slice(i, i + 12));
    }
  });
  it('the audit still says what was asked for', async () => {
    const { token } = await newToken(await person());
    const tool = await connect('v2', token);
    await tool('search_restaurants', { query: `dosa ${token} tg_nothing`, limit: 3 });
    const { rows } = await h.pool.query(
      `SELECT args_redacted a FROM tool_audit WHERE args_redacted->>'query' LIKE 'dosa%' ORDER BY id DESC LIMIT 1`,
    );
    expect(rows[0].a).toMatchObject({ query: 'dosa [token] tg_nothing', limit: 3 });
  });
  it('is refused as a request id or a beneficiary of the cart, whole or inside other text, and repeated nowhere', async () => {
    const u = await person();
    const { token } = await newToken(u);
    const tool = await connect('v2', token);
    const confirmation = await toPreview(tool);
    const evalToken = (await call(h, 'POST', '/api/eval/token', { body: { diet: 'veg' } })).json
      .token as string;
    const before = await tool('view_cart');
    const dish_id = before.cart.items[0].dish_id as string;
    for (const secret of [token, evalToken, confirmation]) {
      const [prefix, random] = [secret.slice(0, secret.length - 43), secret.slice(-43)];
      const half = prefix + random.slice(0, 40 - prefix.length); // a beneficiary has 40 characters
      const values = [secret, half, `x${half.slice(0, 39)}`, `for ${half.slice(0, 30)} ok`];
      const tries: Record<string, unknown>[] = [
        ...values.flatMap((v) => [{ request_id: v }, { beneficiary: v }]),
        { request_id: `order-1:${secret}` },
        { request_id: `${secret}:${'z'.repeat(20)}` },
        { request_id: 'r'.repeat(75) + secret }, // too long as well
        { request_id: secret, beneficiary: half },
        { [secret]: 'x' }, // an unknown key is named in the answer
        { dish_id: secret },
        { mode: secret },
        { quantity: secret },
      ];
      for (const [i, extra] of tries.entries()) {
        const said = await tool('add_to_cart', { dish_id, ...extra }).then(
          () => 'accepted',
          (e: Error) => e.message,
        );
        expect(said, `try ${i}`).toContain('VALIDATION');
        // 12 characters in a row of the random part would already be a leak
        const everywhere = said + h.logs.join('\n');
        for (let k = 0; k + 12 <= random.length; k++)
          expect(everywhere, `try ${i}`).not.toContain(random.slice(k, k + 12));
      }
      expect(await holding(random.slice(0, 12))).toEqual([]);
    }
    expect(await tool('view_cart')).toEqual(before); // nothing was added
    // ordinary values still work, and the repeat is still recognised
    const good = { dish_id, request_id: 'req-tg_1-tgc', beneficiary: 'Asha (tg)' };
    expect((await tool('add_to_cart', good)).idempotent_replay).toBe(false);
    expect((await tool('add_to_cart', good)).idempotent_replay).toBe(true);
  });
  // OPEN (low): the same defect in the one other free text that is stored: the reason goes to audit_log as it is.
  it.fails('is not kept when a client sends it as the reason of cancel_order', async () => {
    const { token } = await newToken(await person());
    const tool = await connect('v2', token);
    const { order_id } = await tool('place_order', { confirmation_id: await toPreview(tool) });
    await tool('cancel_order', { order_id, reason: `because ${token}` }).catch(() => undefined);
    expect(await holding(token)).toEqual([]);
  });

  it.each(['revoked', 'expired'])('%s: the very next call fails, even place_order', async (how) => {
    const u = await person();
    const { token, id } = await newToken(u);
    const other = await newToken(u, 'second');
    const tool = await connect('v2', token);
    const confirmation_id = await toPreview(tool);
    if (how === 'revoked') expect((await as(u, 'DELETE', `${TOKENS}/${id}`)).status).toBe(200);
    else
      await h.pool.query(
        `UPDATE api_tokens SET expires_at = now() - interval '1 second' WHERE id = $1`,
        [id],
      );
    await expect(tool('place_order', { confirmation_id })).rejects.toThrow();
    expect(await mcpStatus(token)).toBe(401);
    expect(await ordersOf(u)).toBe(0);
    expect((await listed(u)).map((t) => t.id)).toEqual([other.id]);
    // the preview was live all along: the other token of the same person places it
    await (
      await connect('v1', other.token)
    )('place_order', { confirmation_id });
    expect(await ordersOf(u)).toBe(1);
    // and it cannot be revoked twice
    expect((await as(u, 'DELETE', `${TOKENS}/${id}`)).status).toBe(404);
  });

  it('another person cannot see it, revoke it, or learn that it exists', async () => {
    const a = await person();
    const { token, id } = await newToken(a);
    const b = await person();
    expect(await listed(b)).toEqual([]);
    const theirs = await as(b, 'DELETE', `${TOKENS}/${id}`);
    const unknown = await as(b, 'DELETE', `${TOKENS}/${NOBODY}`);
    expect(theirs.status).toBe(404);
    expect(theirs.text).toBe(unknown.text);
    expect((await as(b, 'DELETE', `${TOKENS}/not-an-id`)).text).toBe(unknown.text);
    for (const useless of [id, `tg_mcp_${id}`, `${token}x`, token.replace('tg_mcp_', 'tg_eval_')])
      expect(await mcpStatus(useless), 'not a token').toBe(401);
    expect(await mcpStatus(token)).toBe(200);
    // what one token can place, the other person's token cannot
    const confirmation_id = await toPreview(await connect('v2', token));
    const foreign = await connect('v2', (await newToken(b)).token);
    await expect(foreign('place_order', { confirmation_id })).rejects.toThrow(/NOT_FOUND/);
    expect(await ordersOf(a)).toBe(0);
    expect(await ordersOf(b)).toBe(0);
  });

  it('manages nothing itself: with a bearer token there is no minting, listing or revoking', async () => {
    const u = await person();
    const { token, id } = await newToken(u);
    const evalToken = (await call(h, 'POST', '/api/eval/token', { body: { diet: 'veg' } })).json
      .token as string;
    for (const bearer of [token, evalToken])
      for (const cookie of [undefined, u.sid]) {
        const opts = {
          headers: { ...ORIGIN, authorization: `Bearer ${bearer}` },
          csrf: u.csrf,
          ...(cookie ? { cookie } : {}),
        };
        expect((await call(h, 'POST', TOKENS, { ...opts, body: {} })).status).toBe(401);
        expect((await call(h, 'GET', TOKENS, opts)).status).toBe(401);
        expect((await call(h, 'DELETE', `${TOKENS}/${id}`, opts)).status).toBe(401);
        expect((await call(h, 'GET', '/api/profile', opts)).status).toBe(401);
      }
    expect((await call(h, 'GET', TOKENS, { cookie: token })).status).toBe(401); // nor is it a session
    expect(await listed(u)).toHaveLength(1);
  });

  it('needs a session, its CSRF token and our Origin', async () => {
    const u = await person();
    const other = await person();
    const { id } = await newToken(u);
    const evil = { origin: 'https://evil.example' };
    const tries: [string, Parameters<typeof call>[3], number][] = [
      ['no session', { headers: ORIGIN, csrf: u.csrf }, 401],
      ['no CSRF', { headers: ORIGIN, cookie: u.sid }, 403],
      ['wrong CSRF', { headers: ORIGIN, cookie: u.sid, csrf: 'x'.repeat(43) }, 403],
      ['the CSRF of someone else', { headers: ORIGIN, cookie: u.sid, csrf: other.csrf }, 403],
      ['foreign Origin', { headers: evil, cookie: u.sid, csrf: u.csrf }, 403],
      ['null Origin', { headers: { origin: 'null' }, cookie: u.sid, csrf: u.csrf }, 403],
    ];
    for (const [what, opts, status] of tries) {
      expect((await call(h, 'POST', TOKENS, { ...opts, body: {} })).status, what).toBe(status);
      expect((await call(h, 'DELETE', `${TOKENS}/${id}`, opts)).status, what).toBe(status);
    }
    expect((await call(h, 'GET', TOKENS, { headers: evil, cookie: u.sid })).status).toBe(403);
    expect(await listed(u)).toHaveLength(1);
  });

  it('five at most, also when eight are asked for at once; a revoked one makes room', async () => {
    const u = await person();
    const rs = await Promise.all(
      Array.from({ length: 8 }, (_, i) => as(u, 'POST', TOKENS, { label: `t${i}` })),
    );
    expect(rs.map((r) => r.status).sort()).toEqual([201, 201, 201, 201, 201, 409, 409, 409]);
    const active = await listed(u);
    expect(active).toHaveLength(5);
    expect(
      await number(`SELECT count(*)::int n FROM api_tokens WHERE user_id = $1 AND kind = 'mcp'`, [
        u.id,
      ]),
    ).toBe(5);
    await as(u, 'DELETE', `${TOKENS}/${active[0]!.id}`);
    expect((await as(u, 'POST', TOKENS, {})).status).toBe(201);
    expect((await as(u, 'POST', TOKENS, {})).status).toBe(409);
    expect(await listed(u)).toHaveLength(5);
  });

  it('refuses hostile labels and any other field', async () => {
    const u = await person();
    for (const body of [
      ...['', '   ', 'x'.repeat(61), 'a\nb', 'a\u0000b', 'a\u001b[31mb', 'a\u0085b', 'a\u2028b'],
      ...['a\u202eb', 'a\u2066b', 'a\u200fb', 7, null, ['a'], { a: 1 }],
    ].map((label) => ({ label })))
      expect((await as(u, 'POST', TOKENS, body)).status, JSON.stringify(body)).toBe(400);
    for (const extra of [
      { user_id: NOBODY },
      { scopes: ['admin:x'] },
      { kind: 'eval' },
      { expires_at: '2099-01-01' },
      { token: 'mine' },
    ])
      expect((await as(u, 'POST', TOKENS, extra)).status, JSON.stringify(extra)).toBe(400);
    expect(await listed(u)).toEqual([]);
  });

  it('refuses a label that shows nothing, or hides something', async () => {
    const u = await person();
    const labels = {
      ...{ zeroWidth: '\u200b', joined: '\u2060\u200b', tag: '\u{e0041}', inside: 'lap\u200btop' },
      ...{ hangul: '\u3164', half: '\uffa0', braille: '\u2800', softHyphen: 'lap\u00adtop' },
      ...{ bom: 'lap\ufefftop', mongolian: 'a\u180eb', grapheme: 'a\u034fb', khmer: '\u17b4' },
      ...{ noBreak: '\u00a0', wide: '\u3000', loneAccent: '\u0301', joinerOnly: '\u200d' },
      ...{ manyJoiners: `a${'\u200d'.repeat(20)}`, selector: 'a\ufe00', selector2: 'a\u{e0100}' },
      ...{ hiddenTags: `a${'\u{e0061}'.repeat(5)}\u{e007f}`, privateUse: '\ue000' },
    };
    for (const [what, label] of Object.entries(labels))
      expect((await as(u, 'POST', TOKENS, { label })).status, what).toBe(400);
    expect(await listed(u)).toEqual([]);
  });
  it('takes ordinary names in Indian and other languages, and emoji, unchanged', async () => {
    const names = [
      ...[
        'मेरा लैपटॉप',
        'क्\u200dष',
        'ಲ್ಯಾಪ್\u200cಟಾಪ್',
        'ల్యాప్\u200cటాప్',
        'എന്റെ ലാപ്\u200cടോപ്',
        'என் மடிக்கணினி',
      ],
      ...[
        'আমার ল্যাপটপ',
        'મારું લેપટોપ',
        'ਮੇਰਾ ਲੈਪਟਾਪ',
        'ମୋ ଲାପଟପ୍',
        'میرا لیپ ٹاپ',
        'می\u200cخواهم',
        '日本語',
      ],
      ...[
        '💻',
        '👨\u200d👩\u200d👧',
        '👩🏽\u200d💻 work',
        '❤\ufe0f',
        '❤\ufe0f\u200d🔥',
        '🇮🇳',
        '1\ufe0f\u20e3',
      ],
      ...[
        '🏳\ufe0f\u200d🌈',
        '🏴\u{e0067}\u{e0062}\u{e0073}\u{e0063}\u{e0074}\u{e007f}',
        'Dipan’s Mac (2)',
        'e\u0301',
      ],
    ];
    for (let i = 0; i < names.length; i += 5) {
      const u = await person(); // five active tokens each
      for (const label of names.slice(i, i + 5)) await newToken(u, label);
      expect((await listed(u)).map((t) => t.label).sort()).toEqual(names.slice(i, i + 5).sort());
    }
  });

  // Owner's decision (A83, D14): the unanswered question holds back Genie chat only.
  it('is not held back by a question about the spending limit that the chat still waits for; saved rules are', async () => {
    const u = await person();
    const tool = await connect('v2', (await newToken(u)).token);
    const old = await toPreview(tool);
    const asked = await as(u, 'POST', '/api/chat', { message: 'keep it around 150 rupees' });
    expect(asked.json.reply).toBe(limitQuestion);
    // what was shown before the question is gone, whoever holds it
    await expect(tool('place_order', { confirmation_id: old })).rejects.toThrow(/SUPERSEDED/);
    // the question is still open, and the saved budget counts
    await as(u, 'PUT', '/api/profile', { budget_inr: 1 });
    await expect(tool('preview_order')).rejects.toThrow(/BLOCKED_BY_CAP/);
    expect(await ordersOf(u)).toBe(0);
    await as(u, 'PUT', '/api/profile', { budget_inr: 5000 });
    const { confirmation_id } = await tool('preview_order');
    await tool('place_order', { confirmation_id });
    expect(await ordersOf(u)).toBe(1);
  });
});

// ───────────── the saved rules of a person bind the person's own token ─────────────
describe('a personal token obeys what its owner saved', () => {
  interface Dish {
    id: string;
    price: number;
    city: string;
  }
  /** The dearest dish of an open restaurant that matches; the person who wants it must live in its city. */
  const dish = async (where: string): Promise<Dish> => {
    const { rows } = await h.pool.query(
      `SELECT d.id, d.price_inr price, r.city FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id
        WHERE r.is_open AND (${where}) ORDER BY d.price_inr DESC, d.id LIMIT 1`,
    );
    expect(rows).toHaveLength(1);
    return rows[0] as Dish;
  };
  const holder = async (over: Record<string, unknown> = {}) => {
    const u = await person({ budget_inr: undefined, ...over });
    return { u, tool: await connect('v2', (await newToken(u)).token) };
  };
  const save = async (u: U, change: Record<string, unknown>) =>
    expect((await as(u, 'PUT', '/api/profile', change)).status).toBe(200);
  const flags = [
    {},
    { confirm_over_budget: true },
    { confirm_high_value: true },
    { confirm_over_budget: true, confirm_high_value: true },
  ];

  it('budget: saved before the token, lowered after it, and lowered after a preview', async () => {
    const d = await dish('true');
    const { u, tool } = await holder({ budget_inr: d.price - 1, city: d.city });
    await tool('add_to_cart', { dish_id: d.id });
    await expect(tool('preview_order')).rejects.toThrow(/BLOCKED_BY_CAP/);
    await save(u, { budget_inr: d.price }); // exactly enough
    const first = await tool('preview_order');
    expect(first).toMatchObject({ total_inr: d.price, effective_cap_inr: d.price });
    await save(u, { budget_inr: d.price - 1 });
    for (const f of flags)
      await expect(
        tool('place_order', { confirmation_id: first.confirmation_id, ...f }),
      ).rejects.toThrow();
    await expect(tool('preview_order')).rejects.toThrow(/BLOCKED_BY_CAP/);
    // the agent may ask for more, but then the person has to agree to go over the budget
    const more = await tool('preview_order', { max_total_inr: d.price });
    expect(more.requires_over_budget_confirmation).toBe(true);
    const { confirmation_id } = more;
    await expect(tool('place_order', { confirmation_id })).rejects.toThrow(
      /OVER_BUDGET_CONFIRMATION_REQUIRED/,
    );
    await expect(
      tool('place_order', { confirmation_id, confirm_over_budget: false }),
    ).rejects.toThrow(/OVER_BUDGET_CONFIRMATION_REQUIRED/);
    expect(await ordersOf(u)).toBe(0);
    await tool('place_order', { confirmation_id, confirm_over_budget: true });
    expect(await ordersOf(u)).toBe(1);
  });

  /** One dish the rule forbids: before the token, after the token, after the cart, after the preview. */
  const forbids = async (
    rule: Record<string, unknown>,
    none: Record<string, unknown>,
    where: string,
    code: RegExp,
  ) => {
    const d = await dish(where);
    const saved = await holder({ ...rule, city: d.city });
    await expect(saved.tool('add_to_cart', { dish_id: d.id })).rejects.toThrow(code);
    const { restaurants } = await saved.tool('search_restaurants', { limit: 20 });
    const seen = restaurants.flatMap((r: { matching_dishes: { dish_id: string }[] }) =>
      r.matching_dishes.map((x) => x.dish_id),
    ) as string[];
    expect(
      await number(`SELECT count(*)::int n FROM dishes d WHERE id = ANY($1) AND (${where})`, [
        seen,
      ]),
    ).toBe(0);
    expect((await saved.tool('view_cart')).cart.items).toEqual([]);

    const { u, tool } = await holder({ ...none, city: d.city });
    await save(u, rule);
    await expect(tool('add_to_cart', { dish_id: d.id })).rejects.toThrow(code);
    await save(u, none);
    await tool('add_to_cart', { dish_id: d.id });
    await save(u, rule);
    expect((await tool('view_cart')).cart.items[0].eligible).toBe(false);
    await expect(tool('preview_order')).rejects.toThrow(code);
    await save(u, none);
    const { confirmation_id } = await tool('preview_order');
    await save(u, rule);
    for (const f of flags)
      await expect(tool('place_order', { confirmation_id, ...f })).rejects.toThrow();
    expect(await ordersOf(u)).toBe(0);
    expect(await ordersOf(saved.u)).toBe(0);
  };
  it.each([
    ['prawns', `'shellfish' = ANY(d.allergens_declared)`, /ALLERGEN_BLOCKED/],
    ['Groundnuts', `'peanut' = ANY(d.allergens_declared)`, /ALLERGEN_BLOCKED/],
    ['fish', `d.name LIKE 'Fish Fry%'`, /ALLERGEN_BLOCKED/],
    ['sesame', `true`, /ALLERGEN_UNVERIFIABLE/],
  ])('allergy: %s', (word, where, code) =>
    forbids({ allergens: [word] }, { allergens: [] }, where, code),
  );
  it.each([
    ['veg', `d.veg_type <> 'veg'`],
    ['eggetarian', `d.veg_type = 'nonveg'`],
    ['jain', `NOT d.jain_friendly OR d.veg_type <> 'veg'`],
  ])('diet: %s', (diet, where) => forbids({ diet }, { diet: 'nonveg' }, where, /DIET_CONFLICT/));

  it('high value: above the threshold the person has to agree, whatever the budget', async () => {
    const d = await dish('d.price_inr BETWEEN 201 AND 999');
    for (const budget_inr of [undefined, 100_000]) {
      const { u, tool } = await holder({ budget_inr, city: d.city });
      await tool('add_to_cart', { dish_id: d.id, quantity: 10 });
      const { confirmation_id, ...p } = await tool('preview_order');
      expect(p.total_inr).toBeGreaterThan(2000);
      expect(p.requires_high_value_confirmation).toBe(true);
      for (const f of [{}, { confirm_high_value: false }])
        await expect(tool('place_order', { confirmation_id, ...f })).rejects.toThrow(
          /HIGH_VALUE_CONFIRMATION_REQUIRED/,
        );
      await expect(
        tool('place_order', { confirmation_id, confirm_over_budget: true }),
      ).rejects.toThrow(/VALIDATION/);
      // a profile change after the preview: agreeing is not enough any more
      await save(u, { budget_inr: 2001 });
      await expect(
        tool('place_order', { confirmation_id, confirm_high_value: true }),
      ).rejects.toThrow();
      expect(await ordersOf(u)).toBe(0);
      await save(u, { budget_inr: 100_000 });
      const again = (await tool('preview_order')).confirmation_id;
      await expect(tool('place_order', { confirmation_id: again })).rejects.toThrow(/HIGH_VALUE/);
      await tool('place_order', { confirmation_id: again, confirm_high_value: true });
      expect(await ordersOf(u)).toBe(1);
    }
  });
});

// ───────────── T4: the words people use for an allergy, against the raw dataset ─────────────
describe('T4: allergy words', () => {
  const raw = JSON.parse(
    readFileSync(new URL('../../../../data/twiggy_genie_v1/dishes.json', import.meta.url), 'utf8'),
  ) as { id: string; restaurant_id: string; name: string; allergens: string[] }[];
  const has = (d: (typeof raw)[number], a: string) =>
    d.allergens.includes(a) || (a === 'fish' && /\bfish\b/i.test(d.name)); // fish is only in the names
  /** What each word must at least block, decided by hand. */
  const USUAL: [string[], string[]][] = [
    [['peanut'], ['peanut', 'Peanuts', ' GROUNDNUT ', 'groundnuts', 'mungfali', 'peanut butter']],
    [
      ['tree_nut'],
      ['tree nut', 'tree nuts', 'Tree-Nuts', 'tree_nut', 'almond', 'almonds', 'badam'],
    ],
    [['tree_nut'], ['cashew', 'cashews', 'kaju', 'walnut', 'walnuts', 'pistachio', 'hazelnuts']],
    [
      ['peanut', 'tree_nut'],
      ['nut', 'nuts', 'Nuts'],
    ],
    [['dairy'], ['dairy', 'milk', 'Milk', 'doodh', 'lactose', 'lactose intolerant', 'cheese']],
    [['dairy'], ['paneer', 'butter', 'ghee', 'curd', 'dahi', 'yogurt', 'yoghurt', 'cream', 'whey']],
    [
      ['gluten'],
      ['gluten', 'wheat', 'maida', 'atta', 'sooji', 'rava', 'barley', 'celiac', 'coeliac'],
    ],
    [['soy'], ['soy', 'soya', 'soybean', 'soybeans', 'soya beans', 'soy sauce', 'tofu']],
    [['egg'], ['egg', 'eggs', 'Eggs', 'anda', 'egg white']],
    [['shellfish'], ['shellfish', 'shrimp', 'shrimps', 'prawn', 'prawns', 'crab', 'lobster']],
    [['fish'], ['fish', 'FISH', 'machli']],
    [
      ['fish', 'shellfish'],
      ['seafood', 'sea food'],
    ],
  ];
  /** Unknown, misspelled or ambiguous: every dish must be blocked. */
  const UNKNOWN = [
    ...['penut', 'shrmp', 'daiy', 'glutten', 'fsh', 'cashw', 'milkk', 'eg', 'soi'],
    ...['sesame', 'mustard', 'coconut', 'squid', 'clams', 'mushroom', 'legumes', 'macadamia'],
    ...['almond milk', 'soy milk', 'coconut milk', 'peanut, milk', 'milk/egg', 'peanuts and eggs'],
    ...['no milk', 'gluten-free', 'none', '-', '*', '%', 'null', 'any', 'all'],
    ...[
      'pea\u200bnut',
      'ｐｅａｎｕｔ',
      'pеanut',
      'eggplant',
      'butternut',
      'crabapple',
      'fish\u200b',
    ],
    ...['constructor', '__proto__', 'toString', 'valueOf', 'hasOwnProperty', 'prototype', 'get'],
  ];

  it('the usual ones block what they name and leave the rest; any other word blocks every dish', async () => {
    // a few restaurants that together serve every dish name of the dataset
    const base = (x: string) => x.replace(/ \((Regular|Large|Special|Combo)\)$/, '');
    const menus = new Map<string, Set<string>>();
    for (const d of raw)
      menus.set(d.restaurant_id, (menus.get(d.restaurant_id) ?? new Set()).add(base(d.name)));
    const missing = new Set(raw.map((d) => base(d.name)));
    expect(missing.size).toBeGreaterThan(40);
    const visit: string[] = [];
    while (missing.size) {
      const gain = (id: string) => [...menus.get(id)!].filter((x) => missing.has(x)).length;
      const best = [...menus.keys()].reduce((a, b) => (gain(b) > gain(a) ? b : a));
      visit.push(best);
      for (const x of menus.get(best)!) missing.delete(x);
    }
    const byId = new Map(raw.map((d) => [d.id, d]));
    const u = await person();
    const tool = await connect('v2', (await newToken(u)).token);
    /** dish id -> blocked for an allergy; one look per distinct saved list */
    const looked = new Map<string, Map<string, boolean>>();
    const blockedBy = async (word: string) => {
      const r = await as(u, 'PUT', '/api/profile', { allergens: [word] });
      expect(r.status, word).toBe(200);
      const key = JSON.stringify(r.json.user.allergens);
      expect(r.json.user.allergens.length, word).toBeGreaterThan(0);
      if (!looked.has(key)) {
        const seen = new Map<string, boolean>();
        for (const restaurant_id of visit)
          for (const d of (await tool('get_menu', { restaurant_id, include_ineligible: true }))
            .dishes)
            seen.set(
              d.dish_id,
              d.blocked_reasons.some((x: string) => x.startsWith('ALLERGEN_')),
            );
        looked.set(key, seen);
      }
      return looked.get(key)!;
    };
    const wrong: string[] = [];
    for (const [families, words] of USUAL)
      for (const word of words)
        for (const [id, blocked] of await blockedBy(word)) {
          const d = byId.get(id)!;
          if (blocked !== families.some((a) => has(d, a)))
            wrong.push(`${word}: ${d.name} ${blocked ? 'blocked' : 'ALLOWED'}`);
        }
    expect(wrong).toEqual([]);
    const allowed: string[] = [];
    for (const word of UNKNOWN)
      for (const [id, blocked] of await blockedBy(word))
        if (!blocked) allowed.push(`${word}: ${byId.get(id)!.name}`);
    expect(allowed).toEqual([]);
  }, 300_000);

  it('a known word next to an unknown one still blocks every dish', async () => {
    const tool = await connect(
      'v2',
      (await newToken(await person({ allergens: ['milk', 'constructor'] }))).token,
    );
    const { restaurants } = await tool('search_restaurants', { limit: 20 });
    expect(restaurants).toEqual([]);
  });
});

// ───────────── older than T18 and T11 ─────────────
// Every object inherits these names, so a plain object as an alias table would find them.
describe.each(['constructor', '__proto__', 'toString', 'valueOf', 'hasOwnProperty'])(
  'the word %j',
  (word) => {
    const signupWith = (over: Record<string, unknown>) =>
      call(h, 'POST', '/api/auth/signup', { body: goodSignup({ email: email(), ...over }) });
    const profileWith = async (over: Record<string, unknown>) =>
      as(await person(), 'PUT', '/api/profile', over);
    const evalWith = (over: Record<string, unknown>) =>
      call(h, 'POST', '/api/eval/token', { body: { diet: 'veg', allergens: [], ...over } });
    const planes = [
      ['signup', signupWith, 201],
      ['profile', profileWith, 200],
      ['evaluation token', evalWith, 200],
    ] as const;
    it.each(planes)('as a diet is a 400: %s', async (_, send) => {
      expect((await send({ diet: word })).status).toBe(400);
    });
    it.each(planes)('as an allergen is just an unknown one: %s', async (_, send, good) => {
      expect((await send({ allergens: [word] })).status).toBe(good);
    });
  },
);
