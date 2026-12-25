/** T12: /mcp queues before it refuses. Real sockets and both official SDK clients: a client that leaves is only visible on a socket. */
import { serve } from '@hono/node-server';
import { Client as ClientV2, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { Client as ClientV1 } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport as TransportV1 } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createLlm } from '@twiggy/llm';
import { MockLanguageModelV4 } from 'ai/test';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createGate, HashBusy } from '../src/auth/hasher.ts';
import { loadServerConfig } from '../src/config.ts';
import { call, harness, signup, stopServer, type Harness } from './helpers.ts';

describe('createGate with a wait limit', () => {
  class Mine extends Error {}
  const hold = () => {
    let free!: () => void;
    const until = new Promise<void>((r) => (free = r));
    return { free, task: () => until };
  };
  it('a full queue and a wait that is too long give the error of its owner, and the place is freed', async () => {
    const g = createGate(1, 1, { maxWaitMs: 40, refusal: (why) => new Mine(why) });
    const a = hold();
    const first = g.run(a.task);
    const second = g.run(async () => 'never');
    second.catch(() => {});
    await expect(g.run(async () => 0)).rejects.toEqual(new Mine('full'));
    await expect(second).rejects.toEqual(new Mine('timeout'));
    await expect(second).rejects.not.toBeInstanceOf(HashBusy);
    expect([g.inFlight, g.queued]).toEqual([1, 0]);
    a.free();
    await first;
    expect(g.inFlight).toBe(0);
    expect(await g.run(async () => 'ok')).toBe('ok');
  });
  it('a caller that leaves gives up its place; one that has already left never runs; the others keep their order', async () => {
    const g = createGate(1, 3);
    const a = hold();
    const ran: string[] = [];
    const first = g.run(a.task);
    const leaving = new AbortController();
    const second = g.run(async () => void ran.push('second'), leaving.signal);
    const third = g.run(async () => void ran.push('third'), new AbortController().signal);
    const fourth = g.run(async () => void ran.push('fourth'));
    leaving.abort();
    await expect(second).rejects.toThrow();
    await expect(g.run(async () => void ran.push('gone'), AbortSignal.abort())).rejects.toThrow();
    expect(g.queued).toBe(2);
    a.free();
    await Promise.all([first, third, fourth]);
    expect(ran).toEqual(['third', 'fourth']);
    expect([g.inFlight, g.queued]).toEqual([0, 0]);
  });
  it('leaving at the moment the slot arrives never loses the slot, and never answers for a task that did not run', async () => {
    for (let ticks = 0; ticks < 12; ticks++) {
      const g = createGate(1, 1);
      const a = hold();
      const leaving = new AbortController();
      let ran = false;
      const first = g.run(a.task);
      const second = g
        .run(async () => void (ran = true), leaving.signal)
        .then(
          () => true,
          () => false,
        );
      a.free();
      for (let i = 0; i < ticks; i++) await null;
      leaving.abort();
      await first;
      expect(await second, `${ticks} ticks`).toBe(ran);
      expect([g.inFlight, g.queued]).toEqual([0, 0]);
    }
  });
});

it('the limits have bounds', () => {
  expect(loadServerConfig({})).toMatchObject({
    mcpMaxInFlight: 16,
    mcpMaxQueue: 200,
    mcpMaxWaitMs: 15_000,
  });
  for (const [k, v] of [
    ['MCP_MAX_INFLIGHT', '0'],
    ['MCP_MAX_INFLIGHT', '201'],
    ['MCP_MAX_QUEUE', '-1'],
    ['MCP_MAX_QUEUE', '5001'],
    ['MCP_MAX_WAIT_MS', '99'],
    ['MCP_MAX_WAIT_MS', '60001'],
  ])
    expect(() => loadServerConfig({ [k!]: v }), `${k}=${v}`).toThrow(k);
});

describe('/mcp', () => {
  const WAIT = 1500;
  let h: Harness;
  let srv: ReturnType<typeof serve>;
  let base: string;
  let token: string;
  /** view_cart calls that are running now; each ends when `free` is called */
  const inside: (() => void)[] = [];
  let calls = 0;
  let script: (step: number) => { tool: string } | { text: string } = () => ({ text: 'Hello.' });
  const model = new MockLanguageModelV4({
    doGenerate: (async (p: { prompt: { role: string }[] }) => {
      const s = script(p.prompt.filter((m) => m.role === 'tool').length);
      const usage = {
        inputTokens: { total: 5, noCache: 5 },
        outputTokens: { total: 5, text: 5 },
      };
      return 'tool' in s
        ? {
            content: [
              { type: 'tool-call', toolCallId: `c${Math.random()}`, toolName: s.tool, input: '{}' },
            ],
            finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
            usage,
            warnings: [],
          }
        : {
            content: [{ type: 'text', text: s.text }],
            finishReason: { unified: 'stop', raw: 'stop' },
            usage,
            warnings: [],
          };
    }) as never,
  });
  const emptyCart = {
    cart: {
      cart_id: null,
      restaurant_id: null,
      items: [],
      subtotal_inr: 0,
      order_cap_inr: null,
      effective_cap_inr: null,
      version: 0,
    },
    untrusted: true as const,
    untrusted_fields: [],
  };

  beforeAll(async () => {
    h = await harness(
      {
        MCP_MAX_INFLIGHT: '2',
        MCP_MAX_QUEUE: '2',
        MCP_MAX_WAIT_MS: String(WAIT),
        GENIE_MAX_CONCURRENT_TURNS: '3',
      },
      {
        view_cart: async () => {
          calls++;
          await new Promise<void>((r) => inside.push(r));
          return emptyCart;
        },
        track_order: async () => {
          throw new Error('broken on purpose');
        },
      },
      {
        llm: createLlm({
          chain: [{ provider: 'sarvam-v2', model: 'sarvam-105b' }],
          maxOutputTokens: 1024,
          maxRetries: 0,
          model: () => model,
        }),
      },
    );
    srv = await new Promise((r) => {
      const s = serve({ fetch: h.app.fetch, port: 0, hostname: '127.0.0.1' }, () => r(s));
    });
    base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    token = (await call(h, 'POST', '/api/eval/token', { body: { diet: 'any', city: 'Pune' } })).json
      .token;
  }, 180_000);
  afterAll(async () => {
    srv?.close();
    (srv as unknown as { closeAllConnections?: () => void })?.closeAllConnections?.();
    await h?.stop();
    await stopServer();
  });
  beforeEach(() => {
    calls = 0;
    h.logs.length = 0;
  });
  const freeAll = () => {
    for (const f of inside.splice(0)) f();
  };
  afterEach(async () => {
    freeAll();
    // whatever a test did, every slot is back: two calls run at once, and nobody was refused
    const two = [post('view_cart'), post('view_cart')];
    await expect.poll(() => inside.length, { timeout: 5000 }).toBe(2);
    freeAll();
    expect((await Promise.all(two)).map((r) => r.status)).toEqual([200, 200]);
  });

  const MODERN = '2026-07-28';
  const message = (name: string, modern: boolean) => ({
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: {
      name,
      arguments: {},
      ...(modern
        ? {
            _meta: {
              'io.modelcontextprotocol/protocolVersion': MODERN,
              'io.modelcontextprotocol/clientInfo': { name: 't', version: '1' },
              'io.modelcontextprotocol/clientCapabilities': {},
            },
          }
        : {}),
    },
  });
  const headers = (over: Record<string, string> = {}) => ({
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    ...over,
  });
  const post = (name: string, opts: { modern?: boolean; signal?: AbortSignal } = {}) =>
    fetch(`${base}/mcp`, {
      method: 'POST',
      headers: headers(
        opts.modern
          ? { 'mcp-protocol-version': MODERN, 'mcp-method': 'tools/call', 'mcp-name': name }
          : {},
      ),
      body: JSON.stringify(message(name, opts.modern ?? false)),
      signal: opts.signal ?? null,
    });
  const busyLogs = () =>
    h.logs.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.msg === 'mcp busy');
  const settle = (ms = 150) => new Promise((r) => setTimeout(r, ms));
  /** Two calls inside and two waiting. */
  const fill = async (modern = false) => {
    const running = [post('view_cart', { modern }), post('view_cart', { modern })];
    await expect.poll(() => inside.length, { timeout: 5000 }).toBe(2);
    const waiting = [post('view_cart', { modern }), post('view_cart', { modern })];
    await settle();
    expect(calls).toBe(2);
    return [...running, ...waiting];
  };

  it.each([false, true])(
    'queues first, refuses only what does not fit, and the queue is then served (2026 era: %s)',
    async (modern) => {
      const four = await fill(modern);
      const fifth = await post('view_cart', { modern });
      expect(fifth.status).toBe(503);
      expect(Number(fifth.headers.get('retry-after'))).toBeGreaterThan(0);
      const body = await fifth.text();
      expect(JSON.parse(body)).toMatchObject({ jsonrpc: '2.0', id: null, error: { code: -32000 } });
      expect(body).not.toMatch(/password|hash/i);
      freeAll();
      await expect.poll(() => inside.length, { timeout: 5000 }).toBe(2);
      freeAll();
      const done = await Promise.all(four);
      expect(done.map((r) => r.status)).toEqual([200, 200, 200, 200]);
      for (const r of done) expect(await r.text()).toContain('subtotal_inr');
      expect(calls).toBe(4);
      expect(busyLogs()).toHaveLength(1);
      expect(busyLogs()[0]).toMatchObject({ reason: 'full', inFlight: 2, queued: 2 });
      expect(Object.keys(busyLogs()[0]!).sort()).toEqual(
        [
          'hostname',
          'inFlight',
          'level',
          'msg',
          'pid',
          'queued',
          'reason',
          'request_id',
          'time',
        ].sort(),
      );
      expect(h.logs.join('')).not.toContain(token);
    },
  );

  it('a wait that is too long is refused, never sooner', async () => {
    const t = performance.now();
    const four = await fill();
    const [third, fourth] = [await four[2]!, await four[3]!];
    expect([third.status, fourth.status]).toEqual([503, 503]);
    expect(performance.now() - t).toBeGreaterThan(WAIT - 50);
    expect(busyLogs().map((l) => l.reason)).toEqual(['timeout', 'timeout']);
    freeAll();
    expect((await four[0]!).status).toBe(200);
    await four[1];
    expect(calls).toBe(2); // the refused calls never ran
  });

  it('a client that leaves while waiting frees its place, and its call never runs', async () => {
    const running = [post('view_cart'), post('view_cart')];
    await expect.poll(() => inside.length, { timeout: 5000 }).toBe(2);
    const leaving = new AbortController();
    const gone = [1, 2].map(() =>
      post('view_cart', { signal: leaving.signal }).catch(() => 'left'),
    );
    await settle();
    leaving.abort();
    expect(await Promise.all(gone)).toEqual(['left', 'left']);
    await settle();
    const next = [post('view_cart'), post('view_cart')]; // they fit into the queue again
    await settle();
    expect(busyLogs()).toEqual([]);
    freeAll();
    await expect.poll(() => inside.length, { timeout: 5000 }).toBe(2);
    freeAll();
    expect((await Promise.all([...running, ...next])).map((r) => r.status)).toEqual([
      200, 200, 200, 200,
    ]);
    expect(calls).toBe(4);
  });

  it.each([false, true])(
    'a client that leaves while its tool runs keeps the slot until the tool has ended (2026 era: %s)',
    async (modern) => {
      const leaving = new AbortController();
      const gone = [1, 2].map(() =>
        post('view_cart', { modern, signal: leaving.signal }).catch(() => 'left'),
      );
      await expect.poll(() => inside.length, { timeout: 5000 }).toBe(2);
      leaving.abort();
      await Promise.all(gone);
      const next = post('view_cart');
      await settle();
      expect(calls).toBe(2); // leaving and coming back does not get more work done at once
      freeAll();
      await expect.poll(() => calls, { timeout: 5000 }).toBe(3);
      freeAll();
      expect((await next).status).toBe(200);
    },
  );

  it('errors of every kind give the slot back', async () => {
    const odd = [
      () => post('track_order'),
      () => post('track_order', { modern: true }),
      () => post('no_such_tool'),
      () => fetch(`${base}/mcp`, { method: 'POST', headers: headers(), body: '{"half":' }),
      () => fetch(`${base}/mcp`, { method: 'POST', headers: headers(), body: 'x'.repeat(200_000) }),
      () => fetch(`${base}/mcp`, { method: 'POST', headers: headers() }),
      () =>
        fetch(`${base}/mcp`, {
          method: 'POST',
          headers: headers({ authorization: 'Bearer tg_eval_wrong_wrong' }),
          body: '{}',
        }),
    ];
    const seen: number[] = [];
    for (const f of odd)
      for (let i = 0; i < 3; i++) {
        const r = await f();
        await r.text();
        if (i === 0) seen.push(r.status);
      }
    expect(seen).toEqual([200, 200, 400, 400, 413, 400, 401]);
    expect(busyLogs()).toEqual([]);
  });

  it('callers without a token, and clients that send their body slowly, take no place', async () => {
    const four = await fill();
    const bare = await fetch(`${base}/mcp`, { method: 'POST', body: '{}' });
    expect(bare.status).toBe(401);
    freeAll();
    await expect.poll(() => inside.length, { timeout: 5000 }).toBe(2);
    freeAll();
    await Promise.all(four);
    const slow: Socket[] = [];
    for (let i = 0; i < 6; i++) {
      const s = connect(Number(new URL(base).port), '127.0.0.1');
      s.on('error', () => {});
      s.write(
        `POST /mcp HTTP/1.1\r\nhost: x\r\nauthorization: Bearer ${token}\r\ncontent-type: application/json\r\ncontent-length: 500\r\n\r\n{`,
      );
      slow.push(s);
    }
    await settle();
    const ok = post('view_cart');
    await expect.poll(() => inside.length, { timeout: 5000 }).toBe(1);
    freeAll();
    expect((await ok).status).toBe(200);
    for (const s of slow) s.destroy();
  });

  it('open change subscriptions hold no slot', async () => {
    const leaving = new AbortController();
    const open: Response[] = [];
    for (const id of [1, 2, 3, 4, 5])
      open.push(
        await fetch(`${base}/mcp`, {
          method: 'POST',
          headers: headers({
            'mcp-protocol-version': MODERN,
            'mcp-method': 'subscriptions/listen',
          }),
          body: JSON.stringify({
            jsonrpc: '2.0',
            id,
            method: 'subscriptions/listen',
            params: {
              notifications: { toolsListChanged: true },
              _meta: message('x', true).params._meta,
            },
          }),
          signal: leaving.signal,
        }),
      );
    expect(open.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    const first = await open[0]!.body!.getReader().read();
    expect(Buffer.from(first.value!).toString()).toContain('subscriptions');
    const ok = post('view_cart');
    await expect.poll(() => inside.length, { timeout: 5000 }).toBe(1);
    freeAll();
    expect((await ok).status).toBe(200);
    leaving.abort();
  });

  it('the header of a subscription on another call does not get it past the gate', async () => {
    const sneaky = [1, 2, 3].map(() =>
      fetch(`${base}/mcp`, {
        method: 'POST',
        headers: headers({ 'mcp-method': 'subscriptions/listen' }),
        body: JSON.stringify(message('view_cart', false)),
      }).then((r) => r.text()),
    );
    await settle(300);
    expect(calls).toBeLessThanOrEqual(2);
    await expect
      .poll(() => (freeAll(), Promise.race([Promise.all(sneaky).then(() => true), settle(50)])), {
        timeout: 5000,
      })
      .toBe(true);
  });

  const connectors = {
    'SDK v1': async () => {
      const c = new ClientV1({ name: 'v1', version: '0' });
      await c.connect(
        new TransportV1(new URL(`${base}/mcp`), { requestInit: { headers: headers() } }),
      );
      return c;
    },
    'SDK v2': async () => {
      const c = new ClientV2(
        { name: 'v2', version: '0' },
        { versionNegotiation: { mode: 'auto' } },
      );
      await c.connect(
        new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
          requestInit: { headers: headers() },
        }),
      );
      return c;
    },
  };
  it.each(Object.entries(connectors))(
    '%s: a refusal is an ordinary error it can recover from, on a call and while connecting',
    async (_name, open) => {
      const c = await open();
      const four = await fill();
      await expect(c.callTool({ name: 'search_restaurants', arguments: {} })).rejects.toThrow(
        /busy|503/i,
      );
      await expect(open()).rejects.toThrow(/busy|503/i);
      freeAll();
      await expect.poll(() => inside.length, { timeout: 5000 }).toBe(2);
      freeAll();
      await Promise.all(four);
      const r = await c.callTool({ name: 'search_restaurants', arguments: { limit: 1 } });
      expect(r.isError ?? false).toBe(false);
      await (await open()).close();
      await c.close();
    },
  );

  it('/healthz, sign-in and the web routes answer while /mcp is full', async () => {
    const four = await fill();
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
    const s = await signup(h, { email: 'outside@example.com' });
    expect((await call(h, 'GET', '/api/profile', { cookie: s.sid })).status).toBe(200);
    freeAll();
    await expect.poll(() => inside.length, { timeout: 5000 }).toBe(2);
    freeAll();
    await Promise.all(four);
  });

  it('every chat turn ends while outside clients fill /mcp and its queue', async () => {
    const people = await Promise.all(
      [1, 2, 3].map((i) => signup(h, { email: `turn${i}@example.com` })),
    );
    script = (step) => (step < 2 ? { tool: 'search_restaurants' } : { text: 'Found some.' });
    const four = await fill();
    const turns = await Promise.all(
      people.map((p) =>
        call(h, 'POST', '/api/chat', {
          body: { message: 'find me lunch' },
          cookie: p.sid,
          csrf: p.csrf,
        }),
      ),
    );
    expect(turns.map((t) => [t.status, t.json.reply])).toEqual([
      [200, 'Found some.'],
      [200, 'Found some.'],
      [200, 'Found some.'],
    ]);
    const { rows } = await h.pool.query(
      `SELECT count(*)::int n FROM tool_audit WHERE tool = 'search_restaurants' AND outcome = 'ok' AND user_id = ANY($1)`,
      [people.map((p) => p.id)],
    );
    expect(rows[0].n).toBe(6);
    expect(calls).toBe(2); // the outside clients were still inside all along
    freeAll();
    await expect.poll(() => inside.length, { timeout: 5000 }).toBe(2);
    freeAll();
    await Promise.all(four);
  });

  it('an outside client cannot pass for the Genie', async () => {
    const four = await fill();
    for (const guess of ['', 'true', 'x'.repeat(43)]) {
      const r = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: headers({ 'x-twiggy-inside': guess }),
        body: JSON.stringify(message('search_restaurants', false)),
      });
      expect(r.status).toBe(503);
    }
    freeAll();
    await expect.poll(() => inside.length, { timeout: 5000 }).toBe(2);
    freeAll();
    await Promise.all(four);
  });
});
