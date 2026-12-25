/**
 * Password hashing, opaque token generation and hashing. node:crypto only (HANDOFF: no auth library).
 *
 * Passwords: Argon2id via node:crypto `argon2` (Node >= 24.7), at OWASP's minimum m=19456 KiB, t=2, p=1 (A29).
 * Hashes are PHC strings carrying their own parameters, so the cost can be raised later and old hashes upgraded
 * on login (`needsRehash`). Legacy `scrypt$...` hashes still verify (and are upgraded on the next successful login).
 */
import { argon2, createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

// ───────────── current parameters ─────────────
export const ARGON2 = Object.freeze({
  memoryKiB: 19_456,
  passes: 2,
  parallelism: 1,
  tagLength: 32,
  saltLength: 16,
});

// Bounds applied to STORED parameters before verifying: a tampered row must not become a memory/CPU bomb.
const MAX_STORED = {
  memoryKiB: 262_144,
  passes: 10,
  parallelism: 4,
  minTag: 16,
  maxTag: 64,
} as const;

const b64 = (buf: Buffer) => buf.toString('base64').replace(/=+$/, '');
const fromB64 = (s: string) => Buffer.from(s, 'base64');

const nfkc = (password: string) => password.normalize('NFKC');

const argon2Async = (
  password: string,
  salt: Buffer,
  p: { memoryKiB: number; passes: number; parallelism: number; tagLength: number },
): Promise<Buffer> =>
  new Promise((resolve, reject) =>
    argon2(
      'argon2id',
      {
        message: nfkc(password),
        nonce: salt,
        parallelism: p.parallelism,
        tagLength: p.tagLength,
        memory: p.memoryKiB,
        passes: p.passes,
      },
      (e, key) => (e ? reject(e) : resolve(key)),
    ),
  );

/**
 * Fails closed at startup if this runtime cannot really do Argon2id (Node < 24.7, or OpenSSL built without it).
 * Not just a typeof check: it hashes, verifies the right password, and checks a wrong one fails. `crypto.argon2` is a
 * Node release-candidate API, so the error names the Node/OpenSSL versions. There is deliberately NO weaker fallback.
 */
export async function assertArgon2Available(
  derive: typeof argon2Async = argon2Async,
): Promise<void> {
  const where = `node ${process.versions.node}, openssl ${process.versions.openssl}`;
  try {
    if (typeof argon2 !== 'function') throw new Error('crypto.argon2 missing');
    const salt = randomBytes(16);
    const p = { memoryKiB: 64, passes: 1, parallelism: 1, tagLength: 16 };
    const a1 = await derive('self-test', salt, p);
    const a2 = await derive('self-test', salt, p);
    const bad = await derive('self-tesT', salt, p);
    if (a1.length !== 16 || !a1.equals(a2) || a1.equals(bad)) throw new Error('round trip failed');
  } catch (e) {
    throw new Error(
      `Argon2id is unavailable (${where}): ${(e as Error).message}. Node >= 24.7 with OpenSSL Argon2 support is required; refusing to start without it.`,
      { cause: e },
    );
  }
}

/** `$argon2id$v=19$m=19456,t=2,p=1$<salt b64>$<hash b64>` (PHC string format) */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(ARGON2.saltLength);
  const key = await argon2Async(password, salt, ARGON2);
  return `$argon2id$v=19$m=${ARGON2.memoryKiB},t=${ARGON2.passes},p=${ARGON2.parallelism}$${b64(salt)}$${b64(key)}`;
}

interface ParsedArgon2 {
  memoryKiB: number;
  passes: number;
  parallelism: number;
  salt: Buffer;
  hash: Buffer;
}

function parseArgon2(stored: string): ParsedArgon2 | null {
  const m = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/.exec(
    stored,
  );
  if (!m) return null;
  const memoryKiB = Number(m[1]);
  const passes = Number(m[2]);
  const parallelism = Number(m[3]);
  const salt = fromB64(m[4]!);
  const hash = fromB64(m[5]!);
  if (
    memoryKiB < 8 * parallelism ||
    memoryKiB > MAX_STORED.memoryKiB ||
    passes < 1 ||
    passes > MAX_STORED.passes ||
    parallelism < 1 ||
    parallelism > MAX_STORED.parallelism ||
    salt.length < 8 ||
    hash.length < MAX_STORED.minTag ||
    hash.length > MAX_STORED.maxTag
  )
    return null;
  return { memoryKiB, passes, parallelism, salt, hash };
}

// Legacy (T06 first version): `scrypt$N$r$p$salt_b64$hash_b64`. Verify only; never produced any more.
const scryptAsync = (
  password: string,
  salt: Buffer,
  n: number,
  r: number,
  p: number,
  keylen: number,
): Promise<Buffer> =>
  new Promise((resolve, reject) =>
    scrypt(
      nfkc(password),
      salt,
      keylen,
      { N: n, r, p, maxmem: 128 * n * r * 2 + 1024 * 1024 },
      (e, k) => (e ? reject(e) : resolve(k)),
    ),
  );

async function verifyLegacyScrypt(password: string, stored: string): Promise<boolean> {
  const [alg, n, r, p, salt, hash] = stored.split('$');
  if (alg !== 'scrypt' || !n || !r || !p || !salt || !hash) return false;
  const nn = Number(n);
  const rr = Number(r);
  const pp = Number(p);
  if (!Number.isInteger(nn) || nn < 2 ** 10 || nn > 2 ** 17 || (nn & (nn - 1)) !== 0) return false;
  if (!Number.isInteger(rr) || rr < 1 || rr > 16 || !Number.isInteger(pp) || pp < 1 || pp > 16)
    return false;
  const expected = fromB64(hash);
  if (expected.length < MAX_STORED.minTag) return false;
  const got = await scryptAsync(password, fromB64(salt), nn, rr, pp, expected.length);
  return got.length === expected.length && timingSafeEqual(got, expected);
}

/**
 * Constant-time compare of the derived key. Malformed or out-of-bounds stored hashes are a mismatch, never a throw. A derivation
 * that fails DOES throw: "could not check" must not look like "wrong password".
 */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  if (stored.startsWith('scrypt$')) return verifyLegacyScrypt(password, stored);
  const parsed = parseArgon2(stored);
  if (!parsed) return false;
  const got = await argon2Async(password, parsed.salt, {
    ...parsed,
    tagLength: parsed.hash.length,
  });
  return got.length === parsed.hash.length && timingSafeEqual(got, parsed.hash);
}

/** True when the stored hash is not Argon2id at exactly the current parameters (=> rehash after a successful login). */
export function needsRehash(stored: string): boolean {
  const p = parseArgon2(stored);
  return (
    !p ||
    p.memoryKiB !== ARGON2.memoryKiB ||
    p.passes !== ARGON2.passes ||
    p.parallelism !== ARGON2.parallelism ||
    p.hash.length !== ARGON2.tagLength
  );
}

/**
 * Verified against when the account does not exist, so an unknown email costs one hash like a known one.
 * A CONSTANT (a real Argon2id hash of a random value nobody kept, generated once at the current parameters), so the first unknown-email login after a cold start
 * is not slower (S3). A test asserts its parameters equal ARGON2, so it cannot silently drift. Not a secret:
 * it hashes a random value nobody knows.
 */
export const DUMMY_HASH =
  '$argon2id$v=19$m=19456,t=2,p=1$zwNIj1az9kQ6yUy69O+IRA$Y2sfsZKwW91GGEs/e5ZL9Dq4fFOE62LHTlSyLmJY5QI';

export const sha256 = (s: string): Buffer => createHash('sha256').update(s).digest();

export type TokenKind = 'mcp' | 'eval' | 'agent';
/** `tg_<kind>_<32 random bytes base64url>`. The raw value exists only in the response that mints it. */
export function newToken(kind: TokenKind): { token: string; hash: Buffer } {
  const token = `tg_${kind}_${randomBytes(32).toString('base64url')}`;
  return { token, hash: sha256(token) };
}
export const TOKEN_RE = /^tg_(mcp|eval|agent)_[A-Za-z0-9_-]{43}$/;

/** Opaque cookie session id and CSRF token: 32 random bytes each, only SHA-256 stored. */
export function newSecret(): { value: string; hash: Buffer } {
  const value = randomBytes(32).toString('base64url');
  return { value, hash: sha256(value) };
}
