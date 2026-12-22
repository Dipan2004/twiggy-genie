/** GET/PUT /api/profile: cookie plane only. Raising the L1 budget (budget_inr) is therefore cookie-only (A13). */
import type { Pool } from '@twiggy/db';
import { Hono } from 'hono';
import { getProfile, updateProfile } from '../auth/store.js';
import type { ServerConfig } from '../config.js';
import { HttpError, parse, readJson } from '../http.js';
import { cookieAuth, originCheck, type Env } from '../middleware/auth.js';
import { profileUpdateSchema } from '../schemas/profile.js';

export function profileRoutes(pool: Pool, config: ServerConfig): Hono<Env> {
  const app = new Hono<Env>();

  app.get('/', cookieAuth(pool, { csrf: false }), async (c) => {
    const user = await getProfile(pool, c.get('userId'));
    if (!user) throw new HttpError(401, 'UNAUTHENTICATED', 'Sign in required');
    return c.json({ user });
  });

  // The user id comes from the session; the body cannot contain one (strict schema rejects unknown keys).
  app.put('/', originCheck(config), cookieAuth(pool, { csrf: true }), async (c) => {
    const patch = parse(profileUpdateSchema, await readJson(c));
    const user = await updateProfile(pool, c.get('userId'), patch);
    if (!user) throw new HttpError(401, 'UNAUTHENTICATED', 'Sign in required');
    return c.json({ user });
  });

  return app;
}
