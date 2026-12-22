/** Password hashing, opaque token generation and hashing. node:crypto only (HANDOFF: no auth library). */
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

// A29: scrypt N=2^15, r=8, p=1 (~32 MiB, tens of ms). OWASP's minimum for scrypt is N=2^17,r=8,p=1 or equivalent
// trade-offs; 2^15 is chosen to stay within a serverless function's memory/time. Parameters are stored per hash.
const N = 2 ** 15;
const R = 8;
const P = 1;
const KEYLEN = 64;
const MAXMEM = 128 * N * R * 2;

const scryptAsync = (
  password: string,
  salt: Buffer,
  n: number,
  r: number,
  p: number,
): Promise<Buffer> =>
  new Promise((resolve, reject) =>
    scrypt(password.normalize('NFKC'), salt, KEYLEN, { N: n, r, p, maxmem: MAXMEM }, (e, k) =>
      e ? reject(e) : resolve(k),
    ),
  );

/** `scrypt$N$r$p$salt_b64$hash_b64` */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scryptAsync(password, salt, N, R, P);
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [alg, n, r, p, salt, hash] = stored.split('$');
  if (alg !== 'scrypt' || !n || !r || !p || !salt || !hash) return false;
  const nn = Number(n);
  if (!Number.isInteger(nn) || nn > 2 ** 17 || nn < 2 ** 10) return false; // refuse absurd stored parameters
  try {
    const expected = Buffer.from(hash, 'base64');
    const got = await scryptAsync(password, Buffer.from(salt, 'base64'), nn, Number(r), Number(p));
    return got.length === expected.length && timingSafeEqual(got, expected);
  } catch {
    return false;
  }
}

/** Verified against when the account does not exist, so login time does not reveal which emails exist. */
let dummy: Promise<string> | undefined;
export const dummyHash = (): Promise<string> =>
  (dummy ??= hashPassword(randomBytes(16).toString('hex')));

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
