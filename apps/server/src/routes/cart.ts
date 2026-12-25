/** GET /api/cart: bearer, READ-ONLY (HANDOFF §4.1). Cart mutations exist only as MCP tools. */
import type { Pool } from '@twiggy/db';
import { Hono } from 'hono';
import { restrictionsOf } from '../auth/restrictions.js';
import { bearerAuth, type Env } from '../middleware/auth.js';
import { viewCart } from '../services/cart.js';

export function cartRoutes(pool: Pool): Hono<Env> {
  const app = new Hono<Env>();
  app.get('/', bearerAuth(pool), async (c) =>
    c.json(await viewCart(pool, c.get('userId'), restrictionsOf(c.get('bearer').scopes))),
  );
  return app;
}
