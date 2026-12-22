/**
 * POST /api/eval/token: the mandatory evaluation contract. No auth, NO per-IP rate limit (D10: a harness calls
 * it from one IP). Protection is the cap on live eval users + GC of expired ones (A28).
 * Response is exactly {"token":"..."} with HTTP 200; unknown request keys are ignored.
 */
import type { Pool } from '@twiggy/db';
import { Hono } from 'hono';
import { EvalCapReached, mintEvalUser } from '../auth/store.js';
import type { ServerConfig } from '../config.js';
import { HttpError, parse, readJson } from '../http.js';
import { evalTokenSchema } from '../schemas/profile.js';

export function evalTokenRoutes(pool: Pool, config: ServerConfig): Hono {
  const app = new Hono();
  app.post('/', async (c) => {
    const body = parse(evalTokenSchema, await readJson(c));
    try {
      const token = await mintEvalUser(
        pool,
        {
          diet: body.diet,
          allergens: body.allergens,
          city: body.city,
          budget: body.budget,
          address: body.address,
        },
        config.tokenTtlHours,
        config.evalUserCap,
        config.evalEvictMinAgeMinutes,
      );
      return c.json({ token });
    } catch (e) {
      if (e instanceof EvalCapReached)
        throw new HttpError(
          503,
          'EVAL_CAPACITY',
          'Evaluation capacity reached; retry shortly',
          {},
          { 'retry-after': '60' },
        );
      throw e;
    }
  });
  return app;
}
