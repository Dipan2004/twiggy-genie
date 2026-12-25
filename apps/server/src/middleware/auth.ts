/**
 * The two auth planes. They never overlap:
 *   cookieAuth  - browser session cookie ONLY. A request carrying an Authorization header is refused outright.
 *   bearerAuth  - `Authorization: Bearer tg_...` ONLY (used by /mcp in T07). Cookies are never read.
 * User identity is whatever the credential resolves to; nothing in a body, query or header can name a user.
 */
import { timingSafeEqual } from 'node:crypto';
import type { Pool } from '@twiggy/db';
import type { MiddlewareHandler } from 'hono';
import { getCookie } from 'hono/cookie';
import { sha256 } from '../auth/crypto.js';
import { restrictionsOf } from '../auth/restrictions.js';
import { findBearer, findSession, type BearerAuth } from '../auth/store.js';
import type { ServerConfig } from '../config.js';
import { HttpError } from '../http.js';

export const SESSION_COOKIE = 'tg_session';
export const CSRF_HEADER = 'x-csrf-token';

export interface AuthVars {
  userId: string;
  sessionHash: Buffer;
  bearer: BearerAuth;
}
export type Env = { Variables: AuthVars };

/** Browser Origin check for cookie routes: absent is fine (curl, same-origin GET); present must be allow-listed. */
export const originCheck =
  (config: ServerConfig): MiddlewareHandler =>
  async (c, next) => {
    const origin = c.req.header('origin');
    if (origin !== undefined && !config.allowedOrigins.includes(origin))
      throw new HttpError(403, 'FORBIDDEN_ORIGIN', 'Origin not allowed');
    await next();
  };

export const cookieAuth =
  (pool: Pool, opts: { csrf: boolean }): MiddlewareHandler<Env> =>
  async (c, next) => {
    if (c.req.header('authorization') !== undefined)
      throw new HttpError(401, 'UNAUTHENTICATED', 'This route accepts a browser session only');
    const sid = getCookie(c, SESSION_COOKIE);
    const session = sid ? await findSession(pool, sid) : null;
    if (!session) throw new HttpError(401, 'UNAUTHENTICATED', 'Sign in required');
    if (opts.csrf) {
      const sent = c.req.header(CSRF_HEADER);
      const a = sent ? sha256(sent) : Buffer.alloc(32);
      if (!sent || !timingSafeEqual(a, session.csrf_hash))
        throw new HttpError(403, 'CSRF', `Missing or invalid ${CSRF_HEADER} header`);
    }
    c.set('userId', session.user_id);
    c.set('sessionHash', session.id_hash);
    await next();
  };

export const bearerAuth =
  (pool: Pool, opts: { scope?: string } = {}): MiddlewareHandler<Env> =>
  async (c, next) => {
    const challenge = { 'www-authenticate': 'Bearer realm="twiggy", error="invalid_token"' };
    const m = /^Bearer ([A-Za-z0-9._~+/=-]{8,200})$/.exec(c.req.header('authorization') ?? '');
    const auth = m ? await findBearer(pool, m[1]!) : null;
    if (!auth)
      throw new HttpError(401, 'UNAUTHENTICATED', 'Valid bearer token required', {}, challenge);
    if (opts.scope && !auth.scopes.includes(opts.scope))
      throw new HttpError(403, 'FORBIDDEN', 'Token lacks the required scope');
    try {
      restrictionsOf(auth.scopes);
    } catch {
      // never served as if the restriction were not there, and never repeated: it can say something about a person's health
      throw new HttpError(403, 'FORBIDDEN', 'Token carries a restriction that cannot be read');
    }
    c.set('bearer', auth);
    c.set('userId', auth.user_id);
    await next();
  };
