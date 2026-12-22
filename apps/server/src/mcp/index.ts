/**
 * POST /mcp: stateless Streamable HTTP via the official SDK v2 `createMcpHandler` (T05). We write no JSON-RPC: discovery,
 * initialize (legacy era), tools/list, tools/call, protocol errors, the 64 KB body cap and version checks are the SDK's.
 * Ours: method gate, Origin check, T06 bearer auth (before any body is read), per-request server bound to the token's user.
 */
import { createMcpHandler, McpServer, type McpRequestContext } from '@modelcontextprotocol/server';
import type { Pool } from '@twiggy/db';
import { Hono } from 'hono';
import type { Logger } from 'pino';
import type { z } from 'zod';
import type { ServerConfig } from '../config.js';
import { bearerAuth, originCheck, type Env } from '../middleware/auth.js';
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

export function mcpRoutes({ pool, config, logger, handlers }: McpDeps) {
  const all: ToolHandlers = { ...notImplemented(), ...handlers };

  const buildServer = (ctx: McpRequestContext): McpServer => {
    const userId = ctx.authInfo?.clientId;
    if (!userId) throw new Error('authInfo missing'); // fail closed: never serve an unauthenticated instance
    const tokenId =
      typeof ctx.authInfo?.extra?.tokenId === 'string' ? ctx.authInfo.extra.tokenId : null;
    const tctx: ToolContext = { userId, tokenId, pool };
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
        ((args: unknown) => run(name, args, tctx, { handlers: all, logger })) as never,
      );
    }
    return server;
  };

  const handler = createMcpHandler(buildServer, {
    maxRequestBodySize: MAX_BODY_BYTES,
    onerror: (e) => logger.error({ err: e.message }, 'mcp transport error'), // message only: never tokens or bodies
  });

  const app = new Hono<Env>();
  // Stateless: there is no stream to open or session to close. 405 before auth (reveals nothing).
  app.on(['GET', 'DELETE', 'PUT', 'PATCH', 'HEAD', 'OPTIONS'], '/', (c) => {
    c.header('allow', 'POST');
    return c.json({ error: { code: 'METHOD_NOT_ALLOWED', message: 'Use POST' } }, 405);
  });
  app.post('/', originCheck(config), bearerAuth(pool, { scope: MCP_SCOPE }), (c) => {
    const b = c.get('bearer');
    return handler.fetch(c.req.raw, {
      authInfo: {
        token: '[redacted]',
        clientId: b.user_id,
        scopes: b.scopes,
        extra: { tokenId: b.token_id },
      },
    });
  });
  return { app, close: () => handler.close() };
}
