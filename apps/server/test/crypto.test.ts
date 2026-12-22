import { describe, expect, it } from 'vitest';
import {
  hashPassword,
  newSecret,
  newToken,
  sha256,
  TOKEN_RE,
  verifyPassword,
} from '../src/auth/crypto.ts';

describe('password hashing (scrypt)', () => {
  it('hashes to a self-describing, salted value that never contains the password', async () => {
    const h = await hashPassword('correct horse battery');
    expect(h).toMatch(/^scrypt\$32768\$8\$1\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/);
    expect(h).not.toContain('correct');
    expect(await hashPassword('correct horse battery')).not.toBe(h); // fresh salt every time
  });
  it('verifies the right password and rejects wrong, empty, case-changed and truncated ones', async () => {
    const h = await hashPassword('correct horse battery');
    expect(await verifyPassword('correct horse battery', h)).toBe(true);
    for (const bad of [
      '',
      'correct horse batter',
      'Correct horse battery',
      'correct horse battery ',
    ])
      expect(await verifyPassword(bad, h)).toBe(false);
  });
  it('treats malformed or hostile stored hashes as a mismatch, never an exception or an expensive hash', async () => {
    for (const stored of [
      '',
      'x',
      'bcrypt$a$b$c$d$e',
      'scrypt$32768$8$1$AAAA',
      'scrypt$notanumber$8$1$AAAA$AAAA',
      'scrypt$1099511627776$8$1$AAAA$AAAA',
      'scrypt$32768$8$1$$',
    ])
      expect(await verifyPassword('whatever', stored)).toBe(false);
  });
});

describe('opaque tokens', () => {
  it('has the documented format and 256 bits of randomness', () => {
    const { token, hash } = newToken('eval');
    expect(token).toMatch(/^tg_eval_[A-Za-z0-9_-]{43}$/);
    expect(TOKEN_RE.test(token)).toBe(true);
    expect(hash).toEqual(sha256(token));
    expect(hash.length).toBe(32);
    expect(newToken('mcp').token.startsWith('tg_mcp_')).toBe(true);
  });
  it('never repeats (2000 draws)', () => {
    expect(new Set(Array.from({ length: 2000 }, () => newToken('eval').token)).size).toBe(2000);
  });
  it('TOKEN_RE rejects malformed values (wrong kind, length, charset, whitespace)', () => {
    const ok = newToken('eval').token;
    for (const bad of [
      ok.slice(0, -1),
      `${ok}A`,
      ok.replace('tg_eval_', 'tg_root_'),
      ` ${ok}`,
      `${ok} `,
      ok.replace(/.$/, '+'),
      '',
      'tg_eval_',
    ])
      expect(TOKEN_RE.test(bad), bad).toBe(false);
  });
  it('session and csrf secrets are 256-bit and only their hash is meant to be stored', () => {
    const s = newSecret();
    expect(s.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(s.hash).toEqual(sha256(s.value));
  });
});
