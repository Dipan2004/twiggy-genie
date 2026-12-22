/**
 * SPIKE (T05 follow-up), NOT application code. SDK v2 `createMcpHandler` behind Hono + bearer auth.
 * We write NO JSON-RPC: every MCP response (discover, initialize, tools/*, errors) comes from the SDK.
 */
import { createHash } from 'node:crypto';
import { originValidation } from '@modelcontextprotocol/hono';
import {
  createMcpHandler,
  McpServer,
  type AuthInfo,
  type McpRequestContext,
} from '@modelcontextprotocol/server';
import { Hono } from 'hono';
import { z } from 'zod';
import { withTx, type Pool } from '@twiggy/db';

export const MAX_BODY_BYTES = 64 * 1024;

export interface SpikeToken {
  user_id: string;
  expires_at_ms?: number;
}
export interface SpikeV2Options {
  tokens: Record<string, SpikeToken>;
  /** Origin HOSTNAMES (port-agnostic, adapter convention). Absent Origin is always allowed. */
  allowedOrigins?: string[];
  pool?: Pool;
  now?: () => number;
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const deny = (status: number, message: string, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message }, id: null }), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

/** The same tool surface for both eras. `era` is reported only so tests can prove which path served the call. */
function buildServer(ctx: McpRequestContext, pool?: Pool): McpServer {
  const userId = ctx.authInfo?.clientId;
  if (!userId) throw new Error('authInfo missing'); // fail closed: never serve an unauthenticated instance
  const server = new McpServer({ name: 'twiggy-spike-v2', version: '0.0.0' });
  const sc = (v: Record<string, unknown>) => ({
    content: [{ type: 'text' as const, text: JSON.stringify(v) }],
    structuredContent: v,
  });

  server.registerTool(
    'spike_whoami',
    {
      description: 'Returns the user bound to the bearer token.',
      inputSchema: z.strictObject({}),
      outputSchema: z.strictObject({ user_id: z.string(), era: z.string() }),
    },
    () => sc({ user_id: userId, era: ctx.era }),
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

export function createSpikeV2App(opts: SpikeV2Options) {
  const now = opts.now ?? Date.now;
  const byHash = new Map(Object.entries(opts.tokens).map(([raw, rec]) => [sha(raw), rec]));
  const handler = createMcpHandler((ctx) => buildServer(ctx, opts.pool), {
    maxRequestBodySize: MAX_BODY_BYTES, // SDK answers 413 itself, also for chunked bodies
    onerror: (e) => console.error(`[spike-v2] ${e.message}`), // message only: never tokens or bodies
  });
  const app = new Hono<{ Variables: { authInfo: AuthInfo } }>();

  app.get('/healthz', (c) => c.json({ ok: true })); // no DB

  // Official adapter middleware: Origin hostname allow-list; absent Origin passes, present-but-unlisted => 403.
  app.use('/mcp', originValidation(opts.allowedOrigins ?? []));

  // Bearer auth BEFORE anything reads the body. Header only (never query string or cookie).
  app.use('/mcp', async (c, next) => {
    const unauthorized = () =>
      deny(401, 'Unauthorized', {
        'www-authenticate': 'Bearer realm="twiggy", error="invalid_token"',
      });
    const m = /^Bearer ([A-Za-z0-9._~+/=-]{8,200})$/.exec(c.req.header('authorization') ?? '');
    if (!m) return unauthorized();
    const rec = byHash.get(sha(m[1]!));
    if (!rec || (rec.expires_at_ms !== undefined && rec.expires_at_ms <= now()))
      return unauthorized();
    c.set('authInfo', { token: '[redacted]', clientId: rec.user_id, scopes: [] });
    await next();
  });

  app.all('/mcp', (c) => handler.fetch(c.req.raw, { authInfo: c.get('authInfo') }));

  app.onError((err, c) => {
    console.error(`[spike-v2] unhandled error: ${err.message}`);
    return c.json(
      { jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null },
      500,
    );
  });
  return { app, close: () => handler.close() };
}
