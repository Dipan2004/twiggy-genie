/**
 * SPIKE (T05), NOT application code. See README.md in this directory.
 * Minimal Hono app proving: official MCP SDK, stateless Streamable HTTP (web-standard transport),
 * bearer auth, /healthz without DB, one interactive transaction through the shared `withTx`.
 */
import { createHash } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/sdk/types.js';
import { Hono } from 'hono';
import { z } from 'zod';
import { withTx, type Pool } from '@twiggy/db';

export const MAX_BODY_BYTES = 64 * 1024; // HANDOFF §3: body size cap 64 KB

export interface SpikeToken {
  user_id: string;
  /** epoch ms; absent = never expires */
  expires_at_ms?: number;
}
export interface SpikeOptions {
  /** raw bearer token -> record. Only sha256 hashes are kept in memory. */
  tokens: Record<string, SpikeToken>;
  allowedOrigins?: string[];
  /** When given, `spike_tx` is registered. */
  pool?: Pool;
  now?: () => number;
}

const sha = (s: string) => createHash('sha256').update(s).digest();
const jsonRpcError = (
  status: number,
  code: number,
  message: string,
  headers: Record<string, string> = {},
) =>
  new Response(JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null }), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

function buildServer(userId: string, pool?: Pool): McpServer {
  const server = new McpServer({ name: 'twiggy-spike', version: '0.0.0' });
  const sc = (v: Record<string, unknown>) => ({
    content: [{ type: 'text' as const, text: JSON.stringify(v) }],
    structuredContent: v,
  });

  server.registerTool(
    'spike_whoami',
    {
      description: 'Returns the user bound to the bearer token.',
      inputSchema: z.strictObject({}),
      outputSchema: z.strictObject({ user_id: z.string() }),
    },
    () => sc({ user_id: userId }),
  );
  server.registerTool(
    'spike_echo',
    {
      description: 'Echo.',
      inputSchema: z.strictObject({ text: z.string().max(100) }),
      outputSchema: z.strictObject({ text: z.string() }),
    },
    ({ text }) => sc({ text }),
  );
  server.registerTool(
    'spike_fail',
    { description: 'Always throws.', inputSchema: z.strictObject({}) },
    () => {
      throw new Error('spike failure (expected)');
    },
  );
  if (pool) {
    server.registerTool(
      'spike_tx',
      {
        description: 'BEGIN; SELECT … FOR UPDATE; UPDATE; COMMIT on spike_counter.',
        inputSchema: z.strictObject({}),
        outputSchema: z.strictObject({ value: z.number() }),
      },
      async () =>
        sc(
          await withTx(
            async (tx) => {
              const { rows } = await tx.query<{ n: number }>(
                'SELECT n FROM spike_counter WHERE id = 1 FOR UPDATE',
              );
              const next = rows[0]!.n + 1;
              await tx.query('UPDATE spike_counter SET n = $1 WHERE id = 1', [next]);
              return { value: next };
            },
            { pool },
          ),
        ),
    );
  }
  return server;
}

export function createSpikeApp(opts: SpikeOptions): Hono {
  const now = opts.now ?? Date.now;
  const byHash = new Map(
    Object.entries(opts.tokens).map(([raw, rec]) => [sha(raw).toString('hex'), rec]),
  );
  const app = new Hono();

  // Must not touch the database (an external pinger hits this).
  app.get('/healthz', (c) => c.json({ ok: true }));

  app.all('/mcp', async (c) => {
    const req = c.req.raw;
    const unauthorized = () =>
      jsonRpcError(401, -32001, 'Unauthorized', {
        'www-authenticate': 'Bearer realm="twiggy", error="invalid_token"',
      });

    // Origin: browsers only. Absent Origin is allowed (curl, SDK clients).
    const origin = req.headers.get('origin');
    if (origin !== null && !(opts.allowedOrigins ?? []).includes(origin))
      return jsonRpcError(403, -32000, 'Forbidden origin');

    // Bearer auth. Header only: never query string or cookie.
    const m = /^Bearer ([A-Za-z0-9._~+/=-]{8,200})$/.exec(req.headers.get('authorization') ?? '');
    if (!m) return unauthorized();
    const rec = byHash.get(sha(m[1]!).toString('hex')); // lookup by SHA-256: the raw token is never compared or stored
    if (!rec) return unauthorized();
    if (rec.expires_at_ms !== undefined && rec.expires_at_ms <= now()) return unauthorized();

    // Stateless server: no sessions, no SSE stream, nothing to delete.
    if (req.method !== 'POST')
      return jsonRpcError(405, -32000, 'Method not allowed', { allow: 'POST' });

    if (!(req.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json'))
      return jsonRpcError(415, -32000, 'Content-Type must be application/json');
    const declared = Number(req.headers.get('content-length') ?? '0');
    if (declared > MAX_BODY_BYTES) return jsonRpcError(413, -32000, 'Request body too large');

    // Read with a hard cap (covers chunked bodies with no Content-Length).
    const reader = req.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel();
        return jsonRpcError(413, -32000, 'Request body too large');
      }
      chunks.push(value);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      return jsonRpcError(400, -32700, 'Parse error');
    }

    if (Array.isArray(parsed) && parsed.length === 0)
      return jsonRpcError(400, -32600, 'Invalid Request: empty batch');

    // Unsupported protocol version header => clean 4xx (never 5xx, never a hang).
    const pv = req.headers.get('mcp-protocol-version');
    if (pv !== null && !SUPPORTED_PROTOCOL_VERSIONS.includes(pv))
      return jsonRpcError(
        400,
        -32000,
        `Unsupported MCP-Protocol-Version: ${pv.slice(0, 40)}. Supported: ${SUPPORTED_PROTOCOL_VERSIONS.join(', ')}`,
      );

    // Fresh server + transport per request: nothing is shared between requests or users.
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    const server = buildServer(rec.user_id, opts.pool);
    await server.connect(transport);
    try {
      return await transport.handleRequest(req, {
        parsedBody: parsed,
        authInfo: { token: '[redacted]', clientId: rec.user_id, scopes: [] },
      });
    } finally {
      // Response is fully built (JSON mode); release the per-request objects.
      void server.close().catch(() => undefined);
    }
  });

  app.onError((err, c) => {
    console.error(`[spike] unhandled error: ${err.message}`); // message only: never tokens or bodies
    return c.json(
      { jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null },
      500,
    );
  });
  return app;
}
