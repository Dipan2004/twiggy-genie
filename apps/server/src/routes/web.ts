/**
 * Read-only cookie-plane twins of GET /api/cart and GET /api/orders/:id, plus the user's own order list, for the browser (T16). The bearer routes stay
 * bearer-only (cookies never work there); these use the same services, so the server stays the one source of truth.
 */
import { Hono } from 'hono';
import { z } from 'zod';
import type { Pool } from '@twiggy/db';
import type { ServerConfig } from '../config.js';
import { HttpError, parse } from '../http.js';
import { McpToolError } from '../mcp/errors.js';
import { cookieAuth, originCheck, type Env } from '../middleware/auth.js';
import { viewCart } from '../services/cart.js';
import { listOrders, trackOrder } from '../services/lifecycle.js';

export function webRoutes(pool: Pool, config: ServerConfig): Hono<Env> {
  const app = new Hono<Env>();
  app.use('*', originCheck(config), cookieAuth(pool, { csrf: false }));
  app.get('/cart', async (c) => c.json((await viewCart(pool, c.get('userId'))).cart));
  app.get('/orders', async (c) =>
    c.json({
      orders: await listOrders({ pool, simSpeedup: config.simSpeedup }, c.get('userId')),
    }),
  );
  app.get('/orders/:id', async (c) => {
    const id = parse(z.uuid(), c.req.param('id'));
    try {
      return c.json(
        await trackOrder({ pool, simSpeedup: config.simSpeedup }, c.get('userId'), {
          order_id: id,
        }),
      );
    } catch (e) {
      if (e instanceof McpToolError && e.body.code === 'NOT_FOUND')
        throw new HttpError(404, 'NOT_FOUND', 'No such order');
      throw e;
    }
  });
  return app;
}
