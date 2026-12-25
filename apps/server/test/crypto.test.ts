import { randomBytes, scryptSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createGate, createHasher, HashBusy } from '../src/auth/hasher.ts';
import {
  ARGON2,
  assertArgon2Available,
  DUMMY_HASH,
  needsRehash,
  hashPassword,
  newSecret,
  newToken,
  sha256,
  TOKEN_RE,
  verifyPassword,
} from '../src/auth/crypto.ts';

describe('password hashing (Argon2id, A29)', () => {
  it('hashes to a self-describing PHC string at the OWASP minimum, salted, never containing the password', async () => {
    const h = await hashPassword('correct horse battery');
    expect(h).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$[A-Za-z0-9+/]+\$[A-Za-z0-9+/]+$/);
    expect(ARGON2).toMatchObject({ memoryKiB: 19456, passes: 2, parallelism: 1 });
    expect(h).not.toContain('correct');
    expect(await hashPassword('correct horse battery')).not.toBe(h);
    expect(needsRehash(h)).toBe(false);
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
      '$argon2id$v=19$m=4294967295,t=2,p=1$AAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      '$argon2id$v=19$m=19456,t=4000000,p=1$AAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      '$argon2id$v=19$m=19456,t=2,p=99$AAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      '$argon2i$v=19$m=19456,t=2,p=1$AAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    ])
      expect(await verifyPassword('whatever', stored), stored).toBe(false);
  });
  it('legacy scrypt hashes still verify and are flagged for upgrade; weaker argon2 params too', async () => {
    const salt = randomBytes(16);
    const key = scryptSync('old-password-1', salt, 32, {
      N: 32768,
      r: 8,
      p: 1,
      maxmem: 64 * 1024 * 1024,
    });
    const legacy = `scrypt$32768$8$1$${salt.toString('base64')}$${key.toString('base64')}`;
    expect(await verifyPassword('old-password-1', legacy)).toBe(true);
    expect(await verifyPassword('old-password-2', legacy)).toBe(false);
    expect(needsRehash(legacy)).toBe(true);
    expect(needsRehash(`$argon2id$v=19$m=4096,t=2,p=1$AAAAAAAAAAAAAAAA$${'A'.repeat(43)}`)).toBe(
      true,
    );
  });
  it('a derivation that fails is an error, never "does not match"', async () => {
    const salt = randomBytes(16).toString('base64');
    const legacy = `scrypt$32768$8$1$${salt}$${randomBytes(32).toString('base64')}`;
    for (const stored of [DUMMY_HASH, legacy])
      await expect(verifyPassword(undefined as never, stored)).rejects.toThrow();
  });
  it('a legacy scrypt hash shorter than 16 bytes is refused, even for the right password', async () => {
    const salt = randomBytes(16);
    const stored = (n: number) =>
      `scrypt$1024$8$1$${salt.toString('base64')}$${scryptSync('old-password-1', salt, n, { N: 1024 }).toString('base64')}`;
    expect(await verifyPassword('old-password-1', stored(16))).toBe(true);
    expect(await verifyPassword('old-password-1', stored(15))).toBe(false);
  });
  it('the constant dummy hash is well formed, at exactly the current parameters, and verifies nothing', async () => {
    expect(needsRehash(DUMMY_HASH)).toBe(false);
    expect(await verifyPassword('', DUMMY_HASH)).toBe(false);
    expect(await verifyPassword('dummy', DUMMY_HASH)).toBe(false);
  });
  it('startup self-test does a real round trip here, and fails closed (no fallback) when it cannot', async () => {
    await expect(assertArgon2Available()).resolves.toBeUndefined();
    const err = /Argon2id is unavailable \(node \S+, openssl \S+\).*refusing to start/;
    await expect(
      assertArgon2Available(() => Promise.reject(new Error('ERR_CRYPTO_ARGON2_NOT_SUPPORTED'))),
    ).rejects.toThrow(err);
    // a broken implementation that is not deterministic, or ignores the password, is also refused
    await expect(assertArgon2Available(async () => Buffer.alloc(16))).rejects.toThrow(err);
    await expect(assertArgon2Available(async () => randomBytes(16))).rejects.toThrow(err);
  });
});

describe('bounded hashing gate (P1)', () => {
  const deferred = () => {
    let resolve!: () => void;
    const p = new Promise<void>((r) => (resolve = r));
    return { p, resolve };
  };
  it('runs at most N at once, queues FIFO up to M, rejects beyond with HashBusy, and releases slots', async () => {
    const g = createGate(2, 2);
    const order: number[] = [];
    const ds = [deferred(), deferred(), deferred(), deferred()];
    const jobs = ds.map((d, i) =>
      g.run(async () => {
        order.push(i);
        await d.p;
        return i;
      }),
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(order).toEqual([0, 1]); // only 2 running
    expect([g.inFlight, g.queued]).toEqual([2, 2]);
    await expect(g.run(async () => 99)).rejects.toBeInstanceOf(HashBusy); // 5th: queue full
    ds[0]!.resolve();
    await new Promise((r) => setTimeout(r, 10));
    expect(order).toEqual([0, 1, 2]); // FIFO hand-off
    ds[1]!.resolve();
    ds[2]!.resolve();
    ds[3]!.resolve();
    expect(await Promise.all(jobs)).toEqual([0, 1, 2, 3]);
    expect([g.inFlight, g.queued]).toEqual([0, 0]);
    expect(await g.run(async () => 'ok')).toBe('ok');
  });
  it('a failing task still releases its slot', async () => {
    const g = createGate(1, 0);
    await expect(g.run(async () => Promise.reject(new Error('x')))).rejects.toThrow('x');
    expect(await g.run(async () => 1)).toBe(1);
  });
  it('a flood of real hashes through a small gate: surplus is rejected fast and the event loop stays responsive', async () => {
    const hasher = createHasher(2, 2);
    let maxLag = 0;
    let last = performance.now();
    const t = setInterval(() => {
      const now = performance.now();
      maxLag = Math.max(maxLag, now - last - 10);
      last = now;
    }, 10);
    const rs = await Promise.allSettled(
      Array.from({ length: 20 }, () => hasher.hash('flood-password')),
    );
    clearInterval(t);
    const ok = rs.filter((r) => r.status === 'fulfilled').length;
    const busy = rs.filter((r) => r.status === 'rejected' && r.reason instanceof HashBusy).length;
    expect(ok).toBe(4);
    expect(busy).toBe(16);
    expect(maxLag).toBeLessThan(250); // async hashing: the loop is never blocked for a whole hash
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
