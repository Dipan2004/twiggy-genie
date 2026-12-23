/**
 * Regression pins for how errors surface through the REAL SDK v2 client in each protocol era. These document the
 * behaviour clients will see (verified 2026-12-22 against @modelcontextprotocol/client 2.6.0); an SDK bump that
 * changes any of it must be a conscious decision, not a surprise.
 */
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { McpToolError } from '../src/mcp/errors.ts';
import type { ToolHandlers } from '../src/mcp/registry.ts';
import { call, harness, stopServer, type Harness } from './helpers.ts';

let h: Harness;
let url: string;
let srv: ReturnType<typeof serve>;
const handlers: Partial<ToolHandlers> = {
  // every tool is real now except T11's; this stub is the registry-level "service not built" probe (T10 built preview_order)
  preview_order: async () => {
    throw new McpToolError('NOT_IMPLEMENTED', 'stub');
  },
  track_order: async () => {
    throw new McpToolError('NOT_FOUND', 'No such order.', { suggestion: 'Check the id.' });
  },
  cancel_order: async () => {
    throw new Error('boom: postgres://u:p@h/db tg_eval_SECRETSECRET');
  },
};
beforeAll(async () => {
  h = await harness({}, handlers);
  srv = await new Promise((r) => {
    const s = serve({ fetch: h.app.fetch, port: 0, hostname: '127.0.0.1' }, () => r(s));
  });
  url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
}, 180_000);
afterAll(async () => {
  await h.app.close();
  srv.close();
  (srv as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
  await h.stop();
  await stopServer();
});

type Mode = 'legacy' | 'auto';
const token = async () =>
  (await call(h, 'POST', '/api/eval/token', { body: { diet: 'veg' } })).json.token as string;
const connect = async (t: string, mode: Mode) => {
  const client = new Client({ name: 'err', version: '0' }, { versionNegotiation: { mode } });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${t}` } },
    }),
  );
  return client;
};
const errOf = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: Error & { code?: unknown; status?: number }) => e,
  );

describe.each([
  ['LEGACY', 'legacy' as Mode, { unknown: 'SdkHttpError', status: 400, auth: 'SdkHttpError' }],
  ['MODERN', 'auto' as Mode, { unknown: 'ProtocolError', status: undefined, auth: 'SdkHttpError' }],
])('%s era: how errors reach a real client', (_n, mode, exp) => {
  it('unknown tool: HTTP 400 JSON-RPC -32602; the client throws the era-specific class', async () => {
    const c = await connect(await token(), mode);
    try {
      const e = await errOf(c.callTool({ name: 'no_such_tool', arguments: {} }));
      expect(e).not.toBeNull();
      expect(e!.constructor.name).toBe(exp.unknown);
      if (exp.status) expect((e as { status?: number }).status).toBe(exp.status);
      expect(JSON.stringify(e!.message)).toMatch(
        /-32602|Unknown tool|accepted_tools|Available tools/,
      );
      // the connection is still usable
      expect((await c.listTools()).tools).toHaveLength(8);
    } finally {
      await c.close();
    }
  });
  it('argument validation is an isError RESULT with structuredContent (never a thrown protocol error)', async () => {
    const c = await connect(await token(), mode);
    try {
      const r = await c.callTool({ name: 'view_cart', arguments: { user_id: 'x' } });
      expect(r.isError).toBe(true);
      expect(r.structuredContent).toMatchObject({
        error: { code: 'VALIDATION', retryable: false },
      });
      expect(JSON.stringify(r.content)).toContain('Accepted keys');
    } finally {
      await c.close();
    }
  });
  it('a service error is an isError result carrying code, message and suggestion', async () => {
    const c = await connect(await token(), mode);
    try {
      const r = await c.callTool({ name: 'track_order', arguments: {} });
      expect(r.isError).toBe(true);
      expect(r.structuredContent).toEqual({
        error: {
          code: 'NOT_FOUND',
          message: 'No such order.',
          retryable: false,
          suggestion: 'Check the id.',
        },
      });
    } finally {
      await c.close();
    }
  });
  it('an unexpected exception is a generic INTERNAL result: nothing of the original error reaches the client', async () => {
    const c = await connect(await token(), mode);
    try {
      const r = await c.callTool({
        name: 'cancel_order',
        arguments: { order_id: crypto.randomUUID() },
      });
      expect(r.isError).toBe(true);
      expect(r.structuredContent).toMatchObject({ error: { code: 'INTERNAL', retryable: true } });
      const dump = JSON.stringify(r);
      for (const leak of ['boom', 'postgres://', 'tg_eval_', 'SECRET'])
        expect(dump).not.toContain(leak);
    } finally {
      await c.close();
    }
  });
  it('a bad or missing token fails the CONNECT fast with HTTP 401 (no OAuth flow, no hang)', async () => {
    const t0 = performance.now();
    const e = await errOf(connect('nope-nope-nope-nope', mode));
    expect(e).not.toBeNull();
    expect(e!.constructor.name).toBe(exp.auth);
    expect((e as { status?: number }).status).toBe(401);
    expect(performance.now() - t0).toBeLessThan(5000);
  });
  it('an unbuilt tool answers NOT_IMPLEMENTED as a result, and a known tool still works afterwards', async () => {
    const c = await connect(await token(), mode);
    try {
      const r = await c.callTool({ name: 'preview_order', arguments: {} });
      expect(r.structuredContent).toMatchObject({ error: { code: 'NOT_IMPLEMENTED' } });
      expect(
        (await c.callTool({ name: 'get_menu', arguments: { restaurant_id: 'R001' } })).isError,
      ).toBeFalsy();
    } finally {
      await c.close();
    }
  });
});

describe('raw HTTP shape of the error responses (what a non-SDK client sees)', () => {
  const post = async (body: string, headers: Record<string, string> = {}, t?: string) => {
    const res = await fetch(`${url}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(t ? { authorization: `Bearer ${t}` } : {}),
        ...headers,
      },
      body,
    });
    return {
      status: res.status,
      ct: res.headers.get('content-type') ?? '',
      text: await res.text(),
    };
  };
  it('unknown tool => 400 application/json with a JSON-RPC error that carries the request id', async () => {
    const t = await token();
    const r = await post(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'abc-1',
        method: 'tools/call',
        params: { name: 'zzz', arguments: {} },
      }),
      {},
      t,
    );
    expect(r.status).toBe(400);
    expect(r.ct).toMatch(/^application\/json/);
    expect(JSON.parse(r.text)).toMatchObject({
      jsonrpc: '2.0',
      id: 'abc-1',
      error: { code: -32602 },
    });
  });
  it('an unknown tool is still a plain JSON-RPC error for the SDK: a KNOWN tool called legacy-raw is a 200 event stream', async () => {
    const t = await token();
    const r = await post(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'view_cart', arguments: {} },
      }),
      {},
      t,
    );
    expect(r.status).toBe(200);
    expect(r.ct).toMatch(/text\/event-stream/); // legacy-era answers are one SSE event (T05 finding)
    expect(r.text).toContain('data: ');
  });
  it("malformed JSON and an unsupported protocol version keep the SDK's own 4xx JSON errors", async () => {
    const t = await token();
    const bad = await post('{"jsonrpc":', {}, t);
    expect(bad.status).toBe(400);
    expect(bad.ct).toMatch(/application\/json/);
    expect(JSON.parse(bad.text).error).toBeTruthy();
    const ver = await post(
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      { 'mcp-protocol-version': '1999-01-01' },
      t,
    );
    expect(ver.status).toBeGreaterThanOrEqual(400);
    expect(ver.status).toBeLessThan(500);
  });
});
