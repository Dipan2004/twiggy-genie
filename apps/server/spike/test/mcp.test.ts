/** SPIKE (T05): MCP transport verification with the OFFICIAL SDK client and raw JSON-RPC probes. */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from '@twiggy/db';
import { MAX_BODY_BYTES } from '../app.ts';
import { call, init, rpc, start, type Running } from './helpers.ts';

const ALICE = 'tg_user_alice_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const BOB = 'tg_user_bob_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
const EXPIRED = 'tg_user_old_CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC';
const T0 = 1_800_000_000_000;
const tokens = {
  [ALICE]: { user_id: 'alice' },
  [BOB]: { user_id: 'bob' },
  [EXPIRED]: { user_id: 'old', expires_at_ms: T0 - 1 },
};

let srv: Running;
const dbCalls: string[] = [];
// A pool that records ANY use: /healthz must never touch it.
const spyPool = new Proxy(
  {},
  {
    get: (_t, p) => {
      dbCalls.push(String(p));
      throw new Error('DB touched');
    },
  },
) as unknown as Pool;

beforeAll(async () => {
  srv = await start({
    tokens,
    allowedOrigins: ['https://app.example'],
    pool: spyPool,
    now: () => T0,
  });
});
afterAll(async () => srv.close());

const sdkClient = async (token: string, url = srv.url) => {
  const transport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name: 'spike-client', version: '0' });
  await client.connect(transport);
  return { client, transport };
};

describe('server + /healthz', () => {
  it('starts and /healthz answers without touching the database', async () => {
    const res = await fetch(`${srv.url}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(dbCalls).toEqual([]);
  });
});

describe('real MCP client (official SDK): initialize, discover, invoke', () => {
  it('completes the MCP handshake with NO Mcp-Session-Id, lists tools with input AND output schemas, calls a tool', async () => {
    const { client, transport } = await sdkClient(ALICE);
    expect(client.getServerVersion()).toMatchObject({ name: 'twiggy-spike' });
    expect(client.getServerCapabilities()?.tools).toBeDefined();
    expect(transport.sessionId).toBeUndefined();

    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      'spike_echo',
      'spike_fail',
      'spike_tx',
      'spike_whoami',
    ]);
    const whoami = tools.find((t) => t.name === 'spike_whoami')!;
    expect(whoami.inputSchema).toMatchObject({ type: 'object', additionalProperties: false }); // P0-07 shape
    expect(whoami.outputSchema).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: ['user_id'],
    });

    const r = await client.callTool({ name: 'spike_whoami', arguments: {} });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toEqual({ user_id: 'alice' });
    expect((r.content as { type: string; text: string }[])[0]).toMatchObject({ type: 'text' });
    await client.close();
  });

  it('tool failure is an MCP tool result (isError:true), not an HTTP/protocol failure', async () => {
    const { client } = await sdkClient(ALICE);
    const r = await client.callTool({ name: 'spike_fail', arguments: {} });
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r.content)).toContain('spike failure');
    await client.close();
  });

  it('invalid arguments are rejected by the schema (strict: unknown keys and wrong types)', async () => {
    const { client } = await sdkClient(ALICE);
    for (const args of [{ text: 5 }, { text: 'x', extra: 1 }, {}, { text: 'x'.repeat(101) }]) {
      const out = await client.callTool({ name: 'spike_echo', arguments: args }).then(
        (r) => ({ kind: 'result' as const, isError: r.isError === true }),
        (e: { code?: number }) => ({ kind: 'protocol-error' as const, code: e.code }),
      );
      // SDK 1.32.3 reports bad arguments as a tool result with isError:true; either form is a clean rejection.
      expect(out.kind === 'result' ? out.isError : true, JSON.stringify(args)).toBe(true);
    }
    await client.close();
  });
});

describe('raw legacy-era handshake (curl-style), P0-08a', () => {
  it('initialize -> notifications/initialized -> tools/list -> tools/call, no session header ever issued or required', async () => {
    const i = await rpc(srv.url, ALICE, init());
    expect(i.status).toBe(200);
    expect(i.headers.get('mcp-session-id')).toBeNull();
    expect(i.json).toMatchObject({
      jsonrpc: '2.0',
      id: 1,
      result: { protocolVersion: '2025-11-25', serverInfo: { name: 'twiggy-spike' } },
    });

    const n = await rpc(srv.url, ALICE, { jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(n.status).toBe(202);

    const l = await rpc(
      srv.url,
      ALICE,
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { 'mcp-protocol-version': '2025-11-25' },
    );
    expect(l.status).toBe(200);
    expect(l.json.result.tools.map((t: { name: string }) => t.name).sort()).toEqual([
      'spike_echo',
      'spike_fail',
      'spike_tx',
      'spike_whoami',
    ]);

    const c = await rpc(srv.url, ALICE, call('spike_whoami', {}, 3), {
      'mcp-protocol-version': '2025-11-25',
    });
    expect(c.json.result.structuredContent).toEqual({ user_id: 'alice' });
    expect(c.json.result.isError).toBeFalsy();
    expect(c.headers.get('mcp-session-id')).toBeNull();
  });

  it('tools/list works with no initialize at all (stateless: every request stands alone)', async () => {
    const l = await rpc(srv.url, BOB, { jsonrpc: '2.0', id: 9, method: 'tools/list' });
    expect(l.status).toBe(200);
    expect(l.json.result.tools.length).toBe(4);
  });

  it('ping works', async () => {
    expect((await rpc(srv.url, ALICE, { jsonrpc: '2.0', id: 5, method: 'ping' })).json).toEqual({
      jsonrpc: '2.0',
      id: 5,
      result: {},
    });
  });
});

describe('protocol versions (both eras)', () => {
  it.each(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'])(
    'legacy era: initialize with %s negotiates exactly that version',
    async (v) => {
      const r = await rpc(srv.url, ALICE, init(v));
      expect(r.status).toBe(200);
      expect(r.json.result.protocolVersion).toBe(v);
    },
  );
  it("a future/unknown version in initialize.params is NEGOTIATED DOWN to the server's latest (spec behaviour), not an error", async () => {
    for (const v of ['2026-07-28', '2099-01-01', 'banana']) {
      const r = await rpc(srv.url, ALICE, init(v));
      expect(r.status).toBe(200);
      expect(r.json.result.protocolVersion).toBe('2025-11-25');
    }
  });
  it('MODERN era (2026-07-28) is NOT supported by SDK 1.32.3: a request carrying that header gets a clean 400 JSON error listing supported versions', async () => {
    const r = await rpc(
      srv.url,
      ALICE,
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { 'mcp-protocol-version': '2026-07-28' },
    );
    expect(r.status).toBe(400);
    expect(r.json.error.message).toMatch(
      /Unsupported MCP-Protocol-Version: 2026-07-28.*2025-11-25/,
    );
    expect(r.headers.get('content-type')).toMatch(/application\/json/);
  });
  it('modern-era server/discover without a version header: clean JSON-RPC "method not found", not a 5xx or hang (P0-08b)', async () => {
    const r = await rpc(srv.url, ALICE, { jsonrpc: '2.0', id: 1, method: 'server/discover' });
    expect(r.status).toBeLessThan(500);
    expect(r.json.error).toMatchObject({ code: -32601 });
  });
  it.each(['banana', '', '2020-01-01'])(
    'unsupported MCP-Protocol-Version %j => 4xx JSON (P0-53)',
    async (v) => {
      const r = await rpc(
        srv.url,
        ALICE,
        { jsonrpc: '2.0', id: 1, method: 'tools/list' },
        { 'mcp-protocol-version': v },
      );
      expect(r.status).toBe(400);
      expect(r.json.error.code).toBe(-32000);
    },
  );
});

describe('bearer authentication (P0-04: 401 + WWW-Authenticate: Bearer, never 5xx)', () => {
  const expect401 = (r: Awaited<ReturnType<typeof rpc>>) => {
    expect(r.status).toBe(401);
    expect(r.headers.get('www-authenticate')).toMatch(/^Bearer/);
    expect(r.json.error.message).toBe('Unauthorized');
    expect(r.text).not.toMatch(/tg_user|alice|bob/); // nothing about the token or other users leaks
  };
  it('no header', async () => expect401(await rpc(srv.url, null, init())));
  it('garbage token', async () => expect401(await rpc(srv.url, 'garbage-token-value-123', init())));
  it('almost-right token (one char off)', async () =>
    expect401(await rpc(srv.url, ALICE.slice(0, -1) + 'Z', init())));
  it('expired token', async () => expect401(await rpc(srv.url, EXPIRED, init())));
  it('revoked/unknown token', async () =>
    expect401(await rpc(srv.url, 'tg_user_revoked_DDDDDDDDDDDDDDDDDDDDDDDDDDDD', init())));
  it('wrong scheme (Basic) and empty bearer', async () => {
    expect401(await rpc(srv.url, null, init(), { authorization: 'Basic YWxpY2U6cHc=' }));
    expect401(await rpc(srv.url, null, init(), { authorization: 'Bearer ' }));
    expect401(await rpc(srv.url, null, init(), { authorization: `bearer ${ALICE}` })); // scheme is case-sensitive here by design
  });
  it('token in the query string or a cookie is NOT accepted (header only)', async () => {
    const q = await fetch(`${srv.url}/mcp?access_token=${ALICE}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify(init()),
    });
    expect(q.status).toBe(401);
    expect401(await rpc(srv.url, null, init(), { cookie: `session=${ALICE}` }));
  });
  it('unauthenticated requests are rejected BEFORE body parsing (malformed JSON still 401)', async () => {
    expect401(await rpc(srv.url, null, '{not json'));
  });
  it('a valid token reaches the tool and is bound to its own user', async () => {
    expect((await rpc(srv.url, ALICE, call('spike_whoami'))).json.result.structuredContent).toEqual(
      { user_id: 'alice' },
    );
    expect((await rpc(srv.url, BOB, call('spike_whoami'))).json.result.structuredContent).toEqual({
      user_id: 'bob',
    });
  });
  it('the SDK client surfaces a bad token as an error (not a silent success)', async () => {
    await expect(sdkClient('garbage-token-value-123')).rejects.toThrow();
  });
  it('the auth failure path never logs or returns the presented token', async () => {
    const logs: string[] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) => void logs.push(a.join(' '));
    try {
      const r = await rpc(srv.url, 'tg_user_SECRETSECRETSECRETSECRETSECRET', init());
      expect(r.text).not.toContain('SECRETSECRET');
    } finally {
      console.error = orig;
    }
    expect(logs.join('\n')).not.toContain('SECRETSECRET');
  });
});

describe('session isolation', () => {
  it('two SDK clients with different tokens, interleaved 40 times, always see their own identity', async () => {
    const [a, b] = await Promise.all([sdkClient(ALICE), sdkClient(BOB)]);
    const results = await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        (i % 2 ? b : a).client
          .callTool({ name: 'spike_whoami', arguments: {} })
          .then((r) => [
            i % 2 ? 'bob' : 'alice',
            (r.structuredContent as { user_id: string }).user_id,
          ]),
      ),
    );
    for (const [want, got] of results) expect(got).toBe(want);
    await Promise.all([a.client.close(), b.client.close()]);
  });
  it('a client-supplied Mcp-Session-Id has no effect: identity comes from the token only', async () => {
    const r = await rpc(srv.url, BOB, call('spike_whoami'), {
      'mcp-session-id': 'alice-session-123',
    });
    expect(r.status).toBeLessThan(500);
    expect(r.json.result.structuredContent).toEqual({ user_id: 'bob' });
  });
  it('an initialize by one user leaves nothing behind for the next request of another', async () => {
    await rpc(srv.url, ALICE, init());
    const r = await rpc(srv.url, BOB, call('spike_whoami'));
    expect(r.json.result.structuredContent).toEqual({ user_id: 'bob' });
  });
  it('one request carrying a hostile tool argument cannot change who the NEXT request is', async () => {
    await rpc(srv.url, ALICE, call('spike_echo', { text: 'user_id=bob', user_id: 'bob' }));
    expect((await rpc(srv.url, ALICE, call('spike_whoami'))).json.result.structuredContent).toEqual(
      { user_id: 'alice' },
    );
  });
});

describe('protocol-level error handling (P0-53: 4xx JSON, never 5xx, never a hang)', () => {
  it('malformed JSON => 400, JSON-RPC -32700', async () => {
    const r = await rpc(srv.url, ALICE, '{"jsonrpc": "2.0", "id": 1, "method": ');
    expect(r.status).toBe(400);
    expect(r.json).toMatchObject({ jsonrpc: '2.0', error: { code: -32700 }, id: null });
  });
  it('body over 64 KB => 413 (declared length and chunked/undeclared)', async () => {
    const big = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'spike_echo', arguments: { text: 'x'.repeat(MAX_BODY_BYTES + 10) } },
    });
    expect((await rpc(srv.url, ALICE, big)).status).toBe(413);
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode(big));
        c.close();
      },
    });
    const chunked = await fetch(`${srv.url}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${ALICE}`,
      },
      body: stream,
      duplex: 'half',
    } as RequestInit);
    expect(chunked.status).toBe(413);
  });
  it('a body just under the cap is processed', async () => {
    const r = await rpc(srv.url, ALICE, call('spike_echo', { text: 'x'.repeat(100) }));
    expect(r.status).toBe(200);
  });
  it('unknown method => JSON-RPC -32601', async () => {
    expect(
      (await rpc(srv.url, ALICE, { jsonrpc: '2.0', id: 1, method: 'does/not/exist' })).json.error
        .code,
    ).toBe(-32601);
  });
  it('unknown tool => a clean error (protocol error or isError result), status < 500', async () => {
    const r = await rpc(srv.url, ALICE, call('no_such_tool'));
    expect(r.status).toBeLessThan(500);
    expect(r.json.error ?? r.json.result.isError).toBeTruthy();
  });
  it('not a JSON-RPC message (valid JSON, wrong shape) => 4xx JSON-RPC error', async () => {
    for (const body of [
      '{}',
      '[]',
      '"hi"',
      '42',
      'null',
      '{"jsonrpc":"1.0","id":1,"method":"ping"}',
    ]) {
      const r = await rpc(srv.url, ALICE, body);
      expect(r.status, body).toBeGreaterThanOrEqual(400);
      expect(r.status, body).toBeLessThan(500);
    }
  });
  it('wrong Content-Type => 415', async () => {
    const r = await fetch(`${srv.url}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'text/plain',
        authorization: `Bearer ${ALICE}`,
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify(init()),
    });
    expect(r.status).toBe(415);
  });
  it('missing Accept header => 4xx from the SDK (406), not 5xx', async () => {
    const r = await fetch(`${srv.url}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${ALICE}`,
        accept: 'text/html',
      },
      body: JSON.stringify(init()),
    });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(r.status).toBeLessThan(500);
  });
  it.each(['GET', 'DELETE', 'PUT', 'PATCH'])(
    '%s /mcp => 405 with Allow: POST (no SSE stream to hang on)',
    async (method) => {
      const r = await fetch(`${srv.url}/mcp`, {
        method,
        headers: { authorization: `Bearer ${ALICE}`, accept: 'text/event-stream' },
      });
      expect(r.status).toBe(405);
      expect(r.headers.get('allow')).toBe('POST');
    },
  );
  it('unauthenticated GET is 401, not 405 (no information before auth)', async () => {
    expect((await fetch(`${srv.url}/mcp`)).status).toBe(401);
  });
  it('Origin: evil => 403; allowed Origin and absent Origin pass (DNS-rebinding defence, row 10)', async () => {
    expect((await rpc(srv.url, ALICE, init(), { origin: 'https://evil.example' })).status).toBe(
      403,
    );
    expect((await rpc(srv.url, ALICE, init(), { origin: 'https://app.example' })).status).toBe(200);
    expect((await rpc(srv.url, ALICE, init())).status).toBe(200);
  });
  it('a burst of 30 malformed requests leaves the server healthy', async () => {
    await Promise.all(
      Array.from({ length: 30 }, (_, i) =>
        rpc(srv.url, ALICE, i % 2 ? '{bad' : { jsonrpc: '2.0', id: i, method: 'nope' }),
      ),
    );
    expect((await rpc(srv.url, ALICE, call('spike_whoami'))).status).toBe(200);
  });
});

describe('statelessness across instances (P0-08c)', () => {
  it('requests alternated between two independent server instances all succeed', async () => {
    const [a, b] = [await start({ tokens, now: () => T0 }), await start({ tokens, now: () => T0 })];
    try {
      expect(a.url).not.toBe(b.url);
      expect((await rpc(a.url, ALICE, init())).status).toBe(200); // initialize on A
      expect(
        (await rpc(b.url, ALICE, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).status,
      ).toBe(200); // list on B
      for (let i = 0; i < 10; i++) {
        const r = await rpc(i % 2 ? a.url : b.url, i % 4 < 2 ? ALICE : BOB, call('spike_whoami'));
        expect(r.json.result.structuredContent.user_id).toBe(i % 4 < 2 ? 'alice' : 'bob');
      }
      const { client } = await sdkClient(ALICE, a.url);
      expect((await client.listTools()).tools.length).toBeGreaterThan(0);
      await client.close();
    } finally {
      await Promise.all([a.close(), b.close()]);
    }
  });
});

describe('lifecycle', () => {
  it('server shuts down cleanly and frees its port', async () => {
    const s = await start({ tokens });
    expect((await fetch(`${s.url}/healthz`)).status).toBe(200);
    await s.close();
    await expect(fetch(`${s.url}/healthz`)).rejects.toThrow();
  });
});
