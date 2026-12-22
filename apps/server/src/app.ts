import type { Pool } from '@twiggy/db';
import { Hono } from 'hono';
import type { Logger } from 'pino';
import type { ServerConfig } from './config.js';
import { errorBody, HttpError } from './http.js';
import { authRoutes } from './routes/auth.js';
import { evalTokenRoutes } from './routes/evalToken.js';
import { profileRoutes } from './routes/profile.js';

export interface AppDeps {
  pool: Pool;
  config: ServerConfig;
  logger: Logger;
}

/**
 * REST app for the auth/profile plane (T06). /mcp arrives in T07 and will reuse `bearerAuth`.
 * Logging: method, path (never the query string), status, user id. Never headers, cookies, bodies or tokens.
 */
export function createApp({ pool, config, logger }: AppDeps): Hono {
  const app = new Hono();

  app.get('/healthz', (c) => c.json({ ok: true })); // must not touch the DB

  app.use('/api/*', async (c, next) => {
    const t0 = performance.now();
    await next();
    c.header('cache-control', 'no-store');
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

  app.route('/api/eval/token', evalTokenRoutes(pool, config));
  app.route('/api/auth', authRoutes(pool, config));
  app.route('/api/profile', profileRoutes(pool, config));

  app.notFound((c) => c.json(errorBody('NOT_FOUND', 'No such route'), 404));
  app.onError((err, c) => {
    if (err instanceof HttpError) {
      for (const [k, v] of Object.entries(err.headers)) c.header(k, v);
      return c.json(errorBody(err.code, err.message, err.extra), err.status);
    }
    logger.error({ err: err.message, path: new URL(c.req.url).pathname }, 'unhandled error'); // message only
    return c.json(errorBody('INTERNAL', 'Internal error'), 500);
  });
  return app;
}
