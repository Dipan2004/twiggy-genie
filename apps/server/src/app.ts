import { randomBytes, randomUUID } from 'node:crypto';
import { isDbTimeout, type Pool } from '@twiggy/db';
import type { Llm } from '@twiggy/llm';
import { Hono, type MiddlewareHandler } from 'hono';
import { secureHeaders } from 'hono/secure-headers';
import type { Logger } from 'pino';
import { serveWeb } from './web.js';
import { createHasher, type Hasher } from './auth/hasher.js';
import { allow, cleanup } from './auth/store.js';
import type { ToolHandlers } from './mcp/registry.js';
import type { ServerConfig } from './config.js';
import { errorBody, HttpError } from './http.js';
import { INSIDE_HEADER, mcpRoutes } from './mcp/index.js';
import { requestLog } from './requestLog.js';
import { authRoutes } from './routes/auth.js';
import { chatRoutes } from './routes/chat.js';
import { webRoutes } from './routes/web.js';
import { evalTokenRoutes } from './routes/evalToken.js';
import { cartRoutes } from './routes/cart.js';
import { orderRoutes } from './routes/orders.js';
import { profileRoutes } from './routes/profile.js';
import { restaurantRoutes } from './routes/restaurants.js';

export interface AppDeps {
  pool: Pool;
  config: ServerConfig;
  logger: Logger;
  /** Tests inject a small gate; production builds one from the config. */
  hasher?: Hasher;
  /** MCP tool services (T08-T11). Missing tools answer NOT_IMPLEMENTED. */
  handlers?: Partial<ToolHandlers>;
  /** The Genie's model adapter (T13). Absent = /api/chat answers 503 and nothing else changes. */
  llm?: Llm;
  /** How the Genie reaches /mcp (default: real fetch to GENIE_MCP_URL). Tests route it into this app. */
  mcpFetch?: typeof fetch;
  /** Folder of the built web app (apps/web/dist). Absent = API only (tests, and dev, where Vite serves the web app). */
  webRoot?: string;
}

/**
 * REST app for the auth/profile plane (T06). /mcp arrives in T07 and will reuse `bearerAuth`.
 * Logging: request id, method, path (never the query string), status, time, tool name. Never headers, cookies, bodies or tokens.
 */
/** The Hono app plus `close()` for the MCP handler and the password worker (call on shutdown, after the server has drained). */
export type App = Hono & { close(): Promise<void> };

export function createApp({
  pool,
  config,
  logger,
  hasher = createHasher(config.hashMaxInFlight, config.hashMaxQueue, { logger }),
  handlers,
  llm,
  mcpFetch,
  webRoot,
}: AppDeps): App {
  const app = new Hono();
  let lastCleanupAttempt = 0;

  // T15: the page loads nothing from anywhere else and cannot be framed; the rest are Hono's defaults (HSTS, nosniff, ...)
  app.use(
    '*',
    secureHeaders({
      xFrameOptions: 'DENY',
      contentSecurityPolicy: {
        defaultSrc: ["'self'"],
        imgSrc: ["'self'", 'data:'],
        objectSrc: ["'none'"],
        baseUri: ["'none'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
      },
    }),
  );
  app.get('/healthz', (c) => c.json({ ok: true })); // must not touch the DB

  const logged: MiddlewareHandler = async (c, next) => {
    const t0 = performance.now();
    const request_id = randomUUID(); // ours, never the caller's: it goes into the logs
    await requestLog.run({ request_id }, async () => {
      await next();
      c.header('cache-control', 'no-store');
      c.header('x-request-id', request_id);
      logger.info(
        {
          method: c.req.method,
          path: new URL(c.req.url).pathname,
          status: c.res.status,
          ms: Math.round(performance.now() - t0),
        },
        'request',
      );
    });
  };
  app.use('/api/*', logged);
  app.use('/mcp/*', logged); // also matches /mcp

  // W1: bounded, opportunistic cleanup. No worker, no timer (nothing keeps Neon awake): a write request runs it at
  // most once per 10 min per instance, and a DB gate lets only one instance per 10 min do the work.
  app.use('/api/*', async (c, next) => {
    await next();
    if (c.req.method !== 'POST' || Date.now() - lastCleanupAttempt < 600_000) return;
    lastCleanupAttempt = Date.now();
    try {
      if (await allow(pool, 'cleanup:run', 1, 600)) await cleanup(pool);
    } catch (e) {
      logger.error({ err: (e as Error).message }, 'cleanup failed'); // never fails the request
    }
  });

  // The Genie's own calls to /mcp carry a secret that only this process knows, so they never wait behind outside clients
  // (the number of chat turns already bounds them). It is not a login: the bearer token is checked as for everyone.
  const inside = randomBytes(32).toString('base64url');
  const insideFetch = ((u, i) => {
    const headers = new Headers(i?.headers);
    headers.set(INSIDE_HEADER, inside);
    return (mcpFetch ?? fetch)(u, { ...i, headers });
  }) as typeof fetch;
  const mcp = mcpRoutes({ pool, config, logger, handlers, inside });
  app.route('/mcp', mcp.app);

  app.route('/api/eval/token', evalTokenRoutes(pool, config));
  app.route('/api/auth', authRoutes(pool, config, hasher));
  app.route('/api/profile', profileRoutes(pool, config));
  app.route('/api/chat', chatRoutes({ pool, config, logger, llm, mcpFetch: insideFetch }));
  app.route('/api/web', webRoutes(pool, config));
  app.route('/api/cart', cartRoutes(pool));
  app.route('/api/restaurants', restaurantRoutes({ pool, eta: config.eta }, mcp.gate));
  app.route('/api/orders', orderRoutes({ pool, simSpeedup: config.simSpeedup }));

  if (webRoot) serveWeb(app, webRoot); // last: every route above wins

  app.notFound((c) => c.json(errorBody('NOT_FOUND', 'No such route'), 404));
  app.onError((err, c) => {
    if (err instanceof HttpError) {
      for (const [k, v] of Object.entries(err.headers)) c.header(k, v);
      return c.json(errorBody(err.code, err.message, err.extra), err.status);
    }
    if (isDbTimeout(err)) {
      logger.warn(
        { code: (err as { code?: string }).code ?? 'pool', path: new URL(c.req.url).pathname },
        'database unavailable',
      );
      c.header('retry-after', '2');
      return c.json(errorBody('DB_BUSY', 'The service is busy; retry shortly'), 503);
    }
    logger.error({ err: err.message, path: new URL(c.req.url).pathname }, 'unhandled error'); // message only
    return c.json(errorBody('INTERNAL', 'Internal error'), 500);
  });
  return Object.assign(app, {
    close: async () => {
      await hasher.close();
      await mcp.close();
    },
  });
}
