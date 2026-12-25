/** POST /api/auth/signup | login | logout | csrf, and /api/auth/tokens (tokens.ts). Humans only; cookie plane. */
import type { Pool } from '@twiggy/db';
import { Hono, type Context } from 'hono';
import { deleteCookie, setCookie } from 'hono/cookie';
import { HashBusy, type Hasher } from '../auth/hasher.js';
import {
  allow,
  audit,
  createHuman,
  createSession,
  EmailTaken,
  emailExists,
  findCredentials,
  getProfile,
  hit,
  refund,
  revokeSession,
  rotateCsrf,
  supportedCity,
  upgradePasswordHash,
  type Hit,
} from '../auth/store.js';
import type { ServerConfig } from '../config.js';
import { clientIp, HttpError, ipKey, parse, readJson } from '../http.js';
import { cookieAuth, originCheck, SESSION_COOKIE, type Env } from '../middleware/auth.js';
import { loginSchema, signupSchema } from '../schemas/profile.js';
import { tokenRoutes } from './tokens.js';

const WINDOW = 15 * 60;
/** A35: failed logins per 15 min. Pair = this email from this IP; IP = any email from this IP; email = any IP. */
export const LOGIN_FAIL_LIMITS = { pair: 5, ip: 30, email: 100 } as const;
/** A35: at most this many login_failed audit rows per minute across the whole service. */
const LOGIN_AUDIT_PER_MINUTE = 6;
/** A30: with no trustworthy client IP, signups share ONE bucket, this many times the per-IP limit. */
const UNKNOWN_IP_SIGNUP_FACTOR = 10;

const tooMany = (message = 'Too many attempts; try again later', retryAfter = WINDOW) =>
  new HttpError(429, 'RATE_LIMITED', message, {}, { 'retry-after': String(retryAfter) });
const busy = () =>
  new HttpError(
    429,
    'BUSY',
    'The server is busy hashing passwords; retry shortly',
    {},
    { 'retry-after': '5' },
  );

export function authRoutes(pool: Pool, config: ServerConfig, hasher: Hasher): Hono<Env> {
  const app = new Hono<Env>();
  const cookie = (c: Context, sid: string) =>
    setCookie(c, SESSION_COOKIE, sid, {
      httpOnly: true,
      sameSite: 'Lax',
      secure: config.secureCookies,
      path: '/',
      maxAge: config.sessionTtlHours * 3600,
    });
  const ipOf = (c: Context): string | null => {
    const ip = clientIp(c, config.trustProxy);
    return ip ? ipKey(ip) : null;
  };

  app.post('/signup', originCheck(config), async (c) => {
    const ip = ipOf(c);
    const key = ip ? `signup:ip:${ip}` : 'signup:unknown-ip';
    const counted = await hit(pool, key, 3600);
    if (counted.hits > config.signupIpLimit * (ip ? 1 : UNKNOWN_IP_SIGNUP_FACTOR))
      throw tooMany(undefined, 3600);
    const input = parse(signupSchema, await readJson(c));
    input.city = await supportedCity(pool, input.city);
    // Cheap duplicate check first so duplicate-email spam never pays for a hash (the unique index still decides races).
    if (await emailExists(pool, input.email))
      throw new HttpError(409, 'EMAIL_TAKEN', 'That email is already registered');
    let user;
    try {
      user = await createHuman(pool, input, await hasher.hash(input.password));
    } catch (e) {
      if (e instanceof HashBusy) {
        await refund(pool, key, counted); // saturation is not the user's failure; every other failed signup stays counted
        throw busy();
      }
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
    const ip = ipOf(c);
    // Reserve a slot in every counter BEFORE verifying (parallel guesses cannot slip through a check-then-act gap),
    // and give it back on success, so what remains counted is failures only (L1).
    const keys = [
      ...(ip ? [{ key: `login:f:pair:${input.email}:${ip}`, limit: LOGIN_FAIL_LIMITS.pair }] : []),
      ...(ip ? [{ key: `login:f:ip:${ip}`, limit: LOGIN_FAIL_LIMITS.ip }] : []),
      { key: `login:f:email:${input.email}`, limit: LOGIN_FAIL_LIMITS.email },
    ];
    const hits: Hit[] = [];
    for (const k of keys) hits.push(await hit(pool, k.key, WINDOW));
    const giveBack = async () => {
      for (let i = 0; i < keys.length; i++) await refund(pool, keys[i]!.key, hits[i]!);
    };
    if (hits.some((h, i) => h.hits > keys[i]!.limit)) throw tooMany(); // blocked attempts stay counted

    const cred = await findCredentials(pool, input.email);
    let ok: boolean;
    try {
      // Always spend one hash (against a constant dummy when the account is unknown): no account enumeration.
      ok = await hasher.verify(input.password, cred?.password_hash ?? null);
    } catch (e) {
      if (e instanceof HashBusy) {
        await giveBack(); // saturation is not the user's failure
        throw busy();
      }
      throw e;
    }
    if (!cred || !ok) {
      if (await allow(pool, 'audit:login_failed', LOGIN_AUDIT_PER_MINUTE, 60))
        await audit(pool, 'login_failed', cred?.id ?? null, {
          reason: cred ? 'bad_password' : 'unknown_email',
        });
      throw new HttpError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect');
    }
    await giveBack();
    if (hasher.needsRehash(cred.password_hash)) {
      try {
        // Upgrade-on-login (A29). Best effort: a busy gate or a lost CAS just means "next time".
        await upgradePasswordHash(
          pool,
          cred.id,
          cred.password_hash,
          await hasher.hash(input.password),
        );
      } catch (e) {
        if (!(e instanceof HashBusy)) throw e;
      }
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

  // A page reload loses the CSRF token (only its hash is stored); a live session can mint a replacement.
  // POST (not GET): it changes state, and SameSite=Lax cookies are not sent on cross-site POSTs.
  app.post('/csrf', originCheck(config), cookieAuth(pool, { csrf: false }), async (c) =>
    c.json({ csrf_token: await rotateCsrf(pool, c.get('sessionHash')) }),
  );

  app.route('/tokens', tokenRoutes(pool, config));

  return app;
}
