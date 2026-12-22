/**
 * SQL for the identity tables (users, web_sessions, api_tokens, rate_limits, audit_log).
 * Plain parameterised SQL; time comparisons use the database clock so there is one source of truth.
 * Nothing here logs. Secrets (passwords, raw tokens, session ids) never leave the functions that handle them.
 */
import { withTx, type Pool, type Tx } from '@twiggy/db';
import type { ProfileUpdate, SignupInput } from '../schemas/profile.js';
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
export async function createHuman(
  pool: Pool,
  input: SignupInput,
  passwordHash: string,
): Promise<Profile> {
  const city = input.city ? await canonicalCity(pool, input.city) : null;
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
        city,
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
  if (typeof next.city === 'string') next.city = await canonicalCity(pool, next.city);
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

/** Valid = well-formed, known hash, not revoked, not expired. Anything else is null (the caller answers 401). */
export async function findBearer(pool: Pool, raw: string): Promise<BearerAuth | null> {
  if (!TOKEN_RE.test(raw)) return null;
  const { rows } = await pool.query<{
    id: string;
    user_id: string;
    kind: TokenKind;
    scopes: string[];
  }>(
    'SELECT id, user_id, kind, scopes FROM api_tokens WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now()',
    [sha256(raw)],
  );
  const t = rows[0];
  if (!t) return null;
  // At most one write a minute per token.
  await pool.query(
    `UPDATE api_tokens SET last_used_at = now() WHERE id = $1 AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')`,
    [t.id],
  );
  return { token_id: t.id, user_id: t.user_id, kind: t.kind, scopes: t.scopes };
}

// ───────────── eval users ─────────────
const EVAL_LOCK = 7_000_001; // pg_advisory_xact_lock key: serialises cap check + insert for eval mints only

export interface EvalProfile {
  diet: Profile['diet'];
  allergens: string[];
  city: string | undefined;
  budget: number | undefined;
  address: string | undefined;
}

/**
 * Fresh user + token in one transaction. Expired eval users without orders are garbage-collected first;
 * if the number of LIVE eval users (one with an unexpired token) is still at the cap, EvalCapReached.
 * delivery_address is NULL unless supplied: the eval contract does not provide one.
 */
export async function mintEvalUser(
  pool: Pool,
  p: EvalProfile,
  ttlHours: number,
  cap: number,
): Promise<string> {
  const city = p.city ? await canonicalCity(pool, p.city) : null;
  const { token, hash } = newToken('eval');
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
      const { rows } = await tx.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM users u
         WHERE u.is_eval AND EXISTS (SELECT 1 FROM api_tokens t WHERE t.user_id = u.id AND t.expires_at > now())`,
      );
      if (rows[0]!.n >= cap) throw new EvalCapReached('too many live evaluation users');
      const u = await tx.query<{ id: string }>(
        `INSERT INTO users (is_eval, diet, allergens, city, budget_inr, delivery_address)
         VALUES (true, $1, $2, $3, $4, $5) RETURNING id`,
        [p.diet, p.allergens, city, p.budget ?? null, p.address ?? null],
      );
      const userId = u.rows[0]!.id;
      await tx.query(
        `INSERT INTO api_tokens (user_id, kind, token_hash, label, expires_at)
         VALUES ($1, 'eval', $2, 'eval-token', now() + make_interval(hours => $3))`,
        [userId, hash, ttlHours],
      );
      await audit(tx, 'token_minted', userId, { kind: 'eval' });
    },
    { pool },
  );
  return token;
}

// ───────────── rate limiting (DB-backed fixed window) ─────────────
/** Returns true when the call is within `limit` for this key and window. The key is hashed: no emails/IPs at rest. */
export async function allow(
  pool: Pool,
  key: string,
  limit: number,
  windowSec: number,
): Promise<boolean> {
  const { rows } = await pool.query<{ hits: number }>(
    `INSERT INTO rate_limits (key, window_start, hits)
     VALUES ($1, to_timestamp(floor(extract(epoch FROM now()) / $2) * $2), 1)
     ON CONFLICT (key, window_start) DO UPDATE SET hits = rate_limits.hits + 1
     RETURNING hits`,
    [sha256(key).toString('hex'), windowSec],
  );
  return rows[0]!.hits <= limit;
}
