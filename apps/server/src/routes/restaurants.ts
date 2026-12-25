/**
 * GET /api/restaurants and GET /api/restaurants/:id/menu (T19): bearer, READ-ONLY. The same services, arguments, filters and
 * answers as search_restaurants and get_menu, and the same load gate, so neither plane can starve the other.
 */
import { Hono, type Context } from 'hono';
import { restrictionsOf } from '../auth/restrictions.js';
import type { Gate } from '../auth/hasher.js';
import { HttpError, parse } from '../http.js';
import { McpToolError } from '../mcp/errors.js';
import { McpBusy } from '../mcp/index.js';
import { getMenuIn, searchRestaurantsIn } from '../mcp/schemas.js';
import { bearerAuth, type Env } from '../middleware/auth.js';
import { getMenu, searchRestaurants, type CatalogDeps } from '../services/catalog.js';

const TEXT = new Set(['query', 'cuisine', 'dish_query']);
/** The tool's arguments from a query string: numbers and true/false get their type, the strict schema does the rest. */
const args = (c: Context) =>
  Object.fromEntries(
    Object.entries(c.req.query()).map(([k, v]) => [
      k,
      TEXT.has(k)
        ? v
        : v === 'true' || v === 'false'
          ? v === 'true'
          : /^\d+(?:\.\d+)?$/.test(v)
            ? Number(v)
            : v,
    ]),
  );

export function restaurantRoutes(deps: CatalogDeps, gate: Gate): Hono<Env> {
  const app = new Hono<Env>();
  const answer = async <T extends object>(c: Context<Env>, work: () => Promise<T>) => {
    try {
      return c.json(await gate.run(work, c.req.raw.signal));
    } catch (e) {
      if (e instanceof McpBusy)
        throw new HttpError(
          503,
          'BUSY',
          'The server is busy. Try again in a few seconds.',
          {},
          { 'retry-after': '5' },
        );
      if (
        e instanceof McpToolError &&
        (e.body.code === 'NOT_FOUND' || e.body.code === 'VALIDATION')
      )
        throw new HttpError(e.body.code === 'NOT_FOUND' ? 404 : 400, e.body.code, e.message);
      throw e;
    }
  };
  app.get('/', bearerAuth(deps.pool), (c) => {
    const input = parse(searchRestaurantsIn, args(c));
    return answer(c, () =>
      searchRestaurants(deps, c.get('userId'), input, restrictionsOf(c.get('bearer').scopes)),
    );
  });
  app.get('/:id/menu', bearerAuth(deps.pool), (c) => {
    const input = parse(getMenuIn, { ...args(c), restaurant_id: c.req.param('id') });
    return answer(c, () =>
      getMenu(deps, c.get('userId'), input, restrictionsOf(c.get('bearer').scopes)),
    );
  });
  return app;
}
