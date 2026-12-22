/** SPIKE (T05 follow-up): SDK v2 server verified with REAL SDK v2 clients in both protocol eras. */
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createMcpHonoApp } from '@modelcontextprotocol/hono';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { post, start, type Running } from './helpers.ts';

const ALICE = 'tg_user_alice_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const BOB = 'tg_user_bob_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
const EXPIRED = 'tg_user_old_CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC';
const T0 = 1_800_000_000_000;
const tokens = {
  [ALICE]: { user_id: 'alice' },
  [BOB]: { user_id: 'bob' },
  [EXPIRED]: { user_id: 'old', expires_at_ms: T0 - 1 },
};
const MODERN = '2026-07-28';

let srv: Running;
/** The exact request (headers + body) the SDK v2 client sent for server/discover: replayed raw so we never hand-craft a modern envelope. */
let sdkDiscover: { body: any; headers: Record<string, string> }; // eslint-disable-line @typescript-eslint/no-explicit-any
beforeAll(async () => {
  srv = await start({ tokens, allowedOrigins: ['app.example'], now: () => T0 });
  const orig = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (
      !sdkDiscover &&
      typeof init?.body === 'string' &&
      JSON.parse(init.body).method === 'server/discover'
    ) {
      const h = Object.fromEntries(new Headers(init.headers).entries());
      delete h.authorization;
      sdkDiscover = { body: JSON.parse(init.body), headers: h };
    }
    return orig(input, init);
  }) as typeof fetch;
  try {
    await (await connect(ALICE, 'auto')).client.close();
  } finally {
    globalThis.fetch = orig;
  }
});
afterAll(async () => srv.close());

type Mode = 'legacy' | 'auto' | { pin: string };
const connect = async (token: string, mode: Mode, url = srv.url) => {
  const client = new Client(
    { name: 'spike-v2-client', version: '0' },
    { versionNegotiation: { mode } },
  );
  const transport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return { client, transport };
};
const whoami = async (c: Client) => {
  const r = await c.callTool({ name: 'spike_whoami', arguments: {} });
  return { isError: r.isError, ...(r.structuredContent as { user_id: string; era: string }) };
};

describe.each([
  ['MODERN (auto: server/discover)', 'auto' as Mode, 'modern'],
  ['MODERN (pinned 2026-07-28)', { pin: MODERN } as Mode, 'modern'],
  ['LEGACY (initialize)', 'legacy' as Mode, 'legacy'],
])('real SDK v2 client, %s', (_name, mode, era) => {
  it('connects, reports the expected era and version, lists tools with input+output schemas, invokes a tool', async () => {
    const { client, transport } = await connect(ALICE, mode);
    expect(client.getProtocolEra()).toBe(era);
    expect(client.getNegotiatedProtocolVersion()).toBe(era === 'modern' ? MODERN : '2025-11-25');
    expect(transport.sessionId).toBeUndefined(); // stateless in both eras
    expect(client.getServerVersion()).toMatchObject({ name: 'twiggy-spike-v2' });
    if (era === 'modern') expect(client.getDiscoverResult()?.supportedVersions).toContain(MODERN);
    else expect(client.getDiscoverResult()).toBeUndefined();

    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(['spike_echo', 'spike_fail', 'spike_whoami']);
    const w = tools.find((t) => t.name === 'spike_whoami')!;
    expect(w.inputSchema).toMatchObject({ type: 'object', additionalProperties: false });
    expect(w.outputSchema).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: ['user_id', 'era'],
    });

    expect(await whoami(client)).toEqual({ isError: undefined, user_id: 'alice', era }); // served by the matching era path
    const echo = await client.callTool({ name: 'spike_echo', arguments: { text: 'héllo' } });
    expect(echo.structuredContent).toEqual({ text: 'héllo' });
    await client.close();
  });

  it('tool failure is an isError result; bad arguments are rejected; unknown tool is a clean error', async () => {
    const { client } = await connect(ALICE, mode);
    expect((await client.callTool({ name: 'spike_fail', arguments: {} })).isError).toBe(true);
    for (const args of [{ text: 5 }, { text: 'x', extra: 1 }, {}]) {
      const out = await client.callTool({ name: 'spike_echo', arguments: args }).then(
        (r) => r.isError === true,
        () => true,
      );
      expect(out, JSON.stringify(args)).toBe(true);
    }
    await expect(
      client
        .callTool({ name: 'no_such_tool', arguments: {} })
        .then((r) => (r.isError ? Promise.reject(new Error('isError')) : r)),
    ).rejects.toThrow();
    await client.close();
  });

  it('a bad or missing token fails the connection (never a silent success)', async () => {
    await expect(connect('garbage-token-value-123', mode)).rejects.toThrow();
    await expect(connect(EXPIRED, mode)).rejects.toThrow();
  });

  it('two users, 40 interleaved calls, never see each other', async () => {
    const [a, b] = await Promise.all([connect(ALICE, mode), connect(BOB, mode)]);
    const out = await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        whoami((i % 2 ? b : a).client).then((w) => [i % 2 ? 'bob' : 'alice', w.user_id, w.era]),
      ),
    );
    for (const [want, got, e] of out) {
      expect(got).toBe(want);
      expect(e).toBe(era);
    }
    await Promise.all([a.client.close(), b.client.close()]);
  });
});

describe('mixed eras against ONE server, same time', () => {
  it('a modern client and a legacy client interleave without interference or identity leakage', async () => {
    const [m, l] = await Promise.all([connect(ALICE, 'auto'), connect(BOB, 'legacy')]);
    const out = await Promise.all(
      Array.from({ length: 30 }, (_, i) => whoami((i % 2 ? l : m).client)),
    );
    out.forEach((w, i) =>
      expect(w).toEqual({
        isError: undefined,
        user_id: i % 2 ? 'bob' : 'alice',
        era: i % 2 ? 'legacy' : 'modern',
      }),
    );
    await Promise.all([m.client.close(), l.client.close()]);
  });
  it('statelessness across two server instances, both eras', async () => {
    const [a, b] = [await start({ tokens, now: () => T0 }), await start({ tokens, now: () => T0 })];
    try {
      const { client: m } = await connect(ALICE, 'auto', a.url);
      const { client: l } = await connect(ALICE, 'legacy', a.url);
      // Re-point nothing: new clients on instance B succeed with no state carried over from A.
      const { client: m2 } = await connect(BOB, 'auto', b.url);
      expect((await whoami(m2)).user_id).toBe('bob');
      expect((await whoami(m)).era).toBe('modern');
      expect((await whoami(l)).era).toBe('legacy');
      await Promise.all([m.close(), l.close(), m2.close()]);
    } finally {
      await Promise.all([a.close(), b.close()]);
    }
  });
});

describe('wire observation (raw HTTP only OBSERVES what the SDK server sent)', () => {
  it('an SDK modern client sends server/discover as its first request, with no initialize', async () => {
    const seen: string[] = [];
    const orig = globalThis.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (typeof init?.body === 'string') seen.push(JSON.parse(init.body).method ?? 'response');
      return orig(input, init);
    }) as typeof fetch;
    try {
      const { client } = await connect(ALICE, 'auto');
      await client.close();
    } finally {
      globalThis.fetch = orig;
    }
    expect(seen[0]).toBe('server/discover');
    expect(seen).not.toContain('initialize');
  });
  it('a legacy SDK client sends initialize, then notifications/initialized, then works; no session header ever', async () => {
    const seen: string[] = [];
    const orig = globalThis.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (typeof init?.body === 'string') seen.push(JSON.parse(init.body).method ?? 'response');
      return orig(input, init);
    }) as typeof fetch;
    try {
      const { client } = await connect(ALICE, 'legacy');
      await client.listTools();
      await client.close();
    } finally {
      globalThis.fetch = orig;
    }
    expect(seen.slice(0, 3)).toEqual(['initialize', 'notifications/initialized', 'tools/list']);
  });
  it('the raw server/discover response is produced by the SDK: result lists supported versions, status 200', async () => {
    console.log('[SDK-built discover request]', JSON.stringify(sdkDiscover));
    const r = await post(srv.url, ALICE, sdkDiscover.body, sdkDiscover.headers);
    console.log('[raw server/discover]', r.status, r.text.slice(0, 400));
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.json.result)).toContain(MODERN);
  });
});

describe('authentication in both eras (P0-04)', () => {
  const bodies = {
    legacy: {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 't', version: '0' },
      },
    },
    get modern() {
      return sdkDiscover.body;
    },
  };
  const hdr = {
    legacy: {},
    get modern() {
      return sdkDiscover.headers;
    },
  };
  for (const era of ['legacy', 'modern'] as const) {
    it(`${era}: no / garbage / near-miss / expired / wrong-scheme / query / cookie => 401 + WWW-Authenticate: Bearer`, async () => {
      const cases: [string | null, Record<string, string>][] = [
        [null, {}],
        ['garbage-token-value-123', {}],
        [ALICE.slice(0, -1) + 'Z', {}],
        [EXPIRED, {}],
        [null, { authorization: 'Basic YWxpY2U6cHc=' }],
        [null, { authorization: 'Bearer ' }],
        [null, { cookie: `session=${ALICE}` }],
      ];
      for (const [tok, extra] of cases) {
        const r = await post(srv.url, tok, bodies[era], { ...hdr[era], ...extra });
        expect(r.status, JSON.stringify(extra)).toBe(401);
        expect(r.headers.get('www-authenticate')).toMatch(/^Bearer/);
        expect(r.text).not.toMatch(/tg_user|alice|bob/);
      }
      const q = await fetch(`${srv.url}/mcp?access_token=${ALICE}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...hdr[era],
        },
        body: JSON.stringify(bodies[era]),
      });
      expect(q.status).toBe(401);
    });
    it(`${era}: valid token is accepted (200) by the raw request`, async () => {
      const r = await post(srv.url, ALICE, bodies[era], hdr[era]);
      expect(r.status).toBe(200);
    });
  }
  it('auth runs BEFORE body parsing: malformed JSON and oversize bodies without a token are still 401', async () => {
    expect((await post(srv.url, null, '{not json')).status).toBe(401);
    expect((await post(srv.url, null, 'x'.repeat(70_000))).status).toBe(401);
  });
  it('the auth failure path never logs or returns the presented token', async () => {
    const logs: string[] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) => void logs.push(a.join(' '));
    try {
      const r = await post(srv.url, 'tg_user_SECRETSECRETSECRETSECRETSECRET', bodies.legacy);
      expect(r.text).not.toContain('SECRETSECRET');
    } finally {
      console.error = orig;
    }
    expect(logs.join('\n')).not.toContain('SECRETSECRET');
  });
  it('the SDK client surfaces a 401 as an error and does not hang attempting OAuth (3 s budget)', async () => {
    const t0 = performance.now();
    for (const mode of ['legacy', 'auto'] as Mode[])
      await expect(connect('garbage-token-value-123', mode)).rejects.toThrow();
    expect(performance.now() - t0).toBeLessThan(3000);
  });
});

describe('protocol errors (P0-53): 4xx JSON, never 5xx, never a hang, both eras', () => {
  const ok4xx = (r: { status: number }, msg: string) => {
    expect(r.status, msg).toBeGreaterThanOrEqual(400);
    expect(r.status, msg).toBeLessThan(500);
  };
  it('malformed JSON', async () =>
    ok4xx(await post(srv.url, ALICE, '{"jsonrpc": "2.0", "id": 1, "method": '), 'bad json'));
  it('body over 64 KB => 413 (declared and chunked)', async () => {
    const big = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'spike_echo', arguments: { text: 'x'.repeat(70_000) } },
    });
    expect((await post(srv.url, ALICE, big)).status).toBe(413);
    expect((await post(srv.url, ALICE, big, { 'mcp-protocol-version': MODERN })).status).toBe(413);
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode(big));
        c.close();
      },
    });
    const r = await fetch(`${srv.url}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${ALICE}`,
      },
      body: stream,
      duplex: 'half',
    } as RequestInit);
    expect(r.status).toBe(413);
  });
  it.each(['banana', '2020-01-01', '2099-01-01'])(
    'unsupported MCP-Protocol-Version %j',
    async (v) => {
      ok4xx(
        await post(
          srv.url,
          ALICE,
          { jsonrpc: '2.0', id: 1, method: 'tools/list' },
          { 'mcp-protocol-version': v },
        ),
        v,
      );
    },
  );
  it('unknown method, both eras', async () => {
    const l = await post(srv.url, ALICE, { jsonrpc: '2.0', id: 1, method: 'does/not/exist' });
    console.log('[unknown method, legacy]', l.status, l.text.slice(0, 120));
    expect(l.status).toBeLessThan(500);
    // legacy fallback frames its reply as one SSE event (SDK behaviour, see findings): parse the data line
    expect(l.headers.get('content-type')).toMatch(/text\/event-stream/);
    expect(JSON.parse(/^data: (.*)$/m.exec(l.text)![1]!).error.code).toBe(-32601);
    ok4xx(
      await post(
        srv.url,
        ALICE,
        { jsonrpc: '2.0', id: 1, method: 'does/not/exist' },
        { 'mcp-protocol-version': MODERN },
      ),
      'modern',
    );
  });
  it('non-JSON-RPC bodies', async () => {
    for (const b of ['{}', '"hi"', '42', 'null', '{"jsonrpc":"1.0","id":1,"method":"ping"}'])
      ok4xx(await post(srv.url, ALICE, b), b);
  });
  it('wrong Content-Type', async () => {
    const r = await fetch(`${srv.url}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'text/plain',
        authorization: `Bearer ${ALICE}`,
        accept: 'application/json, text/event-stream',
      },
      body: '{}',
    });
    ok4xx(r, 'ctype');
  });
  it.each(['GET', 'DELETE', 'PUT'])(
    '%s /mcp is a clean 4xx (no stream to hang on)',
    async (method) => {
      const r = await fetch(`${srv.url}/mcp`, {
        method,
        headers: { authorization: `Bearer ${ALICE}`, accept: 'text/event-stream' },
        signal: AbortSignal.timeout(3000),
      });
      console.log(`[${method} /mcp]`, r.status, r.headers.get('allow'));
      ok4xx(r, method);
    },
  );
  it('Origin: evil => 403; allowed hostname and absent Origin pass', async () => {
    const { body, headers } = sdkDiscover;
    expect(
      (await post(srv.url, ALICE, body, { ...headers, origin: 'https://evil.example' })).status,
    ).toBe(403);
    expect(
      (await post(srv.url, ALICE, body, { ...headers, origin: 'https://app.example' })).status,
    ).toBe(200);
    expect((await post(srv.url, ALICE, body, headers)).status).toBe(200);
  });
  it('a burst of 30 malformed requests leaves the server healthy for both eras', async () => {
    await Promise.all(
      Array.from({ length: 30 }, (_, i) =>
        post(srv.url, ALICE, i % 2 ? '{bad' : { jsonrpc: '2.0', id: i, method: 'nope' }),
      ),
    );
    const [m, l] = await Promise.all([connect(ALICE, 'auto'), connect(ALICE, 'legacy')]);
    expect((await whoami(m.client)).era).toBe('modern');
    expect((await whoami(l.client)).era).toBe('legacy');
    await Promise.all([m.client.close(), l.client.close()]);
  });
});

describe('server lifecycle and /healthz', () => {
  it('/healthz is 200 and unauthenticated', async () =>
    expect((await fetch(`${srv.url}/healthz`)).status).toBe(200));
  it('shuts down and frees its port', async () => {
    const s = await start({ tokens });
    expect((await fetch(`${s.url}/healthz`)).status).toBe(200);
    await s.close();
    await expect(fetch(`${s.url}/healthz`)).rejects.toThrow();
  });
});

describe('official Hono adapter createMcpHonoApp: why it is not the entry point', () => {
  it('its body parser runs BEFORE any auth we add after it, and answers malformed JSON with text/plain 400', async () => {
    const app = createMcpHonoApp({ host: '0.0.0.0', allowedHosts: ['localhost'] });
    app.use('/mcp', async (c) => c.text('auth-would-run-here', 401));
    const res = await app.request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', host: 'localhost' },
      body: '{bad',
    });
    expect(res.status).toBe(400); // parse error beat our 401
    expect(res.headers.get('content-type')).toMatch(/text\/plain/);
  });
});
