/**
 * SQL for the identity tables (users, web_sessions, api_tokens, rate_limits, audit_log).
 * Plain parameterised SQL; time comparisons use the database clock so there is one source of truth.
 * Nothing here logs. Secrets (passwords, raw tokens, session ids) never leave the functions that handle them.
 */
import { normalizeAllergens, normalizeDiet } from '@twiggy/core';
import { withTx, type Pool, type Tx } from '@twiggy/db';
import { HttpError } from '../http.js';
import type { ProfileUpdate, SignupInput } from '../schemas/profile.js';
import { restrictionScopes, tighten, type Restrictions } from './restrictions.js';
import { newSecret, newToken, sha256, TOKEN_RE, type TokenKind } from './crypto.js';

type Db = Pool | Tx;

export interface Profile {
  id: string;
  email: string | null;
  display_name: string | null;
  is_eval: boolean;
  diet: 'any' | 'veg' | 'eggetarian' | 'nonveg' | 'jain';
  allergens: string[];
  city: string | null;
  delivery_address: string | null;
  budget_inr: number | null;
  home_lat: number | null;
  home_lng: number | null;
  created_at: string;
}

const COLS = `id, email, display_name, is_eval, diet, allergens, city, delivery_address, budget_inr,
  home_lat::float8 AS home_lat, home_lng::float8 AS home_lng, created_at`;

export class EmailTaken extends Error {
  override name = 'EmailTaken';
}
export class EvalCapReached extends Error {
  override name = 'EvalCapReached';
}

/** Case-insensitive match to a dataset city ("bengaluru" -> "Bengaluru"); unknown cities are kept as given. */
export async function canonicalCity(db: Db, city: string): Promise<string> {
  const { rows } = await db.query<{ city: string }>(
    'SELECT city FROM restaurants WHERE lower(city) = lower($1) LIMIT 1',
    [city],
  );
  return rows[0]?.city ?? city;
}

/** The catalogue's spelling of a city humans may choose, or a 400 on the `city` field listing the supported ones. */
export async function supportedCity(db: Db, city: string): Promise<string> {
  const { rows } = await db.query<{ city: string }>(
    'SELECT DISTINCT city FROM restaurants ORDER BY city',
  );
  const found = rows.find((r) => r.city.toLowerCase() === city.toLowerCase());
  if (found) return found.city;
  const message = `city must be one of ${rows.map((r) => r.city).join(', ')}`;
  throw new HttpError(400, 'VALIDATION', 'Invalid request', {
    issues: [{ path: 'city', message }],
  });
}

export async function audit(
  db: Db,
  kind: string,
  userId: string | null,
  detail: Record<string, unknown> = {},
): Promise<void> {
  await db.query('INSERT INTO audit_log (user_id, kind, detail) VALUES ($1, $2, $3)', [
    userId,
    kind,
    JSON.stringify(detail),
  ]);
}

// ───────────── humans ─────────────
/** `input.city` must already have passed `supportedCity` (the route checks it before paying for the password hash). */
export async function createHuman(
  pool: Pool,
  input: SignupInput,
  passwordHash: string,
): Promise<Profile> {
  try {
    const { rows } = await pool.query<Profile>(
      `INSERT INTO users (email, display_name, password_hash, is_eval, diet, allergens, city, delivery_address, budget_inr, home_lat, home_lng)
       VALUES ($1, $2, $3, false, $4, $5, $6, $7, $8, $9, $10) RETURNING ${COLS}`,
      [
        input.email,
        input.display_name ?? null,
        passwordHash,
        input.diet ?? 'any',
        input.allergens ?? [],
        input.city,
        input.delivery_address,
        input.budget_inr ?? null,
        input.home_lat ?? null,
        input.home_lng ?? null,
      ],
    );
    await audit(pool, 'signup', rows[0]!.id);
    return rows[0]!;
  } catch (e) {
    if ((e as { code?: string }).code === '23505') throw new EmailTaken('email already registered');
    throw e;
  }
}

export async function findCredentials(
  pool: Pool,
  email: string,
): Promise<{ id: string; password_hash: string } | null> {
  const { rows } = await pool.query<{ id: string; password_hash: string }>(
    'SELECT id, password_hash FROM users WHERE lower(email) = lower($1) AND password_hash IS NOT NULL AND NOT is_eval',
    [email],
  );
  return rows[0] ?? null;
}

export async function getProfile(db: Db, id: string): Promise<Profile | null> {
  const { rows } = await db.query<Profile>(`SELECT ${COLS} FROM users WHERE id = $1`, [id]);
  return rows[0] ?? null;
}

const UPDATABLE = [
  'display_name',
  'delivery_address',
  'city',
  'diet',
  'allergens',
  'budget_inr',
  'home_lat',
  'home_lng',
] as const;

export async function updateProfile(
  pool: Pool,
  id: string,
  patch: ProfileUpdate,
): Promise<Profile | null> {
  const sets: string[] = [];
  const params: unknown[] = [id];
  const next = { ...patch };
  if (typeof next.city === 'string') next.city = await supportedCity(pool, next.city);
  for (const col of UPDATABLE) {
    if (next[col] === undefined) continue; // column names come from the fixed whitelist above, never from input
    params.push(next[col]);
    sets.push(`${col} = $${params.length}`);
  }
  const { rows } = await pool.query<Profile>(
    `UPDATE users SET ${sets.join(', ')} WHERE id = $1 AND NOT is_eval RETURNING ${COLS}`,
    params,
  );
  return rows[0] ?? null;
}

/** Adds what the person stated in a chat, and agreed to save, to their profile. Read and written under one row lock; it only tightens. */
export async function tightenProfile(tx: Tx, id: string, r: Restrictions): Promise<void> {
  const { rows } = await tx.query<{ diet: string; allergens: string[] }>(
    'SELECT diet, allergens FROM users WHERE id = $1 FOR UPDATE',
    [id],
  );
  const now = rows[0]!;
  const next = tighten(
    { diet: normalizeDiet(now.diet) ?? 'any', allergens: normalizeAllergens(now.allergens) },
    r,
  );
  await tx.query('UPDATE users SET diet = $2, allergens = $3 WHERE id = $1', [
    id,
    next.diet,
    next.allergens,
  ]);
}

// ───────────── cookie sessions ─────────────
export async function createSession(
  pool: Pool,
  userId: string,
  ttlHours: number,
): Promise<{ sid: string; csrf: string }> {
  const sid = newSecret();
  const csrf = newSecret();
  await pool.query(
    `INSERT INTO web_sessions (id_hash, user_id, csrf_hash, expires_at) VALUES ($1, $2, $3, now() + make_interval(hours => $4))`,
    [sid.hash, userId, csrf.hash, ttlHours],
  );
  return { sid: sid.value, csrf: csrf.value };
}

export interface Session {
  user_id: string;
  id_hash: Buffer;
  csrf_hash: Buffer;
}

export async function findSession(pool: Pool, rawSid: string): Promise<Session | null> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(rawSid)) return null;
  const { rows } = await pool.query<Session>(
    'SELECT user_id, id_hash, csrf_hash FROM web_sessions WHERE id_hash = $1 AND revoked_at IS NULL AND expires_at > now()',
    [sha256(rawSid)],
  );
  return rows[0] ?? null;
}

export async function revokeSession(pool: Pool, idHash: Buffer): Promise<void> {
  await pool.query(
    'UPDATE web_sessions SET revoked_at = now() WHERE id_hash = $1 AND revoked_at IS NULL',
    [idHash],
  );
}

/** Replace the CSRF token of a live session (a page reload cannot recover the old one: only its hash is stored). */
export async function rotateCsrf(pool: Pool, idHash: Buffer): Promise<string> {
  const csrf = newSecret();
  await pool.query('UPDATE web_sessions SET csrf_hash = $2 WHERE id_hash = $1', [
    idHash,
    csrf.hash,
  ]);
  return csrf.value;
}

// ───────────── bearer tokens ─────────────
export interface BearerAuth {
  token_id: string;
  user_id: string;
  kind: TokenKind;
  scopes: string[];
}

interface TokenRow {
  id: string;
  user_id: string;
  kind: TokenKind;
  scopes: string[];
}
const toAuth = (t: TokenRow): BearerAuth => ({
  token_id: t.id,
  user_id: t.user_id,
  kind: t.kind,
  scopes: t.scopes,
});

/**
 * Valid = well-formed, known hash, not revoked, not expired. Anything else is null (the caller answers 401).
 *
 * The FIRST use of a token is one atomic UPDATE ... WHERE last_used_at IS NULL: it takes the row lock that the
 * eval-capacity evictor also needs, so a token is either evicted before it authenticates (=> null here) or marked
 * used before it can be evicted. A used token is never evicted. Later uses touch last_used_at at most once a minute.
 */
export async function findBearer(pool: Pool, raw: string): Promise<BearerAuth | null> {
  if (!TOKEN_RE.test(raw)) return null;
  const hash = sha256(raw);
  const first = await pool.query<TokenRow>(
    `UPDATE api_tokens SET last_used_at = now()
     WHERE token_hash = $1 AND last_used_at IS NULL AND revoked_at IS NULL AND expires_at > now()
     RETURNING id, user_id, kind, scopes`,
    [hash],
  );
  if (first.rows[0]) return toAuth(first.rows[0]);
  const { rows } = await pool.query<TokenRow>(
    'SELECT id, user_id, kind, scopes FROM api_tokens WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now()',
    [hash],
  );
  const t = rows[0];
  if (!t) return null;
  await pool.query(
    `UPDATE api_tokens SET last_used_at = now() WHERE id = $1 AND last_used_at < now() - interval '1 minute'`,
    [t.id],
  );
  return toAuth(t);
}

/**
 * A short-lived `agent` token for ONE Genie turn: the agent calls /mcp as the user, nothing more. Revoke it when the turn ends.
 * `restrictions` are what the person stated in the chat: they travel in the scopes, and every tool obeys them.
 */
export async function mintAgentToken(
  db: Db,
  userId: string,
  ttlSeconds: number,
  restrictions?: Restrictions,
): Promise<{ token: string; id: string }> {
  const scopes = ['mcp:tools', ...(restrictions ? restrictionScopes(restrictions) : [])];
  const { token, hash } = newToken('agent');
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO api_tokens (user_id, kind, token_hash, label, scopes, expires_at)
     VALUES ($1, 'agent', $2, 'genie-turn', $4, now() + make_interval(secs => $3)) RETURNING id`,
    [userId, hash, ttlSeconds, scopes],
  );
  return { token, id: rows[0]!.id };
}
export async function revokeToken(db: Db, id: string): Promise<void> {
  await db.query('UPDATE api_tokens SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL', [
    id,
  ]);
}

// ───────────── a person's own MCP tokens (T11) ─────────────
export interface McpToken {
  id: string;
  label: string | null;
  created_at: Date;
  expires_at: Date;
}
const ACTIVE_MCP = `user_id = $1 AND kind = 'mcp' AND revoked_at IS NULL AND expires_at > now()`;

/** The only time the raw token leaves the server. Null when the user already has `max` active ones. */
export async function createMcpToken(
  pool: Pool,
  userId: string,
  label: string | null,
  ttlDays: number,
  max: number,
): Promise<(McpToken & { token: string }) | null> {
  const { token, hash } = newToken('mcp');
  return withTx(
    async (tx) => {
      // one creation at a time per user, so parallel requests cannot pass the cap; other writes of this user do not wait
      await tx.query('SELECT 1 FROM users WHERE id = $1 FOR NO KEY UPDATE', [userId]);
      const { rows: n } = await tx.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM api_tokens WHERE ${ACTIVE_MCP}`,
        [userId],
      );
      if (n[0]!.n >= max) return null;
      const { rows } = await tx.query<McpToken>(
        `INSERT INTO api_tokens (user_id, kind, token_hash, label, expires_at)
         VALUES ($1, 'mcp', $2, $3, now() + make_interval(days => $4))
         RETURNING id, label, created_at, expires_at`,
        [userId, hash, label, ttlDays],
      );
      await audit(tx, 'token_minted', userId, { token_id: rows[0]!.id });
      return { ...rows[0]!, token };
    },
    { pool },
  );
}

/** Active ones only, newest first. */
export async function listMcpTokens(
  db: Db,
  userId: string,
): Promise<(McpToken & { last_used_at: Date | null })[]> {
  const { rows } = await db.query<McpToken & { last_used_at: Date | null }>(
    `SELECT id, label, created_at, last_used_at, expires_at FROM api_tokens
     WHERE ${ACTIVE_MCP} ORDER BY created_at DESC, id`,
    [userId],
  );
  return rows;
}

/** False when this user has no such active token. The next /mcp call already sees it: `findBearer` reads the row each time. */
export async function revokeMcpToken(db: Db, userId: string, id: string): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE api_tokens SET revoked_at = now() WHERE id = $2 AND ${ACTIVE_MCP}`,
    [userId, id],
  );
  return rowCount === 1;
}

// ───────────── eval users ─────────────
const EVAL_LOCK = 7_000_001; // pg_advisory_xact_lock key: serialises cap check + eviction + insert for eval mints only

export interface EvalProfile {
  diet: Profile['diet'];
  allergens: string[];
  city: string | undefined;
  budget: number | undefined;
  address: string | undefined;
}

/**
 * Fresh user + token in one transaction, serialised by an advisory lock so concurrent mints cannot exceed the cap.
 *  1. expired eval users without orders are deleted (1,000 per call);
 *  2. LIVE = has an unexpired token. At the cap, the oldest never-used eval tokens older than `evictMinAgeMin`
 *     (and whose user has no cart/order) are evicted, only as many as needed;
 *  3. still at the cap => EvalCapReached.
 * Eviction trade-off (A33): a token minted but not used for `evictMinAgeMin` minutes MAY be evicted, and only when
 * the system is full. Used tokens, young tokens and users with carts or orders are never evicted.
 * Mints are NOT audited one by one (unauthenticated, unbounded); evictions and refusals write a sampled audit row.
 * delivery_address is NULL unless supplied: the eval contract does not provide one.
 */
export async function mintEvalUser(
  pool: Pool,
  p: EvalProfile,
  ttlHours: number,
  cap: number,
  evictMinAgeMin: number,
): Promise<string> {
  const city = p.city ? await canonicalCity(pool, p.city) : null;
  const { token, hash } = newToken('eval');
  const live = (tx: Tx) =>
    tx.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM users u
       WHERE u.is_eval AND EXISTS (SELECT 1 FROM api_tokens t WHERE t.user_id = u.id AND t.expires_at > now())`,
    );
  try {
    await withTx(
      async (tx) => {
        await tx.query('SELECT pg_advisory_xact_lock($1)', [EVAL_LOCK]);
        await tx.query(
          `DELETE FROM users WHERE id IN (
             SELECT u.id FROM users u
             WHERE u.is_eval
               AND NOT EXISTS (SELECT 1 FROM api_tokens t WHERE t.user_id = u.id AND t.expires_at > now())
               AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.user_id = u.id)
             LIMIT 1000)`,
        );
        let n = (await live(tx)).rows[0]!.n;
        if (n >= cap) {
          const evicted = await tx.query(
            `DELETE FROM users WHERE id IN (
               SELECT t.user_id FROM api_tokens t
               WHERE t.kind = 'eval' AND t.last_used_at IS NULL AND t.revoked_at IS NULL AND t.expires_at > now()
                 AND t.created_at < now() - make_interval(mins => $2)
                 AND EXISTS (SELECT 1 FROM users u WHERE u.id = t.user_id AND u.is_eval)
                 AND NOT EXISTS (SELECT 1 FROM api_tokens t2 WHERE t2.user_id = t.user_id AND t2.last_used_at IS NOT NULL)
                 AND NOT EXISTS (SELECT 1 FROM carts c WHERE c.user_id = t.user_id)
                 AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.user_id = t.user_id)
               ORDER BY t.created_at
               LIMIT $1
               FOR UPDATE OF t SKIP LOCKED)`,
            [n - cap + 1, evictMinAgeMin],
          );
          if (evicted.rowCount) {
            if (await allow(tx, 'audit:eval_capacity', 1, 60))
              await audit(tx, 'eval_capacity', null, { evicted: evicted.rowCount, refused: false });
            n = (await live(tx)).rows[0]!.n;
          }
        }
        if (n >= cap) throw new EvalCapReached('too many live evaluation users');
        const u = await tx.query<{ id: string }>(
          `INSERT INTO users (is_eval, diet, allergens, city, budget_inr, delivery_address)
           VALUES (true, $1, $2, $3, $4, $5) RETURNING id`,
          [p.diet, p.allergens, city, p.budget ?? null, p.address ?? null],
        );
        await tx.query(
          `INSERT INTO api_tokens (user_id, kind, token_hash, label, expires_at)
           VALUES ($1, 'eval', $2, 'eval-token', now() + make_interval(hours => $3))`,
          [u.rows[0]!.id, hash, ttlHours],
        );
      },
      { pool },
    );
  } catch (e) {
    if (e instanceof EvalCapReached && (await allow(pool, 'audit:eval_capacity', 1, 60)))
      await audit(pool, 'eval_capacity', null, { evicted: 0, refused: true }); // sampled: at most one row a minute
    throw e;
  }
  return token;
}

// ───────────── rate limiting (DB-backed fixed window; keys are hashed: no emails/IPs at rest) ─────────────
export interface Hit {
  hits: number;
  windowStart: Date;
}

/** Atomically count one event for `key` in the current window. */
export async function hit(db: Db, key: string, windowSec: number): Promise<Hit> {
  const { rows } = await db.query<{ hits: number; window_start: Date }>(
    `INSERT INTO rate_limits (key, window_start, hits)
     VALUES ($1, to_timestamp(floor(extract(epoch FROM now()) / $2) * $2), 1)
     ON CONFLICT (key, window_start) DO UPDATE SET hits = rate_limits.hits + 1
     RETURNING hits, window_start`,
    [sha256(key).toString('hex'), windowSec],
  );
  return { hits: rows[0]!.hits, windowStart: rows[0]!.window_start };
}

/** Undo one `hit` in the SAME window (never below zero). */
export async function refund(db: Db, key: string, h: Hit): Promise<void> {
  await db.query(
    'UPDATE rate_limits SET hits = GREATEST(hits - 1, 0) WHERE key = $1 AND window_start = $2',
    [sha256(key).toString('hex'), h.windowStart],
  );
}

/** True when this call is within `limit` for the key and window. */
export async function allow(
  db: Db,
  key: string,
  limit: number,
  windowSec: number,
): Promise<boolean> {
  return (await hit(db, key, windowSec)).hits <= limit;
}

// ───────────── humans: extra queries ─────────────
export async function emailExists(pool: Pool, email: string): Promise<boolean> {
  const { rows } = await pool.query('SELECT 1 FROM users WHERE lower(email) = lower($1)', [email]);
  return rows.length > 0;
}

/** Compare-and-set: only replaces the hash that was just verified, so a concurrent password change is never undone. */
export async function upgradePasswordHash(
  pool: Pool,
  userId: string,
  oldHash: string,
  newHash: string,
): Promise<void> {
  await pool.query('UPDATE users SET password_hash = $3 WHERE id = $1 AND password_hash = $2', [
    userId,
    oldHash,
    newHash,
  ]);
}

// ───────────── bounded, opportunistic cleanup (W1) ─────────────
export interface CleanupResult {
  rate_limits: number;
  web_sessions: number;
  audit_log: number;
}

/** Audit kinds that are high-volume noise and safe to expire. EVERY other kind is retained indefinitely. */
export const EXPIRABLE_AUDIT_KINDS = ['login_failed', 'eval_capacity'] as const;
export const AUDIT_NOISE_RETENTION_DAYS = 14;

/**
 * Deletes at most `batch` rows per table:
 *  - rate_limits whose window started more than a day ago (the longest window is one hour);
 *  - sessions that expired, or were revoked, more than a day ago (a live session never matches);
 *  - audit rows of the expirable noise kinds older than 14 days. Policy/security evidence is never touched.
 */
export async function cleanup(pool: Pool, batch = 2000): Promise<CleanupResult> {
  const del = async (table: string, where: string) =>
    (
      await pool.query(
        `DELETE FROM ${table} WHERE ctid = ANY(ARRAY(SELECT ctid FROM ${table} WHERE ${where} LIMIT $1))`,
        [batch],
      )
    ).rowCount ?? 0;
  return {
    rate_limits: await del('rate_limits', "window_start < now() - interval '1 day'"),
    web_sessions: await del(
      'web_sessions',
      "expires_at < now() - interval '1 day' OR (revoked_at IS NOT NULL AND revoked_at < now() - interval '1 day')",
    ),
    audit_log: await del(
      'audit_log',
      `kind IN (${EXPIRABLE_AUDIT_KINDS.map((k) => `'${k}'`).join(', ')}) AND at < now() - interval '${AUDIT_NOISE_RETENTION_DAYS} days'`,
    ),
  };
}
