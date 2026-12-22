/** POST /api/auth/signup | login | logout, GET /api/auth/csrf. Humans only; cookie plane. */
import type { Pool } from '@twiggy/db';
import { Hono } from 'hono';
import { deleteCookie, setCookie } from 'hono/cookie';
import { dummyHash, hashPassword, verifyPassword } from '../auth/crypto.js';
import {
  allow,
  audit,
  createHuman,
  createSession,
  EmailTaken,
  findCredentials,
  getProfile,
  revokeSession,
  rotateCsrf,
} from '../auth/store.js';
import type { ServerConfig } from '../config.js';
import { clientIp, HttpError, parse, readJson } from '../http.js';
import { cookieAuth, originCheck, SESSION_COOKIE, type Env } from '../middleware/auth.js';
import { loginSchema, signupSchema } from '../schemas/profile.js';

const WINDOW = 15 * 60;
const tooMany = () =>
  new HttpError(
    429,
    'RATE_LIMITED',
    'Too many attempts; try again later',
    {},
    { 'retry-after': String(WINDOW) },
  );

export function authRoutes(pool: Pool, config: ServerConfig): Hono<Env> {
  const app = new Hono<Env>();
  const cookie = (c: Parameters<typeof setCookie>[0], sid: string) =>
    setCookie(c, SESSION_COOKIE, sid, {
      httpOnly: true,
      sameSite: 'Lax',
      secure: config.secureCookies,
      path: '/',
      maxAge: config.sessionTtlHours * 3600,
    });

  app.post('/signup', originCheck(config), async (c) => {
    if (!(await allow(pool, `signup:ip:${clientIp(c)}`, config.signupIpLimit, 3600)))
      throw tooMany();
    const input = parse(signupSchema, await readJson(c));
    let user;
    try {
      user = await createHuman(pool, input, await hashPassword(input.password));
    } catch (e) {
      if (e instanceof EmailTaken)
        throw new HttpError(409, 'EMAIL_TAKEN', 'That email is already registered');
      throw e;
    }
    const s = await createSession(pool, user.id, config.sessionTtlHours);
    cookie(c, s.sid);
    return c.json({ user, csrf_token: s.csrf }, 201);
  });

  app.post('/login', originCheck(config), async (c) => {
    const input = parse(loginSchema, await readJson(c));
    // Per-account limit is the real brake; the per-IP limit is spoofable and only catches the careless.
    if (
      !(await allow(pool, `login:email:${input.email}`, 10, WINDOW)) ||
      !(await allow(pool, `login:ip:${clientIp(c)}`, 100, WINDOW))
    )
      throw tooMany();
    const cred = await findCredentials(pool, input.email);
    // Always spend one scrypt, so response time does not reveal whether the account exists.
    const ok = await verifyPassword(input.password, cred?.password_hash ?? (await dummyHash()));
    if (!cred || !ok) {
      await audit(pool, 'login_failed', cred?.id ?? null, {
        reason: cred ? 'bad_password' : 'unknown_email',
      });
      throw new HttpError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect');
    }
    const s = await createSession(pool, cred.id, config.sessionTtlHours);
    cookie(c, s.sid);
    return c.json({ user: await getProfile(pool, cred.id), csrf_token: s.csrf });
  });

  app.post('/logout', originCheck(config), cookieAuth(pool, { csrf: true }), async (c) => {
    await revokeSession(pool, c.get('sessionHash'));
    deleteCookie(c, SESSION_COOKIE, { path: '/' });
    return c.json({ ok: true });
  });

  // A reload loses the CSRF token (only its hash is stored); an authenticated session can mint a new one.
  app.get('/csrf', cookieAuth(pool, { csrf: false }), async (c) =>
    c.json({ csrf_token: await rotateCsrf(pool, c.get('sessionHash')) }),
  );

  return app;
}
