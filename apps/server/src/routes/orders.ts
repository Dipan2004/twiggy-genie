/** GET /api/orders/:id: bearer, READ-ONLY for the caller (HANDOFF §4.1). Same service as track_order; no mutation verbs. */
import { Hono } from 'hono';
import { z } from 'zod';
import { HttpError, parse } from '../http.js';
import { McpToolError } from '../mcp/errors.js';
import { bearerAuth, type Env } from '../middleware/auth.js';
import { trackOrder, type LifecycleDeps } from '../services/lifecycle.js';

export function orderRoutes(deps: LifecycleDeps): Hono<Env> {
  const app = new Hono<Env>();
  app.get('/:id', bearerAuth(deps.pool), async (c) => {
    const id = parse(z.uuid(), c.req.param('id'));
    try {
      return c.json(await trackOrder(deps, c.get('userId'), { order_id: id }));
    } catch (e) {
      // unknown and foreign are one answer, exactly as for the tool
      if (e instanceof McpToolError && e.body.code === 'NOT_FOUND')
        throw new HttpError(404, 'NOT_FOUND', 'No such order');
      throw e;
    }
  });
  return app;
}
