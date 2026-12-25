/** T11: a signed-up user's own MCP tokens: create, list, revoke, over the real app and with real SDK clients over HTTP. */
import { Client as ClientV2, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { Client as ClientV1 } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport as TransportV1 } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { serve } from '@hono/node-server';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sha256 } from '../src/auth/crypto.ts';
import { mintAgentToken } from '../src/auth/store.ts';
import { call, harness, signup, stopServer, type Harness } from './helpers.ts';

const PATH = '/api/auth/tokens';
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
  srv?.close();
  (srv as unknown as { closeAllConnections?: () => void })?.closeAllConnections?.();
  await h?.stop();
  await stopServer();
});

let n = 0;
const person = () =>
  signup(h, { email: `token${++n}@example.com`, diet: 'any', allergens: [], budget_inr: 5000 });
type P = Awaited<ReturnType<typeof person>>;
const create = (p: P, body: unknown = {}) =>
  call(h, 'POST', PATH, { cookie: p.sid, csrf: p.csrf, body });
const list = async (p: P) => (await call(h, 'GET', PATH, { cookie: p.sid })).json.tokens;
const revoke = (p: P, id: string) =>
  call(h, 'DELETE', `${PATH}/${id}`, { cookie: p.sid, csrf: p.csrf });
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
/** The status of a tools/list with this token on the real /mcp. */
const mcp = async (token: string) =>
  (
    await call(h, 'POST', '/mcp', {
      body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      headers: { ...bearer(token), accept: 'application/json, text/event-stream' },
    })
  ).status;

describe('create and list', () => {
  it('returns the token once, stores only its hash, and it works on /mcp as this user', async () => {
    const p = await person();
    const r = await create(p, { label: '  Claude Code, लैपटॉप ' });
    expect(r.status).toBe(201);
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(Object.keys(r.json).sort()).toEqual([
      'created_at',
      'expires_at',
      'id',
      'label',
      'token',
    ]);
    const { token, id } = r.json;
    expect(token).toMatch(/^tg_mcp_[A-Za-z0-9_-]{43}$/);
    expect(r.json.label).toBe('Claude Code, लैपटॉप');
    const days = (Date.parse(r.json.expires_at) - Date.parse(r.json.created_at)) / 86_400_000;
    expect(days).toBeCloseTo(30, 1); // 1 h of tolerance: a DST change in the database's time zone

    const row = (await h.pool.query('SELECT * FROM api_tokens WHERE id = $1', [id])).rows[0];
    expect(row).toMatchObject({ user_id: p.id, kind: 'mcp', scopes: ['mcp:tools'] });
    expect(row.token_hash.equals(sha256(token))).toBe(true);
    expect(JSON.stringify(row)).not.toContain(token);
    expect(h.logs.join('')).not.toContain(token.slice(7));

    expect((await list(p))[0].last_used_at).toBeNull();
    expect(await mcp(token)).toBe(200);
    const g = await call(h, 'GET', PATH, { cookie: p.sid });
    expect(g.json.tokens).toHaveLength(1);
    expect(Object.keys(g.json.tokens[0]).sort()).toEqual([
      'created_at',
      'expires_at',
      'id',
      'label',
      'last_used_at',
    ]);
    expect(g.json.tokens[0].last_used_at).toBeTruthy();
    expect(g.text).not.toContain(token);
    expect(g.text).not.toContain(sha256(token).toString('hex'));
    const audit = await h.pool.query(
      `SELECT detail FROM audit_log WHERE user_id = $1 AND kind = 'token_minted'`,
      [p.id],
    );
    expect(audit.rows).toEqual([{ detail: { token_id: id } }]);
  });

  it('lists neither agent nor evaluation tokens, and cannot revoke them', async () => {
    const p = await person();
    const agent = await mintAgentToken(h.pool, p.id, 300);
    const evalId = randomUUID();
    await h.pool.query(
      `INSERT INTO api_tokens (id, user_id, kind, token_hash, expires_at) VALUES ($1, $2, 'eval', $3, now() + interval '1 day')`,
      [evalId, p.id, sha256(evalId)],
    );
    expect(await list(p)).toEqual([]);
    for (const id of [agent.id, evalId]) expect((await revoke(p, id)).status).toBe(404);
    expect(await mcp(agent.token)).toBe(200);
  });

  it.each([
    ['too long', { label: 'x'.repeat(61) }],
    ['blank', { label: '  ' }],
    ['newline', { label: 'a\nb' }],
    ['NUL', { label: 'a\u0000b' }],
    ['C1 control', { label: 'a\u0085b' }],
    ['bidi override', { label: 'a\u202eb' }],
    ['only a zero-width space', { label: '\u200b' }],
    ['only a joiner', { label: '\u200d' }],
    ['only joiners and spaces', { label: '\u200c \u200d' }],
    ['only a soft hyphen', { label: '\u00ad' }],
    ['only a braille blank', { label: '\u2800' }],
    ['only a Hangul filler', { label: '\u3164' }],
    ['only a variation selector', { label: '\ufe0f' }],
    ['only tag characters', { label: '\u{e0041}\u{e007f}' }],
    ['only a combining mark', { label: '\u0301' }],
    ['a zero-width space inside', { label: 'Cur\u200bsor' }],
    ['a word joiner inside', { label: 'Cur\u2060sor' }],
    ['a Hangul filler inside', { label: 'Cur\u3164sor' }],
    ['a combining grapheme joiner inside', { label: 'Cur\u034fsor' }],
    ['tag characters after a letter', { label: 'a\u{e0041}\u{e007f}' }],
    ['a joiner after a space', { label: 'a \u200d b' }],
    ['two joiners in a row', { label: 'क्\u200d\u200dष' }],
    ['not a string', { label: 5 }],
    ['unknown key: scopes', { scopes: ['admin'] }],
    ['unknown key: user_id', { user_id: randomUUID() }],
    ['not an object', []],
  ])('refuses a bad request: %s', async (_n, body) => {
    const p = await person();
    expect((await create(p, body)).status).toBe(400);
    expect(await list(p)).toEqual([]);
  });

  it('ordinary names are kept exactly: joiners in Indian scripts and Persian, emoji of every kind', async () => {
    for (const names of [
      ['क्\u200dष लैपटॉप', 'র\u200c্যাম', 'അവന്\u200d', 'می\u200cخواهم', 'Zoë’s Mac (2)'],
      [
        '👩🏽\u200d💻',
        '❤\ufe0f\u200d🔥 home',
        '1\ufe0f\u20e3',
        '🏴\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f}',
        '7',
      ],
    ]) {
      const p = await person();
      for (const label of names) {
        const r = await create(p, { label });
        expect([r.status, r.json.label], label).toEqual([201, label]);
      }
    }
  });
});

describe('only the browser session, with the Origin check and the CSRF header', () => {
  it('no session, no CSRF header, a wrong one or a foreign Origin: refused, and nothing changes', async () => {
    const p = await person();
    const { id, token } = (await create(p)).json;
    const evil = { origin: 'https://evil.example' };
    const cookie = p.sid;
    for (const [method, path, body] of [
      ['POST', PATH, {}],
      ['DELETE', `${PATH}/${id}`, undefined],
    ] as const) {
      const go = async (o: Parameters<typeof call>[3]) =>
        (await call(h, method, path, { body, ...o })).status;
      expect(await go({}), method).toBe(401);
      expect(await go({ cookie }), method).toBe(403);
      expect(await go({ cookie, csrf: 'wrong' }), method).toBe(403);
      expect(await go({ cookie, csrf: p.csrf, headers: evil }), method).toBe(403);
    }
    expect((await call(h, 'GET', PATH)).status).toBe(401);
    expect((await call(h, 'GET', PATH, { cookie, headers: evil })).status).toBe(403);
    expect(await list(p)).toHaveLength(1);
    expect(await mcp(token)).toBe(200);
  });

  it('the token itself opens no cookie route: it cannot mint, list or revoke tokens, or touch the profile', async () => {
    const p = await person();
    const { id, token } = (await create(p)).json;
    for (const [method, path, body] of [
      ['POST', PATH, {}],
      ['GET', PATH, undefined],
      ['DELETE', `${PATH}/${id}`, undefined],
      ['GET', '/api/profile', undefined],
      ['PUT', '/api/profile', { budget_inr: 99_999 }],
      ['GET', '/api/web/orders', undefined],
      ['POST', '/api/chat', { message: 'hi' }],
      ['POST', '/api/auth/csrf', undefined],
      ['POST', '/api/auth/logout', undefined],
    ] as const) {
      const as = (o: object) => call(h, method, path, { body, ...o });
      expect((await as({ headers: bearer(token) })).status, path).toBe(401);
      expect((await as({ cookie: token })).status, path).toBe(401);
    }
    expect(await list(p)).toHaveLength(1);
  });
});

describe('revoke, isolation and expiry', () => {
  it("another user's token is the same 404 as an unknown id, and stays alive", async () => {
    const [a, b] = [await person(), await person()];
    const { id, token } = (await create(a)).json;
    expect(await list(b)).toEqual([]);
    const foreign = await revoke(b, id);
    expect(foreign.status).toBe(404);
    for (const other of [randomUUID(), 'not-a-uuid', '%00']) {
      const r = await revoke(b, other);
      expect([r.status, r.text], other).toEqual([404, foreign.text]);
    }
    expect(await mcp(token)).toBe(200);
    expect(await list(a)).toHaveLength(1);
  });

  it('a revoked token is refused on the very next call; the other one still works', async () => {
    const p = await person();
    const [x, y] = [(await create(p)).json, (await create(p)).json];
    expect(await mcp(x.token)).toBe(200);
    expect((await revoke(p, x.id)).status).toBe(200);
    expect(await mcp(x.token)).toBe(401);
    expect(await mcp(y.token)).toBe(200);
    expect((await list(p)).map((t: { id: string }) => t.id)).toEqual([y.id]);
    expect((await revoke(p, x.id)).status).toBe(404); // already gone
  });

  it('an expired token is refused, leaves the list and frees its place', async () => {
    const p = await person();
    const { id, token } = (await create(p)).json;
    for (let i = 0; i < 4; i++) expect((await create(p)).status).toBe(201);
    expect((await create(p)).status).toBe(409);
    await h.pool.query(
      `UPDATE api_tokens SET expires_at = now() - interval '1 second' WHERE id = $1`,
      [id],
    );
    expect(await mcp(token)).toBe(401);
    expect(await list(p)).toHaveLength(4);
    expect((await create(p)).status).toBe(201);
  });
});

describe('limits', () => {
  it('at most 5 active tokens, also when 8 are asked for at once; revoking one makes room; others are unaffected', async () => {
    const [p, other] = [await person(), await person()];
    const rs = await Promise.all(Array.from({ length: 8 }, () => create(p)));
    expect(rs.map((r) => r.status).sort()).toEqual([201, 201, 201, 201, 201, 409, 409, 409]);
    expect(rs.find((r) => r.status === 409)!.json.error.code).toBe('TOKEN_LIMIT');
    const mine = await list(p);
    expect(mine).toHaveLength(5);
    expect((await create(other)).status).toBe(201);
    await revoke(p, mine[0].id);
    expect((await create(p)).status).toBe(201);
  });

  it('10 creations an hour per user, however many were revoked in between', async () => {
    const [p, other] = [await person(), await person()];
    for (let i = 0; i < 10; i++) {
      const r = await create(p);
      expect(r.status).toBe(201);
      await revoke(p, r.json.id);
    }
    const r = await create(p);
    expect(r.status).toBe(429);
    expect(r.json.error.code).toBe('RATE_LIMITED');
    expect(r.headers.get('retry-after')).toBe('3600');
    expect(await list(p)).toEqual([]);
    expect((await create(other)).status).toBe(201);
  });
});

describe('a real MCP client with such a token', () => {
  interface Result {
    isError?: boolean;
    structuredContent?: Record<string, string>;
  }
  const init = (token: string) => ({ requestInit: { headers: bearer(token) } });
  const connect: Record<string, (token: string) => Promise<ClientV1 | ClientV2>> = {
    'SDK v1': async (token) => {
      const c = new ClientV1({ name: 'v1', version: '0' });
      await c.connect(new TransportV1(url, init(token)));
      return c;
    },
    'SDK v2': async (token) => {
      const c = new ClientV2(
        { name: 'v2', version: '0' },
        { versionNegotiation: { mode: 'auto' } },
      );
      await c.connect(new StreamableHTTPClientTransport(url, init(token)));
      return c;
    },
  };

  it.each(Object.keys(connect))('%s places an order, and is refused once revoked', async (sdk) => {
    const p = await person();
    const { id, token } = (await create(p, { label: sdk })).json;
    const c = await connect[sdk]!(token);
    const tool = async (name: string, args: Record<string, unknown> = {}) => {
      const r = (await c.callTool({ name, arguments: args })) as Result;
      expect(r.isError, `${name} ${JSON.stringify(r)}`).toBeFalsy();
      return r.structuredContent!;
    };
    const orders = async () =>
      (await h.pool.query('SELECT id FROM orders WHERE user_id = $1', [p.id])).rows;
    try {
      expect((await c.listTools()).tools).toHaveLength(8);
      const dish = (
        await h.pool.query(
          `SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id
            WHERE r.city = 'Bengaluru' AND r.is_open AND d.price_inr < 500 ORDER BY d.id LIMIT 1`,
        )
      ).rows[0].id;
      await tool('add_to_cart', { dish_id: dish });
      const { confirmation_id } = await tool('preview_order');
      const { order_id } = await tool('place_order', { confirmation_id });
      expect(await orders()).toEqual([{ id: order_id }]);

      await tool('add_to_cart', { dish_id: dish });
      const next = await tool('preview_order');
      expect((await revoke(p, id)).status).toBe(200);
      await expect(
        c.callTool({
          name: 'place_order',
          arguments: { confirmation_id: next.confirmation_id },
        }),
      ).rejects.toThrow();
      expect(await orders()).toHaveLength(1);
    } finally {
      await c.close().catch(() => undefined);
    }
    await expect(connect[sdk]!(token)).rejects.toThrow();
  });
});
