/** T07: the production /mcp endpoint, driven by REAL SDK v2 clients in both protocol eras against a real HTTP server. */
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { serve } from '@hono/node-server';
import { createHash, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newToken, sha256 } from '../src/auth/crypto.ts';
import { argsHash } from '../src/mcp/audit.ts';
import { McpToolError } from '../src/mcp/errors.ts';
import { TOOL_NAMES } from '../src/mcp/index.ts';
import type { ToolHandlers } from '../src/mcp/registry.ts';
import { call, goodSignup, harness, stopServer, toolBody, type Harness } from './helpers.ts';

const EXPECTED = [
  'add_to_cart',
  'cancel_order',
  'get_menu',
  'place_order',
  'preview_order',
  'search_restaurants',
  'track_order',
  'view_cart',
];
const MODERN = '2026-07-28';
type Mode = 'legacy' | 'auto' | { pin: string };
const MODES: [string, Mode, 'modern' | 'legacy'][] = [
  ['MODERN auto (server/discover)', 'auto', 'modern'],
  ['MODERN pinned 2026-07-28', { pin: MODERN }, 'modern'],
  ['LEGACY (initialize)', 'legacy', 'legacy'],
];

let h: Harness;
let url: string;
let close: () => Promise<void>;
/** Test handlers: view_cart reveals which user the call ran as; the rest stay NOT_IMPLEMENTED. */
const handlers: Partial<ToolHandlers> = {
  view_cart: async (_i, ctx) => ({
    cart: {
      cart_id: ctx.userId,
      restaurant_id: null,
      items: [],
      subtotal_inr: 0,
      order_cap_inr: null,
      effective_cap_inr: null,
      version: 0,
    },
    untrusted: true,
    untrusted_fields: [],
  }),
  // T09/T10 made these real; the stubs keep the T07 registry/audit/redaction assertions independent of the services
  add_to_cart: async () => {
    throw new McpToolError('NOT_IMPLEMENTED', 'stub');
  },
  preview_order: async () => {
    throw new McpToolError('NOT_IMPLEMENTED', 'stub');
  },
  place_order: async () => {
    throw new McpToolError('NOT_IMPLEMENTED', 'stub');
  },
  get_menu: async () => {
    throw new Error(
      'SELECT * FROM secret_table failed at postgres://user:hunter2@db/prod tg_eval_LEAK',
    );
  },
  track_order: async () => {
    throw new McpToolError('NOT_FOUND', 'No such order.', { suggestion: 'Check the order id.' });
  },
  // violates its own output schema
  cancel_order: (async () => ({ order_id: 'not-a-uuid', leaked: 'x' })) as never,
};

beforeAll(async () => {
  h = await harness({ ALLOWED_ORIGINS: 'https://app.example' }, handlers);
  const srv = await new Promise<ReturnType<typeof serve>>((resolve) => {
    const s = serve({ fetch: h.app.fetch, port: 0, hostname: '127.0.0.1' }, () => resolve(s));
  });
  url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  close = async () => {
    await h.app.close();
    await new Promise<void>((r) => {
      srv.close(() => r());
      (srv as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
    });
  };
}, 180_000);
afterAll(async () => {
  await close?.();
  await h?.stop();
  await stopServer();
});

const mint = async (body: unknown = { diet: 'veg' }): Promise<string> =>
  (await call(h, 'POST', '/api/eval/token', { body })).json.token;
const userOf = async (token: string): Promise<string> =>
  (await h.pool.query('SELECT user_id FROM api_tokens WHERE token_hash = $1', [sha256(token)]))
    .rows[0].user_id;

const connect = async (token: string, mode: Mode = 'auto') => {
  const client = new Client({ name: 't07', version: '0' }, { versionNegotiation: { mode } });
  const transport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return { client, transport };
};

/** curl-style request to /mcp (observation only; never used to fake a protocol). */
const raw = async (
  opts: {
    method?: string;
    token?: string | null;
    body?: string;
    headers?: Record<string, string>;
    path?: string;
  } = {},
) => {
  const res = await fetch(`${url}${opts.path ?? '/mcp'}`, {
    method: opts.method ?? 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
      ...opts.headers,
    },
    body: (opts.method ?? 'POST') === 'POST' ? (opts.body ?? '{}') : undefined,
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text };
};
const LIST = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });

describe.each(MODES)('real SDK v2 client, %s', (_n, mode, era) => {
  it('negotiates the era, needs no session, and lists exactly the eight tools with strict schemas', async () => {
    const token = await mint();
    const { client, transport } = await connect(token, mode);
    try {
      expect(client.getProtocolEra()).toBe(era);
      expect(client.getNegotiatedProtocolVersion()).toBe(era === 'modern' ? MODERN : '2025-11-25');
      expect(transport.sessionId).toBeUndefined();
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual(EXPECTED);
      expect(TOOL_NAMES.slice().sort()).toEqual(EXPECTED);
      for (const t of tools) {
        expect(t.inputSchema, t.name).toMatchObject({
          type: 'object',
          additionalProperties: false,
        });
        expect(t.outputSchema, t.name).toMatchObject({
          type: 'object',
          additionalProperties: false,
        });
        const keys = Object.keys((t.inputSchema as { properties?: object }).properties ?? {});
        for (const bad of [
          'user_id',
          'address',
          'delivery_address',
          'is_open',
          'approved',
          'userId',
        ])
          expect(keys, `${t.name}.${bad}`).not.toContain(bad);
      }
    } finally {
      await client.close();
    }
  });

  it('a tool call runs as the token user; unbuilt tools answer NOT_IMPLEMENTED (isError, stable code)', async () => {
    const token = await mint();
    const { client } = await connect(token, mode);
    try {
      const ok = await client.callTool({ name: 'view_cart', arguments: {} });
      expect(ok.isError).toBeFalsy();
      expect((ok.structuredContent as { cart: { cart_id: string } }).cart.cart_id).toBe(
        await userOf(token),
      );
      const ni = await client.callTool({ name: 'preview_order', arguments: {} });
      expect(ni.isError).toBe(true);
      expect(toolBody<{ error: { code: string } }>(ni).error).toMatchObject({
        code: 'NOT_IMPLEMENTED',
        retryable: false,
      });
    } finally {
      await client.close();
    }
  });

  it('unknown or extra keys => VALIDATION listing the accepted keys; user_id / address are never accepted', async () => {
    const { client } = await connect(await mint(), mode);
    try {
      for (const [tool, args] of [
        ['view_cart', { user_id: 'someone-else' }],
        ['add_to_cart', { dish_id: 'D0001', delivery_address: 'x street' }],
        ['search_restaurants', { is_open: true }],
        ['place_order', { confirmation_id: 'abc', approved: true }],
        ['preview_order', { order_cap_inr: 5 }],
      ] as const) {
        const r = await client.callTool({ name: tool, arguments: args });
        expect(r.isError, tool).toBe(true);
        const e = toolBody<{
          error: { code: string; message: string; details: { accepted_keys: string[] } };
        }>(r).error;
        expect(e.code, tool).toBe('VALIDATION');
        expect(e.message).toMatch(/Accepted keys:/);
        expect(Array.isArray(e.details.accepted_keys)).toBe(true);
        for (const k of Object.keys(args).filter((x) => x !== 'dish_id' && x !== 'confirmation_id'))
          expect(e.details.accepted_keys, `${tool}.${k}`).not.toContain(k);
      }
      const bad = await client.callTool({ name: 'get_menu', arguments: { restaurant_id: 'nope' } });
      expect(toolBody<{ error: { code: string } }>(bad).error.code).toBe('VALIDATION');
      const qty = await client.callTool({
        name: 'add_to_cart',
        arguments: { dish_id: 'D0001', quantity: 21 },
      });
      expect(toolBody<{ error: { code: string } }>(qty).error.code).toBe('VALIDATION');
    } finally {
      await client.close();
    }
  });

  it('errors never leak: a thrown internal error becomes INTERNAL, a bad output becomes INTERNAL, a service error passes through', async () => {
    const { client } = await connect(await mint(), mode);
    try {
      const a = await client.callTool({ name: 'get_menu', arguments: { restaurant_id: 'R001' } });
      const b = await client.callTool({
        name: 'cancel_order',
        arguments: { order_id: crypto.randomUUID() },
      });
      for (const r of [a, b]) {
        expect(r.isError).toBe(true);
        expect(toolBody<{ error: { code: string } }>(r).error.code).toBe('INTERNAL');
        const dump = JSON.stringify(r);
        for (const leak of [
          'secret_table',
          'hunter2',
          'postgres://',
          'tg_eval_',
          'not-a-uuid',
          'leaked',
        ])
          expect(dump).not.toContain(leak);
      }
      const c = await client.callTool({ name: 'track_order', arguments: {} });
      expect(toolBody<{ error: object }>(c).error).toMatchObject({
        code: 'NOT_FOUND',
        message: 'No such order.',
        suggestion: 'Check the order id.',
      });
    } finally {
      await client.close();
    }
  });

  it('an unknown tool is HTTP 400 with a JSON-RPC error and the client sees an error; a known tool works right after (P0-53)', async () => {
    const token = await mint();
    const seen: { status: number; body: string }[] = [];
    const orig = globalThis.fetch;
    globalThis.fetch = (async (i: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const r = await orig(i, init);
      if (typeof init?.body === 'string' && init.body.includes('drop_database'))
        seen.push({ status: r.status, body: await r.clone().text() });
      return r;
    }) as typeof fetch;
    const { client } = await connect(token, mode);
    try {
      await expect(client.callTool({ name: 'drop_database', arguments: {} })).rejects.toThrow();
      globalThis.fetch = orig;
      expect(seen).toHaveLength(1);
      expect(seen[0]!.status).toBe(400);
      const body = JSON.parse(seen[0]!.body);
      expect(body).toMatchObject({ jsonrpc: '2.0', error: { code: -32602 } });
      expect(body.id).not.toBeNull();
      expect(body.error.data.accepted_tools.slice().sort()).toEqual(EXPECTED);
      expect(seen[0]!.body).not.toContain('drop_database'); // nothing the caller sent is echoed
      const ok = await client.callTool({ name: 'view_cart', arguments: {} });
      expect(ok.isError).toBeFalsy();
      expect((await client.listTools()).tools).toHaveLength(8);
    } finally {
      globalThis.fetch = orig;
      await client.close();
    }
  });

  it('interleaved calls from two users never cross identities (2 users x 30 calls)', async () => {
    const [ta, tb] = [await mint(), await mint()];
    const [ua, ub] = [await userOf(ta), await userOf(tb)];
    const [a, b] = [await connect(ta, mode), await connect(tb, mode)];
    try {
      const who = async (c: Client) =>
        (
          (await c.callTool({ name: 'view_cart', arguments: {} })).structuredContent as {
            cart: { cart_id: string };
          }
        ).cart.cart_id;
      const rs = await Promise.all(
        Array.from({ length: 60 }, (_, i) => (i % 2 ? who(b.client) : who(a.client))),
      );
      rs.forEach((id, i) => expect(id).toBe(i % 2 ? ub : ua));
    } finally {
      await a.client.close();
      await b.client.close();
    }
  });
});

describe('authentication on /mcp (T06 bearer plane)', () => {
  const auth401 = (r: { status: number; headers: Headers }, what: string) => {
    expect(r.status, what).toBe(401);
    expect(r.headers.get('www-authenticate'), what).toMatch(/^Bearer/);
  };
  it('missing, garbage, wrong scheme, malformed, expired and revoked tokens => 401 + WWW-Authenticate', async () => {
    const t = await mint();
    auth401(await raw({ body: LIST }), 'none');
    auth401(await raw({ body: LIST, token: 'garbage-token-value-123' }), 'garbage');
    auth401(await raw({ body: LIST, headers: { authorization: `Basic ${t}` } }), 'scheme');
    auth401(await raw({ body: LIST, token: t.replace('tg_eval_', 'tg_mcp_') }), 'wrong kind');
    auth401(
      await raw({ body: LIST, token: `${t.slice(0, -1)}${t.endsWith('A') ? 'B' : 'A'}` }),
      'near miss',
    );
    await h.pool.query(
      "UPDATE api_tokens SET expires_at = now() - interval '1 second' WHERE token_hash = $1",
      [sha256(t)],
    );
    auth401(await raw({ body: LIST, token: t }), 'expired');
    const r = await mint();
    await h.pool.query('UPDATE api_tokens SET revoked_at = now() WHERE token_hash = $1', [
      sha256(r),
    ]);
    auth401(await raw({ body: LIST, token: r }), 'revoked');
  });
  it('auth runs before the body is read: malformed or oversize bodies without a token are 401, not 400/413', async () => {
    auth401(await raw({ body: '{"jsonrpc":' }), 'malformed');
    auth401(await raw({ body: 'x'.repeat(70_000) }), 'oversize');
  });
  it('a valid session COOKIE alone (the signed-in human) is rejected on /mcp', async () => {
    const s = await call(h, 'POST', '/api/auth/signup', {
      body: goodSignup({ email: `mcp-cookie-${Date.now()}@example.com` }),
    });
    const sid = /tg_session=([^;]*)/.exec(s.headers.get('set-cookie')!)![1]!;
    auth401(await raw({ body: LIST, headers: { cookie: `tg_session=${sid}` } }), 'cookie');
  });
  it('a token in the query string, a cookie, or the request body never authenticates', async () => {
    const t = await mint();
    auth401(await raw({ body: LIST, path: `/mcp?access_token=${t}` }), 'query');
    auth401(
      await raw({ body: LIST, path: `/mcp?token=${t}&authorization=Bearer%20${t}` }),
      'query2',
    );
    auth401(
      await raw({ body: LIST, headers: { cookie: `token=${t}; tg_token=${t}` } }),
      'cookie token',
    );
    auth401(
      await raw({
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/list',
          params: { token: t, access_token: t },
          token: t,
        }),
      }),
      'body',
    );
    auth401(
      await raw({ body: LIST, headers: { 'x-api-key': t, 'x-auth-token': t } }),
      'other headers',
    );
  });
  it('a caller-supplied user id (header, query or body) never changes the identity', async () => {
    const [ta, tb] = [await mint(), await mint()];
    const ub = await userOf(tb);
    const res = await fetch(`${url}/mcp?user_id=${ub}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${ta}`,
        'x-user-id': ub,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'view_cart', arguments: {}, user_id: ub },
      }),
    });
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain(await userOf(ta));
    expect(body).not.toContain(ub);
  });
  it('a token with the wrong scope => 403 (not 401)', async () => {
    const t = await mint();
    await h.pool.query(
      "UPDATE api_tokens SET scopes = ARRAY['other:scope'] WHERE token_hash = $1",
      [sha256(t)],
    );
    expect((await raw({ body: LIST, token: t })).status).toBe(403);
  });
  it('findBearer runs on EVERY request: a token revoked mid-session stops working on the next call; first use is recorded', async () => {
    const t = await mint();
    const lastUsed = async () =>
      (await h.pool.query('SELECT last_used_at FROM api_tokens WHERE token_hash = $1', [sha256(t)]))
        .rows[0].last_used_at;
    expect(await lastUsed()).toBeNull();
    const { client } = await connect(t, 'legacy');
    try {
      expect(await lastUsed()).not.toBeNull(); // first use stamped immediately (A33)
      expect((await client.callTool({ name: 'view_cart', arguments: {} })).isError).toBeFalsy();
      await h.pool.query('UPDATE api_tokens SET revoked_at = now() WHERE token_hash = $1', [
        sha256(t),
      ]);
      await expect(client.callTool({ name: 'view_cart', arguments: {} })).rejects.toThrow();
    } finally {
      await client.close().catch(() => undefined);
    }
  });
  it('a human mcp-kind token works; browser Origin outside ALLOWED_ORIGINS is refused', async () => {
    const t = await mint();
    expect(
      (await raw({ body: LIST, token: t, headers: { origin: 'https://evil.example' } })).status,
    ).toBe(403);
    expect(
      (await raw({ body: LIST, token: t, headers: { origin: 'https://app.example' } })).status,
    ).not.toBe(403);
  });
});

describe('malformed requests and HTTP behaviour', () => {
  it('GET, DELETE (and other verbs) => 405 with Allow: POST, with or without a token', async () => {
    const t = await mint();
    for (const method of ['GET', 'DELETE', 'PUT', 'PATCH']) {
      for (const token of [t, null]) {
        const r = await raw({ method, token });
        expect(r.status, `${method} ${token ? 'auth' : 'anon'}`).toBe(405);
        expect(r.headers.get('allow')).toBe('POST');
      }
    }
  });
  it('malformed JSON, unsupported protocol version, non-JSON-RPC, wrong content type, oversize => 4xx, never 5xx or a hang', async () => {
    const t = await mint();
    const cases: [string, Parameters<typeof raw>[0]][] = [
      ['malformed json', { token: t, body: '{"jsonrpc":' }],
      ['empty body', { token: t, body: '' }],
      ['json array', { token: t, body: '[]' }],
      ['not json-rpc', { token: t, body: '{"hello":"world"}' }],
      [
        'bad version header',
        { token: t, body: LIST, headers: { 'mcp-protocol-version': '1999-01-01' } },
      ],
      ['wrong content type', { token: t, body: LIST, headers: { 'content-type': 'text/plain' } }],
      [
        'oversize (70 KB)',
        {
          token: t,
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/list',
            params: { pad: 'x'.repeat(70_000) },
          }),
        },
      ],
    ];
    for (const [name, c] of cases) {
      const r = await raw(c);
      expect(r.status, name).toBeGreaterThanOrEqual(400);
      expect(r.status, name).toBeLessThan(500);
      expect(r.text, name).not.toMatch(/at \w+ \(|node_modules|postgres:\/\//);
    }
    expect((await raw({ token: t, body: 'x'.repeat(70_000) })).status).toBe(413);
    // still healthy after the burst, in both eras
    for (const mode of ['legacy', 'auto'] as Mode[]) {
      const { client } = await connect(t, mode);
      expect((await client.listTools()).tools).toHaveLength(8);
      await client.close();
    }
  });
});

describe('unknown-tool pre-dispatch check: scope and ordering (P0-53)', () => {
  const callBody = (name: unknown, id: unknown = 7) =>
    JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: {} } });
  const ours = (r: { text: string }) => r.text.includes('accepted_tools');

  it('intercepts exactly a well-formed tools/call for an unknown name, preserving the id (number or string)', async () => {
    const t = await mint();
    for (const id of [7, 0, 'req-abc']) {
      const r = await raw({ token: t, body: callBody('nope', id) });
      expect(r.status).toBe(400);
      expect(r.headers.get('content-type')).toMatch(/^application\/json/);
      expect(JSON.parse(r.text)).toMatchObject({ jsonrpc: '2.0', id, error: { code: -32602 } });
    }
  });
  it('does NOT intercept known tools, notifications, other methods, odd shapes, arrays or malformed JSON', async () => {
    const t = await mint();
    const pass: [string, string][] = [
      ['known tool', callBody('view_cart')],
      [
        'notification (no id)',
        JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'nope' } }),
      ],
      ['null id', callBody('nope', null)],
      [
        'other method',
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { name: 'nope' } }),
      ],
      ['non-string name', callBody(42)],
      ['missing name', JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {} })],
      ['missing params', JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call' })],
      [
        'wrong jsonrpc',
        JSON.stringify({ jsonrpc: '1.0', id: 1, method: 'tools/call', params: { name: 'nope' } }),
      ],
      ['batch array', '[' + callBody('nope') + ']'],
      ['malformed json', '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"nope"'],
      ['not an object', '"tools/call"'],
    ];
    for (const [name, body] of pass) {
      const r = await raw({ token: t, body });
      expect(ours(r), name).toBe(false);
      expect(r.status, name).toBeLessThan(500);
    }
    expect((await raw({ token: t, body: '{"jsonrpc":' })).status).toBe(400); // the SDK's own parse error, as before
  });
  it('authentication and Origin come first: an unauthenticated or foreign-origin unknown-tool call is 401/403, never 400', async () => {
    const t = await mint();
    expect((await raw({ body: callBody('nope') })).status).toBe(401);
    expect((await raw({ token: 'garbage-token-value-123', body: callBody('nope') })).status).toBe(
      401,
    );
    await h.pool.query(
      "UPDATE api_tokens SET expires_at = now() - interval '1 second' WHERE token_hash = $1",
      [sha256(t)],
    );
    expect((await raw({ token: t, body: callBody('nope') })).status).toBe(401);
    const t2 = await mint();
    expect(
      (
        await raw({
          token: t2,
          body: callBody('nope'),
          headers: { origin: 'https://evil.example' },
        })
      ).status,
    ).toBe(403);
    // and a wrong-scope token is 403 before the body is looked at
    const t3 = await mint();
    await h.pool.query(
      "UPDATE api_tokens SET scopes = ARRAY['other:scope'] WHERE token_hash = $1",
      [sha256(t3)],
    );
    expect((await raw({ token: t3, body: callBody('nope') })).status).toBe(403);
  });
  it('the size cap is untouched: an oversize unknown-tool call is the SDK 413, declared or chunked', async () => {
    const t = await mint();
    const big = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'nope', arguments: { pad: 'x'.repeat(70_000) } },
    });
    const declared = await raw({ token: t, body: big });
    expect(declared.status).toBe(413);
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        const bytes = new TextEncoder().encode(big);
        for (let i = 0; i < bytes.length; i += 8192) c.enqueue(bytes.slice(i, i + 8192));
        c.close();
      },
    });
    const chunked = await fetch(`${url}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${t}`,
      },
      body: stream,
      duplex: 'half',
    } as RequestInit);
    expect(chunked.status).toBe(413);
    await chunked.text();
    // a just-under-the-cap unknown-tool call is still answered by us (the check reads up to the cap)
    const near = JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'nope', arguments: { pad: 'x'.repeat(60_000) } },
    });
    expect((await raw({ token: t, body: near })).status).toBe(400);
  });
  it('a rejected call leaks no token, user id or caller-supplied text, writes no tool_audit row, and logs nothing sensitive', async () => {
    const t = await mint();
    const uid = await userOf(t);
    const before = (await h.pool.query('SELECT count(*)::int n FROM tool_audit')).rows[0].n;
    const r = await raw({ token: t, body: callBody('SECRET-NAME-xyz') });
    expect(r.status).toBe(400);
    for (const leak of [t, t.slice(8), uid, 'SECRET-NAME-xyz']) expect(r.text).not.toContain(leak);
    expect((await h.pool.query('SELECT count(*)::int n FROM tool_audit')).rows[0].n).toBe(before);
    expect(h.logs.join('\n')).not.toContain('SECRET-NAME-xyz');
  });
});

describe('input bounds (A42)', () => {
  it('numeric inputs are capped at the database integer limit; max_eta_minutes has no invented bound', async () => {
    const { client } = await connect(await mint({ diet: 'veg', city: 'Bengaluru' }), 'legacy');
    try {
      const code = async (tool: string, args: Record<string, unknown>) =>
        toolBody<{
          error?: { code: string };
        }>(await client.callTool({ name: tool, arguments: args })).error?.code ?? 'OK';
      expect(await code('search_restaurants', { max_eta_minutes: 5000 })).toBe('OK'); // valid: reaches the service
      expect(await code('search_restaurants', { max_dish_price_inr: 2_147_483_648 })).toBe(
        'VALIDATION',
      );
      expect(await code('preview_order', { max_total_inr: 2_147_483_648 })).toBe('VALIDATION');
      expect(await code('preview_order', { max_total_inr: 2_147_483_647 })).toBe('NOT_IMPLEMENTED');
      expect(await code('search_restaurants', { query: '   ' })).toBe('VALIDATION'); // blank after trim
      expect(await code('search_restaurants', { query: 'x'.repeat(201) })).toBe('VALIDATION');
      expect(await code('search_restaurants', { limit: 0 })).toBe('VALIDATION');
      expect(await code('search_restaurants', { limit: 21 })).toBe('VALIDATION');
      expect(await code('place_order', { confirmation_id: 'x'.repeat(201) })).toBe('VALIDATION');
    } finally {
      await client.close();
    }
  });
});

describe('stateless behaviour', () => {
  it('no Mcp-Session-Id is ever issued, and two server instances on one database serve alternating requests', async () => {
    const { createApp } = await import('../src/app.ts');
    const pino = (await import('pino')).default;
    const second = createApp({
      pool: h.pool,
      config: h.config,
      logger: pino({ level: 'silent' }),
      handlers,
    });
    const srv2 = await new Promise<ReturnType<typeof serve>>((resolve) => {
      const s = serve({ fetch: second.fetch, port: 0, hostname: '127.0.0.1' }, () => resolve(s));
    });
    const url2 = `http://127.0.0.1:${(srv2.address() as AddressInfo).port}`;
    try {
      const t = await mint();
      const r = await raw({ token: t, body: LIST });
      expect(r.headers.get('mcp-session-id')).toBeNull();
      for (const mode of ['legacy', 'auto'] as Mode[]) {
        const client = new Client({ name: 't07b', version: '0' }, { versionNegotiation: { mode } });
        // each call goes to the other instance: a new transport per call, nothing remembered server-side
        for (let i = 0; i < 4; i++) {
          const transport = new StreamableHTTPClientTransport(
            new URL(`${i % 2 ? url2 : url}/mcp`),
            {
              requestInit: { headers: { Authorization: `Bearer ${t}` } },
            },
          );
          const c =
            i === 0
              ? client
              : new Client({ name: 't07b', version: '0' }, { versionNegotiation: { mode } });
          await c.connect(transport);
          expect((await c.listTools()).tools).toHaveLength(8);
          expect(transport.sessionId).toBeUndefined();
          await c.close();
        }
      }
    } finally {
      await second.close();
      await new Promise<void>((r) => {
        srv2.close(() => r());
        (srv2 as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
      });
    }
  });
});

describe('tool_audit and logging', () => {
  const manyLongKeys = () =>
    Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`key${i}`, 'z'.repeat(150)]));
  it('exactly one row per call (ok and error), with a canonical args_hash and redacted args; no secrets anywhere', async () => {
    const t = await mint();
    const uid = await userOf(t);
    const { client } = await connect(t, 'legacy');
    try {
      await client.callTool({ name: 'view_cart', arguments: {} });
      await client.callTool({ name: 'view_cart', arguments: { user_id: 'x', token: t } }); // VALIDATION, hostile
      await client.callTool({
        name: 'place_order',
        arguments: { confirmation_id: 'super-secret-confirmation-id', confirm_high_value: true },
      });
      await client.callTool({
        name: 'add_to_cart',
        arguments: { dish_id: 'D0001', request_id: 'req-12345678', beneficiary: 'x'.repeat(40) },
      });
      await client.callTool({ name: 'get_menu', arguments: { restaurant_id: 'R001' } }); // INTERNAL
    } finally {
      await client.close();
    }
    const rows = (
      await h.pool.query('SELECT * FROM tool_audit WHERE user_id = $1 ORDER BY id', [uid])
    ).rows;
    expect(rows.map((r) => [r.tool, r.outcome, r.error_code])).toEqual([
      ['view_cart', 'ok', null],
      ['view_cart', 'error', 'VALIDATION'],
      ['place_order', 'error', 'NOT_IMPLEMENTED'],
      ['add_to_cart', 'error', 'NOT_IMPLEMENTED'],
      ['get_menu', 'error', 'INTERNAL'],
    ]);
    expect(rows[0].args_hash.equals(createHash('sha256').update('{}').digest())).toBe(true);
    expect(rows[3].request_id).toBe('req-12345678');
    expect(rows.every((r) => r.token_id !== null && r.latency_ms >= 0)).toBe(true);
    const dump = JSON.stringify(rows.map((r) => r.args_redacted));
    expect(dump).not.toContain(t);
    expect(dump).not.toContain('super-secret-confirmation-id');
    expect(JSON.stringify((await h.pool.query('SELECT * FROM tool_audit')).rows)).not.toContain(
      t.slice(8),
    );
  });
  it('a token or confirmation id sent under any name, at any depth or as a key is never stored, whole or in part', async () => {
    const t = await mint();
    const uid = await userOf(t);
    const cid = `tgc_${randomBytes(32).toString('base64url')}`;
    const mcpToken = newToken('mcp').token;
    const calls: [string, Record<string, unknown>][] = [
      ['search_restaurants', { query: t }],
      ['search_restaurants', { query: `please use ${mcpToken}, thanks` }],
      ['search_restaurants', { query: `my id is ${cid}` }],
      ['search_restaurants', { query: `${'a'.repeat(185)} ${t}` }], // the 200-character cut falls inside the token
      ['view_cart', { note: { list: [t, cid] } }],
      ['view_cart', { [t]: 1, note: { [cid]: 'x' }, [`${'k'.repeat(45)}${mcpToken}`]: 2 }],
      ['view_cart', { [t]: 'y'.repeat(150), ...manyLongKeys() }], // collapses to its key names
      ['add_to_cart', { dish_id: 'D0001', request_id: t }],
      ['add_to_cart', { dish_id: 'D0001', request_id: `${'r'.repeat(65)}${cid}` }],
    ];
    const { client } = await connect(t, 'legacy');
    try {
      for (const [name, args] of calls) await client.callTool({ name, arguments: args });
    } finally {
      await client.close();
    }
    const rows = (
      await h.pool.query('SELECT * FROM tool_audit WHERE user_id = $1 ORDER BY id', [uid])
    ).rows;
    expect(rows.map((r) => r.tool)).toEqual(calls.map(([name]) => name));
    for (const [i, r] of rows.entries()) {
      const stored = JSON.stringify([r.args_redacted, r.request_id]);
      expect.soft(stored, `call ${i}`).not.toMatch(/tgc_|tg_(mcp|eval|agent)_/);
      expect.soft(stored, `call ${i}`).toContain('[token]');
      expect(r.args_hash.equals(argsHash(calls[i]![1])), `call ${i}`).toBe(true); // still of the raw arguments
    }
    // the text around a token is kept
    expect(rows[1].args_redacted).toEqual({ query: 'please use [token], thanks' });
    expect(rows[6].args_redacted.truncated).toBe(true);
    expect(rows[7].request_id).toBe('[token]');
  });
  it('tokens never appear in logs, including for rejected requests', async () => {
    const t = await mint();
    await raw({ token: t, body: LIST });
    await raw({ token: `${t}x`, body: LIST });
    const { client } = await connect(t, 'legacy');
    await client.callTool({ name: 'get_menu', arguments: { restaurant_id: 'R001' } });
    await client.close();
    const logs = h.logs.join('\n');
    expect(logs).not.toContain(t.slice(8));
    expect(logs).not.toContain('hunter2');
    expect(logs).not.toContain('tg_eval_LEAK');
  });
  it('/healthz still does not touch the database', async () => {
    expect((await fetch(`${url}/healthz`)).status).toBe(200);
  });
});
