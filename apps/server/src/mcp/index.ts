/**
 * POST /mcp: stateless Streamable HTTP via the official SDK v2 `createMcpHandler` (T05). We write no JSON-RPC: discovery,
 * initialize (legacy era), tools/list, tools/call, protocol errors, the 64 KB body cap and version checks are the SDK's.
 * Ours: method check, Origin check, the load gate (T12), T06 bearer auth (before any body is looked at), per-request server
 * bound to the token's user.
 */
import { timingSafeEqual } from 'node:crypto';
import { createMcpHandler, McpServer, type McpRequestContext } from '@modelcontextprotocol/server';
import type { Pool } from '@twiggy/db';
import { Hono } from 'hono';
import type { Logger } from 'pino';
import type { z } from 'zod';
import { sha256 } from '../auth/crypto.js';
import { createGate } from '../auth/hasher.js';
import { restrictionsOf } from '../auth/restrictions.js';
import type { ServerConfig } from '../config.js';
import { bearerAuth, originCheck, type AuthVars } from '../middleware/auth.js';
import { addToCartTool } from './tools/addToCart.js';
import { cancelOrderTool } from './tools/cancelOrder.js';
import { getMenuTool } from './tools/getMenu.js';
import { placeOrderTool } from './tools/placeOrder.js';
import { previewOrderTool } from './tools/previewOrder.js';
import { searchRestaurantsTool } from './tools/searchRestaurants.js';
import { trackOrderTool } from './tools/trackOrder.js';
import { viewCartTool } from './tools/viewCart.js';
import {
  notImplemented,
  run,
  TOOLS,
  TOOL_NAMES,
  type ToolContext,
  type ToolHandlers,
} from './registry.js';

export const MAX_BODY_BYTES = 64 * 1024;
export const MCP_SCOPE = 'mcp:tools';
export { TOOL_NAMES };

export interface McpDeps {
  pool: Pool;
  config: ServerConfig;
  logger: Logger;
  /** Tool services. Anything missing is a NOT_IMPLEMENTED boundary (T08-T11 supply them). */
  handlers?: Partial<ToolHandlers>;
  /** The value of INSIDE_HEADER on the calls this process makes to itself (the Genie): they do not pass the gate. */
  inside?: string;
}

export const INSIDE_HEADER = 'x-twiggy-inside';

/** T12: what one request uses: its body, already read, and the tool calls it started. */
type Env = { Variables: AuthVars & { request: Request; work: Promise<unknown>[] } };

export class McpBusy extends Error {
  constructor(readonly why: 'full' | 'timeout') {
    super('mcp is busy');
  }
}

/** Both SDK generations report a non-2xx answer as a failed request with this text. */
const busyResponse = () =>
  new Response(
    JSON.stringify({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32000, message: 'The server is busy. Try again in a few seconds.' },
    }),
    { status: 503, headers: { 'content-type': 'application/json', 'retry-after': '5' } },
  );

/** The same request with its body in memory: at most one chunk over the cap, enough for the SDK to answer 413. */
async function withBody(req: Request): Promise<Request> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = req.body?.getReader();
  while (reader && size <= MAX_BODY_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
  }
  reader?.releaseLock(); // what was not read is dropped by the HTTP server after the reply
  return new Request(req.url, {
    method: req.method,
    headers: req.headers,
    body: Buffer.concat(chunks),
    signal: req.signal,
  });
}

/** A change subscription stays open for as long as the client likes and does no work: the only reply that is not read to its end. */
async function isSubscription(req: Request): Promise<boolean> {
  const method = 'subscriptions/listen';
  if (req.headers.get('mcp-method') !== method) return false;
  const body: unknown = await req
    .clone()
    .json()
    .catch(() => null);
  return (body as { method?: unknown } | null)?.method === method;
}

/**
 * Registered as the tool's input schema so the SDK advertises the strict JSON Schema (additionalProperties:false) but does
 * not reject at its own layer: `run` validates, so a bad call becomes our VALIDATION result (accepted keys listed), audited.
 */
const advertised = (strict: z.ZodType) => ({
  '~standard': {
    version: 1,
    vendor: 'twiggy',
    validate: (v: unknown) => ({ value: v ?? {} }),
    jsonSchema: (strict as unknown as { '~standard': { jsonSchema: unknown } })['~standard']
      .jsonSchema,
  },
});

const KNOWN_TOOLS: ReadonlySet<string> = new Set(TOOL_NAMES);

/**
 * P0-53: an unknown tool name must be an HTTP 4xx JSON error, but SDK v2 answers handler-level errors in-band (HTTP 200),
 * with no hook to change that. This is a deliberately narrow pre-dispatch check, run only AFTER origin and bearer auth.
 * It intercepts ONE shape: a single JSON object `{jsonrpc:"2.0", id, method:"tools/call", params:{name:<string>}}` whose name is
 * not one of our tools. Everything else (malformed JSON, arrays, notifications, other methods, odd shapes, bodies over the
 * cap) goes to the SDK untouched. It reads a CLONE, at most MAX_BODY_BYTES, and looks at four fields; it is not a JSON-RPC parser.
 */
export async function unknownToolResponse(req: Request): Promise<Response | null> {
  const declared = Number(req.headers.get('content-length') ?? 0);
  if (declared > MAX_BODY_BYTES) return null; // the SDK answers 413
  const reader = req.clone().body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_BODY_BYTES) {
      void reader.cancel(); // settles only when the SDK has let go of the original too: never wait for it
      return null;
    }
    chunks.push(value);
  }
  let msg: unknown;
  try {
    msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return null; // malformed: the SDK's own parse error
  }
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return null;
  const m = msg as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
  const params = m.params as { name?: unknown } | null | undefined;
  if (
    m.jsonrpc !== '2.0' ||
    m.method !== 'tools/call' ||
    (typeof m.id !== 'string' && typeof m.id !== 'number') || // a notification has no id: not ours
    !params ||
    typeof params !== 'object' ||
    typeof params.name !== 'string' ||
    KNOWN_TOOLS.has(params.name)
  )
    return null;
  return new Response(
    JSON.stringify({
      jsonrpc: '2.0',
      id: m.id,
      error: {
        code: -32602,
        message: `Unknown tool. Available tools: ${TOOL_NAMES.join(', ')}.`,
        data: { accepted_tools: TOOL_NAMES },
      },
    }),
    { status: 400, headers: { 'content-type': 'application/json' } },
  );
}

export function mcpRoutes({ pool, config, logger, handlers, inside }: McpDeps) {
  // implemented services first, then whatever the caller injects (tests), over the NOT_IMPLEMENTED boundary
  const catalog = { pool, eta: config.eta };
  const orders = {
    pool,
    eta: config.eta,
    highValueThresholdInr: config.highValueThresholdInr,
    previewTtlSeconds: config.previewTtlSeconds,
    simSpeedup: config.simSpeedup,
  };
  const lifecycle = { pool, simSpeedup: config.simSpeedup };
  const all: ToolHandlers = {
    ...notImplemented(),
    search_restaurants: searchRestaurantsTool(catalog),
    get_menu: getMenuTool(catalog),
    add_to_cart: addToCartTool(),
    preview_order: previewOrderTool(orders),
    place_order: placeOrderTool(orders),
    view_cart: viewCartTool(),
    track_order: trackOrderTool(lifecycle),
    cancel_order: cancelOrderTool(lifecycle),
    ...handlers,
  };

  const buildServer = (ctx: McpRequestContext): McpServer => {
    const userId = ctx.authInfo?.clientId;
    if (!userId) throw new Error('authInfo missing'); // fail closed: never serve an unauthenticated instance
    const tokenId =
      typeof ctx.authInfo?.extra?.tokenId === 'string' ? ctx.authInfo.extra.tokenId : null;
    const work = ctx.authInfo?.extra?.work as Promise<unknown>[];
    const restrictions = restrictionsOf(ctx.authInfo?.scopes ?? []);
    const tctx: ToolContext = { userId, tokenId, pool, restrictions };
    const server = new McpServer({ name: 'twiggy-genie', version: '0.1.0' });
    for (const name of TOOL_NAMES) {
      const t = TOOLS[name];
      server.registerTool(
        name,
        {
          description: t.description,
          inputSchema: advertised(t.input) as never,
          outputSchema: t.output as never,
        },
        ((args: unknown) => {
          const running = run(name, args, tctx, { handlers: all, logger });
          work.push(running);
          return running;
        }) as never,
      );
    }
    return server;
  };

  const handler = createMcpHandler(buildServer, {
    maxRequestBodySize: MAX_BODY_BYTES,
    onerror: (e) => logger.error({ err: e.message }, 'mcp transport error'), // message only: never tokens or bodies
  });

  const gate = createGate(config.mcpMaxInFlight, config.mcpMaxQueue, {
    maxWaitMs: config.mcpMaxWaitMs,
    refusal: (why) => new McpBusy(why),
  });
  const fromInside = (sent: string | undefined) =>
    inside !== undefined && sent !== undefined && timingSafeEqual(sha256(sent), sha256(inside));

  const app = new Hono<Env>();
  // Stateless: there is no stream to open or session to close. 405 before auth (reveals nothing).
  app.on(['GET', 'DELETE', 'PUT', 'PATCH', 'HEAD', 'OPTIONS'], '/', (c) => {
    c.header('allow', 'POST');
    return c.json({ error: { code: 'METHOD_NOT_ALLOWED', message: 'Use POST' } }, 405);
  });
  app.post(
    '/',
    originCheck(config),
    // T12, the load gate. A slot is held for the server's own work only, never for a slow client: the body is read before
    // the queue and the reply is read to its end here. It is given back when the tool itself has finished, also when the
    // client left (the SDK then ends the reply at once, but a tool that has started runs on).
    async (c, next) => {
      const { signal } = c.req.raw;
      c.set('work', []);
      if (!c.req.header('authorization')) return next(); // 401 without any work: takes no place in the queue
      try {
        c.set('request', await withBody(c.req.raw));
      } catch {
        return new Response(null, { status: 400 }); // the client stopped sending
      }
      if (fromInside(c.req.header(INSIDE_HEADER))) return next();
      try {
        return await gate.run(async () => {
          const subscription = await isSubscription(c.get('request'));
          await next();
          if (subscription) return;
          try {
            const reply = c.res;
            const body = reply.body && (await reply.arrayBuffer());
            c.res = undefined; // or Hono would merge the old reply's headers into the new one
            c.res = new Response(body, reply);
          } finally {
            await Promise.allSettled(c.get('work'));
          }
        }, signal);
      } catch (e) {
        if (signal.aborted) return new Response(null, { status: 499 }); // nobody is there to read it
        if (!(e instanceof McpBusy)) throw e;
        logger.warn({ reason: e.why, inFlight: gate.inFlight, queued: gate.queued }, 'mcp busy');
        return busyResponse();
      }
    },
    bearerAuth(pool, { scope: MCP_SCOPE }),
    async (c, next) => (await unknownToolResponse(c.get('request'))) ?? next(), // after auth, before the SDK
    (c) => {
      const b = c.get('bearer');
      return handler.fetch(c.get('request'), {
        authInfo: {
          token: '[redacted]',
          clientId: b.user_id,
          scopes: b.scopes,
          extra: { tokenId: b.token_id, work: c.get('work') },
        },
      });
    },
  );
  return { app, gate, close: () => handler.close() };
}
