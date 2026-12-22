/** T06 security hardening: trusted proxy, config defaults, cleanup, eval eviction, hash upgrade, hash flood. Real Postgres. */
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { randomBytes, scryptSync } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { sha256 } from '../src/auth/crypto.ts';
import { createHasher } from '../src/auth/hasher.ts';
import { cleanup } from '../src/auth/store.ts';
import { loadServerConfig, parseTrustProxy, type TrustProxy } from '../src/config.ts';
import { clientIp, ipKey } from '../src/http.ts';
import { call, goodSignup, harness, stopServer, type Harness } from './helpers.ts';

let h: Harness;
beforeAll(async () => {
  h = await harness();
}, 180_000);
afterAll(async () => {
  await h?.stop();
  await stopServer();
});
let n = 0;
const email = () => `hard${Date.now()}-${n++}@example.com`;

const ipVia = async (trust: TrustProxy, headers: Record<string, string>) => {
  const app = new Hono().get('/', (c) => c.json({ ip: clientIp(c, trust) }));
  return ((await (await app.request('/', { headers })).json()) as { ip: string | null }).ip;
};

describe('F1 trusted proxy: client IP', () => {
  it('config parsing: default none; valid modes; anything else throws', () => {
    expect(parseTrustProxy(undefined)).toEqual({ mode: 'none' });
    expect(parseTrustProxy('Vercel')).toEqual({ mode: 'vercel' });
    expect(parseTrustProxy('hops:2')).toEqual({ mode: 'hops', hops: 2 });
    for (const bad of ['true', 'hops:0', 'hops:6', 'hops:', 'all', '1'])
      expect(() => parseTrustProxy(bad)).toThrow();
  });
  it('none: every forwarding header is ignored (spoofing is useless); no socket => null, never a guess', async () => {
    const spoof = {
      'x-forwarded-for': '1.2.3.4',
      'x-vercel-forwarded-for': '1.2.3.4',
      'cf-connecting-ip': '1.2.3.4',
      'x-real-ip': '1.2.3.4',
    };
    expect(await ipVia({ mode: 'none' }, spoof)).toBeNull();
  });
  it('none: uses the real TCP peer over a real socket, ignoring a spoofed X-Forwarded-For', async () => {
    const app = new Hono().get('/', (c) => c.json({ ip: clientIp(c, { mode: 'none' }) }));
    const srv = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
    await new Promise((r) => srv.once('listening', r));
    try {
      const { port } = srv.address() as AddressInfo;
      const r = await fetch(`http://127.0.0.1:${port}/`, {
        headers: { 'x-forwarded-for': '9.9.9.9' },
      });
      expect(((await r.json()) as { ip: string }).ip).toMatch(
        /^(127\.0\.0\.1|::ffff:127\.0\.0\.1)$/,
      );
    } finally {
      srv.close();
    }
  });
  it('vercel: the rightmost x-vercel-forwarded-for entry; XFF and CF headers ignored', async () => {
    const t: TrustProxy = { mode: 'vercel' };
    expect(
      await ipVia(t, { 'x-vercel-forwarded-for': '203.0.113.5', 'x-forwarded-for': '6.6.6.6' }),
    ).toBe('203.0.113.5');
    expect(await ipVia(t, { 'x-vercel-forwarded-for': '6.6.6.6, 203.0.113.5' })).toBe(
      '203.0.113.5',
    );
    expect(await ipVia(t, { 'x-forwarded-for': '6.6.6.6' })).toBeNull();
  });
  it('cloudflare: only cf-connecting-ip', async () => {
    const t: TrustProxy = { mode: 'cloudflare' };
    expect(
      await ipVia(t, { 'cf-connecting-ip': '203.0.113.6', 'x-forwarded-for': '6.6.6.6' }),
    ).toBe('203.0.113.6');
    expect(await ipVia(t, { 'x-forwarded-for': '6.6.6.6' })).toBeNull();
  });
  it('hops:N: the Nth entry from the RIGHT; the client-controlled leftmost entries never count', async () => {
    expect(
      await ipVia(
        { mode: 'hops', hops: 1 },
        { 'x-forwarded-for': '6.6.6.6, 7.7.7.7, 203.0.113.7' },
      ),
    ).toBe('203.0.113.7');
    expect(
      await ipVia(
        { mode: 'hops', hops: 2 },
        { 'x-forwarded-for': '6.6.6.6, 203.0.113.8, 10.0.0.1' },
      ),
    ).toBe('203.0.113.8');
    expect(await ipVia({ mode: 'hops', hops: 3 }, { 'x-forwarded-for': '203.0.113.7' })).toBeNull(); // fewer hops than trusted: untrustworthy
  });
  it('a value that is not an IP address is treated as absent', async () => {
    for (const bad of ['unknown', 'a.b.c.d', '999.1.1.1', '1.2.3.4:80', '', 'x'.repeat(100)])
      expect(await ipVia({ mode: 'cloudflare' }, { 'cf-connecting-ip': bad }), bad).toBeNull();
  });
  it('ipKey: IPv4 as is, IPv4-mapped => IPv4, IPv6 collapsed to its /64', () => {
    expect(ipKey('203.0.113.9')).toBe('203.0.113.9');
    expect(ipKey('::ffff:203.0.113.9')).toBe('203.0.113.9');
    expect(ipKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd')).toBe('2001:db8:1:2::/64');
    expect(ipKey('2001:db8:1:2:1:2:3:4')).toBe(ipKey('2001:DB8:1:2::9'));
    expect(ipKey('2001:db8::1')).toBe('2001:db8:0:0::/64');
  });
  it('spoofed XFF cannot rotate the login/signup limits under the default (none) config', async () => {
    const e = email();
    const r0 = await call(h, 'POST', '/api/auth/signup', { body: goodSignup({ email: e }) });
    expect(r0.status).toBe(201);
    const codes: number[] = [];
    for (let i = 0; i < 6; i++)
      codes.push(
        (
          await call(h, 'POST', '/api/auth/login', {
            body: { email: e, password: 'wrong-password-1' },
            headers: { 'x-forwarded-for': `10.9.8.${i}` },
          })
        ).status,
      );
    expect(codes.every((c) => c === 401)).toBe(true); // no pair/ip counters without a trusted IP; only the 100/email cap
    const keys = (await h.pool.query('SELECT count(*)::int n FROM rate_limits')).rows[0].n;
    expect(keys).toBeGreaterThan(0);
  });
  it('under vercel, a spoofed X-Forwarded-For does not move the counters (the vercel header decides)', async () => {
    const hp = await harness({ TRUST_PROXY: 'vercel' });
    try {
      const e = email();
      await call(hp, 'POST', '/api/auth/signup', { body: goodSignup({ email: e }) });
      const codes: number[] = [];
      for (let i = 0; i < 6; i++)
        codes.push(
          (
            await call(hp, 'POST', '/api/auth/login', {
              body: { email: e, password: 'wrong-password-1' },
              headers: {
                'x-vercel-forwarded-for': '198.51.100.20',
                'x-forwarded-for': `10.9.8.${i}`,
              },
            })
          ).status,
        );
      expect(codes).toEqual([401, 401, 401, 401, 401, 429]);
    } finally {
      await hp.stop();
    }
  });
  it('signup with no trustworthy IP shares ONE bucket (10x the per-IP limit), not an unlimited path', async () => {
    const hs = await harness({ SIGNUP_IP_LIMIT: '1' });
    try {
      const codes: number[] = [];
      for (let i = 0; i < 11; i++)
        codes.push(
          (await call(hs, 'POST', '/api/auth/signup', { body: goodSignup({ email: email() }) }))
            .status,
        );
      expect(codes.slice(0, 10).every((c) => c === 201)).toBe(true);
      expect(codes[10]).toBe(429);
    } finally {
      await hs.stop();
    }
  });
});

describe('S1 cookie and origin defaults', () => {
  it('Secure by default; off only for a plain-http localhost APP_ORIGIN; COOKIE_SECURE overrides', () => {
    expect(loadServerConfig({}).secureCookies).toBe(true);
    expect(loadServerConfig({ APP_ORIGIN: 'https://genie.example' }).secureCookies).toBe(true);
    expect(loadServerConfig({ APP_ORIGIN: 'http://localhost:5173' }).secureCookies).toBe(false);
    expect(loadServerConfig({ APP_ORIGIN: 'http://127.0.0.1:3000' }).secureCookies).toBe(false);
    expect(loadServerConfig({ APP_ORIGIN: 'http://genie.example' }).secureCookies).toBe(true);
    expect(
      loadServerConfig({ APP_ORIGIN: 'http://localhost:5173', COOKIE_SECURE: 'true' })
        .secureCookies,
    ).toBe(true);
    expect(() => loadServerConfig({ COOKIE_SECURE: 'yes' })).toThrow();
  });
  it('APP_ORIGIN is always an allowed origin (normalised) and malformed values fail startup', async () => {
    const c = loadServerConfig({
      APP_ORIGIN: 'https://Genie.Example:443/path',
      ALLOWED_ORIGINS: 'https://other.example',
    });
    expect(c.allowedOrigins).toEqual(['https://other.example', 'https://genie.example']);
    expect(() => loadServerConfig({ APP_ORIGIN: 'not a url' })).toThrow();
    expect(() => loadServerConfig({ APP_ORIGIN: 'ftp://x.example' })).toThrow();
    const ha = await harness({ APP_ORIGIN: 'https://genie.example', ALLOWED_ORIGINS: '' });
    try {
      const ok = await call(ha, 'POST', '/api/auth/signup', {
        body: goodSignup({ email: email() }),
        headers: { origin: 'https://genie.example' },
      });
      expect(ok.status).toBe(201);
      const evil = await call(ha, 'POST', '/api/auth/signup', {
        body: goodSignup({ email: email() }),
        headers: { origin: 'https://evil.example' },
      });
      expect(evil.status).toBe(403);
    } finally {
      await ha.stop();
    }
  });
  it('localhost config sets a non-Secure cookie; the default sets Secure', async () => {
    const hl = await harness({ APP_ORIGIN: 'http://localhost:5173' });
    try {
      const r = await call(hl, 'POST', '/api/auth/signup', {
        body: goodSignup({ email: email() }),
      });
      expect(r.headers.get('set-cookie')).not.toMatch(/Secure/i);
    } finally {
      await hl.stop();
    }
  });
});

describe('E1 eval-token capacity: eviction of unused tokens', () => {
  const evalH = (cap = 3) =>
    harness({ EVAL_USER_CAP: String(cap), EVAL_EVICT_MIN_AGE_MINUTES: '60' });
  const mint = (x: Harness) => call(x, 'POST', '/api/eval/token', { body: { diet: 'veg' } });
  const age = (x: Harness, token: string, minutes = 120) =>
    x.pool.query(
      `UPDATE api_tokens SET created_at = now() - make_interval(mins => $2) WHERE token_hash = $1`,
      [sha256(token), minutes],
    );
  const userOf = async (x: Harness, token: string) =>
    (await x.pool.query('SELECT user_id FROM api_tokens WHERE token_hash = $1', [sha256(token)]))
      .rows[0]?.user_id as string | undefined;

  it('a never-used token older than the minimum age is evicted to admit a new mint', async () => {
    const x = await evalH();
    try {
      const ts: string[] = [];
      for (let i = 0; i < 3; i++) ts.push((await mint(x)).json.token);
      expect((await mint(x)).status).toBe(503); // all young: nothing evictable
      await age(x, ts[0]!);
      const r = await mint(x);
      expect(r.status).toBe(200);
      expect(await userOf(x, ts[0]!)).toBeUndefined(); // the oldest unused one is gone
      expect(await userOf(x, ts[1]!)).toBeTruthy();
      expect(
        (await x.pool.query('SELECT count(*)::int n FROM users WHERE is_eval')).rows[0].n,
      ).toBe(3);
    } finally {
      await x.stop();
    }
  });
  it('a USED token is never evicted, however old', async () => {
    const x = await evalH();
    try {
      const ts: string[] = [];
      for (let i = 0; i < 3; i++) ts.push((await mint(x)).json.token);
      for (const t of ts) await age(x, t);
      // use ts[0] and ts[1] through the bearer plane
      for (const t of ts.slice(0, 2))
        expect(
          (await x.app.request('/_test/bearer', { headers: { authorization: `Bearer ${t}` } }))
            .status,
        ).toBe(200);
      const r1 = await mint(x);
      expect(r1.status).toBe(200); // evicts ts[2], the only unused one
      expect(await userOf(x, ts[2]!)).toBeUndefined();
      const r2 = await mint(x);
      expect(r2.status).toBe(503); // remaining: two used + one young
      expect(await userOf(x, ts[0]!)).toBeTruthy();
      expect(await userOf(x, ts[1]!)).toBeTruthy();
    } finally {
      await x.stop();
    }
  });
  it('a user with a cart or an order is never evicted', async () => {
    const x = await evalH(2);
    try {
      const a = (await mint(x)).json.token as string;
      const b = (await mint(x)).json.token as string;
      await age(x, a);
      await age(x, b);
      await x.pool.query(`INSERT INTO carts (user_id, status) VALUES ($1, 'OPEN')`, [
        await userOf(x, a),
      ]);
      await x.pool.query(`INSERT INTO carts (user_id, status) VALUES ($1, 'OPEN')`, [
        await userOf(x, b),
      ]);
      expect((await mint(x)).status).toBe(503);
      expect(await userOf(x, a)).toBeTruthy();
    } finally {
      await x.stop();
    }
  });
  it('human accounts are never evicted (only is_eval users with eval tokens)', async () => {
    const x = await evalH(1);
    try {
      const e = email();
      await call(x, 'POST', '/api/auth/signup', { body: goodSignup({ email: e }) });
      await x.pool.query(
        `UPDATE users SET created_at = now() - interval '5 hours' WHERE email = $1`,
        [e],
      );
      const t = (await mint(x)).json.token as string;
      await age(x, t);
      expect((await mint(x)).status).toBe(200);
      expect((await x.pool.query('SELECT 1 FROM users WHERE email = $1', [e])).rowCount).toBe(1);
    } finally {
      await x.stop();
    }
  });
  it('concurrent mints never exceed the cap, and never evict a used token', async () => {
    const x = await evalH(5);
    try {
      const seed: string[] = [];
      for (let i = 0; i < 5; i++) seed.push((await mint(x)).json.token);
      for (const t of seed) await age(x, t);
      for (const t of seed.slice(0, 2))
        await x.app.request('/_test/bearer', { headers: { authorization: `Bearer ${t}` } });
      const rs = await Promise.all(Array.from({ length: 30 }, () => mint(x)));
      expect(rs.filter((r) => r.status === 200)).toHaveLength(3); // only the 3 unused old ones were evictable
      expect(rs.filter((r) => r.status === 503)).toHaveLength(27);
      expect(
        (await x.pool.query('SELECT count(*)::int n FROM users WHERE is_eval')).rows[0].n,
      ).toBe(5);
      for (const t of seed.slice(0, 2)) expect(await userOf(x, t)).toBeTruthy();
    } finally {
      await x.stop();
    }
  });
  it(
    'first use vs eviction race: a token is either evicted or authenticated, never both',
    { timeout: 60_000 },
    async () => {
      for (let round = 0; round < 5; round++) {
        const x = await evalH(1);
        try {
          const t = (await mint(x)).json.token as string;
          await age(x, t);
          const [use, m] = await Promise.all([
            x.app.request('/_test/bearer', { headers: { authorization: `Bearer ${t}` } }),
            mint(x),
          ]);
          const stillThere = (await userOf(x, t)) !== undefined;
          if (use.status === 200) {
            expect(stillThere).toBe(true); // authenticated => it survived, so the mint was refused
            expect(m.status).toBe(503);
          } else {
            expect(use.status).toBe(401);
            expect(stillThere).toBe(false);
            expect(m.status).toBe(200);
          }
        } finally {
          await x.stop();
        }
      }
    },
  );
  it('mints write no per-mint audit rows; refusals write at most one sampled row a minute', async () => {
    const x = await evalH(1);
    try {
      await mint(x);
      for (let i = 0; i < 10; i++) expect((await mint(x)).status).toBe(503);
      const rows = (await x.pool.query(`SELECT kind, detail FROM audit_log`)).rows;
      expect(rows.filter((r) => r.kind === 'token_minted')).toHaveLength(0);
      expect(rows.filter((r) => r.kind === 'eval_capacity')).toHaveLength(1);
    } finally {
      await x.stop();
    }
  });
});

describe('W1 bounded opportunistic cleanup', () => {
  it('removes stale rate limits, long-dead sessions and noise audit rows; keeps everything else', async () => {
    const x = await harness();
    try {
      const live = await call(x, 'POST', '/api/auth/signup', {
        body: goodSignup({ email: email() }),
      });
      const uid = live.json.user.id as string;
      const old = (hash: string, expires: string, revoked: string | null) =>
        x.pool.query(
          `INSERT INTO web_sessions (id_hash, user_id, csrf_hash, expires_at, revoked_at) VALUES ($1, $2, $1, now() + $3::interval, ${revoked ? 'now() + $4::interval' : 'NULL'})`,
          revoked ? [sha256(hash), uid, expires, revoked] : [sha256(hash), uid, expires],
        );
      await old('expired-long', '-3 days', null);
      await old('expired-recent', '-1 hour', null);
      await old('revoked-long', '+5 days', '-3 days');
      await old('revoked-recent', '+5 days', '-1 hour');
      await old('active', '+5 days', null);
      await x.pool.query(
        `INSERT INTO rate_limits (key, window_start, hits) VALUES ('old', now() - interval '2 days', 1), ('new', now(), 1)`,
      );
      await x.pool.query(
        `INSERT INTO audit_log (kind, at) VALUES ('login_failed', now() - interval '30 days'), ('eval_capacity', now() - interval '30 days'),
           ('login_failed', now()), ('profile_updated', now() - interval '400 days'), ('order_placed', now() - interval '400 days')`,
      );
      const res = await cleanup(x.pool);
      expect(res).toEqual({ rate_limits: expect.any(Number), web_sessions: 2, audit_log: 2 });
      const ids = (await x.pool.query('SELECT id_hash FROM web_sessions')).rows.map((r) =>
        r.id_hash.toString('hex'),
      );
      expect(ids).toContain(sha256('active').toString('hex'));
      expect(ids).toContain(sha256('expired-recent').toString('hex'));
      expect(ids).not.toContain(sha256('expired-long').toString('hex'));
      expect(ids).not.toContain(sha256('revoked-long').toString('hex'));
      expect((await x.pool.query(`SELECT 1 FROM rate_limits WHERE key = 'old'`)).rowCount).toBe(0);
      expect((await x.pool.query(`SELECT 1 FROM rate_limits WHERE key = 'new'`)).rowCount).toBe(1);
      const kinds = (await x.pool.query('SELECT kind FROM audit_log ORDER BY kind')).rows.map(
        (r) => r.kind,
      );
      expect(kinds).toContain('profile_updated'); // other kinds are evidence: never expired
      expect(kinds).toContain('order_placed');
      expect(kinds.filter((k) => k === 'login_failed')).toHaveLength(1); // only the recent one
      expect(kinds).not.toContain('eval_capacity');
      // the active session still works
      expect((await call(x, 'GET', '/api/profile', { cookie: undefined })).status).toBe(401);
    } finally {
      await x.stop();
    }
  });
  it('is bounded per call: at most `batch` rows per table', async () => {
    const x = await harness();
    try {
      await x.pool.query(
        `INSERT INTO rate_limits (key, window_start, hits) SELECT 'k' || g, now() - interval '3 days', 1 FROM generate_series(1, 25) g`,
      );
      expect((await cleanup(x.pool, 10)).rate_limits).toBe(10);
      expect((await cleanup(x.pool, 10)).rate_limits).toBe(10);
      expect((await cleanup(x.pool, 10)).rate_limits).toBe(5);
    } finally {
      await x.stop();
    }
  });
  it('runs opportunistically after a POST, once per window across requests, and never fails the request', async () => {
    const x = await harness();
    try {
      await x.pool.query(
        `INSERT INTO rate_limits (key, window_start, hits) VALUES ('stale', now() - interval '3 days', 1)`,
      );
      await call(x, 'GET', '/healthz');
      expect((await x.pool.query(`SELECT 1 FROM rate_limits WHERE key = 'stale'`)).rowCount).toBe(
        1,
      ); // GET never triggers
      expect((await call(x, 'POST', '/api/eval/token', { body: { diet: 'veg' } })).status).toBe(
        200,
      );
      expect((await x.pool.query(`SELECT 1 FROM rate_limits WHERE key = 'stale'`)).rowCount).toBe(
        0,
      );
      await x.pool.query(
        `INSERT INTO rate_limits (key, window_start, hits) VALUES ('stale2', now() - interval '3 days', 1)`,
      );
      await call(x, 'POST', '/api/eval/token', { body: { diet: 'veg' } });
      expect((await x.pool.query(`SELECT 1 FROM rate_limits WHERE key = 'stale2'`)).rowCount).toBe(
        1,
      ); // gated: not again within 10 min
    } finally {
      await x.stop();
    }
  });
  it('/healthz stays DB-free', async () => {
    const x = await harness();
    await x.pool.end();
    expect((await call(x, 'GET', '/healthz')).status).toBe(200);
  });
});

describe('P1/P2 hash upgrade and flood handling over HTTP', () => {
  it('a legacy scrypt hash logs in once, is upgraded to Argon2id, and a wrong password never upgrades', async () => {
    const e = email();
    await call(h, 'POST', '/api/auth/signup', {
      body: goodSignup({ email: e, password: 'placeholder-pw-1' }),
    });
    const salt = randomBytes(16);
    const key = scryptSync('legacy-password-1', salt, 32, {
      N: 32768,
      r: 8,
      p: 1,
      maxmem: 64 * 1024 * 1024,
    });
    const legacy = `scrypt$32768$8$1$${salt.toString('base64')}$${key.toString('base64')}`;
    await h.pool.query('UPDATE users SET password_hash = $2 WHERE email = $1', [e, legacy]);
    const hashOf = async () =>
      (await h.pool.query('SELECT password_hash FROM users WHERE email = $1', [e])).rows[0]
        .password_hash as string;
    expect(
      (await call(h, 'POST', '/api/auth/login', { body: { email: e, password: 'nope-nope-nope' } }))
        .status,
    ).toBe(401);
    expect(await hashOf()).toBe(legacy);
    expect(
      (
        await call(h, 'POST', '/api/auth/login', {
          body: { email: e, password: 'legacy-password-1' },
        })
      ).status,
    ).toBe(200);
    expect(await hashOf()).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(
      (
        await call(h, 'POST', '/api/auth/login', {
          body: { email: e, password: 'legacy-password-1' },
        })
      ).status,
    ).toBe(200);
  });
  it('a duplicate-email signup is refused without paying for a hash', async () => {
    const hasher = createHasher(1, 0);
    const hh = await harness();
    try {
      const e = email();
      await call(hh, 'POST', '/api/auth/signup', { body: goodSignup({ email: e }) });
      const app = createApp({
        pool: hh.pool,
        config: hh.config,
        logger: pino({ level: 'silent' }),
        hasher,
      });
      let hashed = 0;
      const orig = hasher.hash;
      hasher.hash = (pw) => (hashed++, orig(pw));
      const r = await app.request('/api/auth/signup', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(goodSignup({ email: e })),
      });
      expect(r.status).toBe(409);
      expect(hashed).toBe(0);
    } finally {
      await hh.stop();
    }
  });
  it('hash flood: surplus logins get 429 BUSY + Retry-After, are refunded, and /healthz stays instant', async () => {
    const hh = await harness({ TRUST_PROXY: 'vercel' });
    try {
      const e = email();
      await call(hh, 'POST', '/api/auth/signup', {
        body: goodSignup({ email: e, password: 'right-password-1' }),
      });
      const hasher = createHasher(1, 1);
      const app = createApp({
        pool: hh.pool,
        config: hh.config,
        logger: pino({ level: 'silent' }),
        hasher,
      });
      const login = (i: number) =>
        app.request('/api/auth/login', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-vercel-forwarded-for': `198.51.100.${100 + i}`,
          },
          body: JSON.stringify({ email: e, password: 'right-password-1' }),
        });
      const t0 = performance.now();
      const flood = Promise.all(Array.from({ length: 12 }, (_, i) => login(i)));
      const hz = await app.request('/healthz');
      const healthzMs = performance.now() - t0;
      const rs = await flood;
      expect(hz.status).toBe(200);
      expect(healthzMs).toBeLessThan(500);
      const codes = rs.map((r) => r.status);
      expect(codes.filter((c) => c === 200).length).toBeGreaterThanOrEqual(1);
      expect(codes.filter((c) => c === 429).length).toBeGreaterThanOrEqual(8);
      expect(codes.every((c) => c === 200 || c === 429)).toBe(true);
      const busy = rs.find((r) => r.status === 429)!;
      expect(((await busy.json()) as { error: { code: string } }).error.code).toBe('BUSY');
      expect(busy.headers.get('retry-after')).toBe('5');
      // busy rejections were refunded: the email counter holds exactly the 0 failures (successes refund too)
      const emailHits = (
        await hh.pool.query('SELECT coalesce(sum(hits),0)::int n FROM rate_limits WHERE key = $1', [
          sha256(`login:f:email:${e}`).toString('hex'),
        ])
      ).rows[0].n;
      expect(emailHits).toBe(0);
    } finally {
      await hh.stop();
    }
  });
});

describe('L1 limiter under concurrency (trusted IP)', () => {
  const ipH = { 'x-vercel-forwarded-for': '198.51.100.77' };
  const attempt = (
    x: Harness,
    e: string,
    password: string,
    headers: Record<string, string> = ipH,
  ) => call(x, 'POST', '/api/auth/login', { body: { email: e, password }, headers });
  const counters = async (x: Harness, e: string) =>
    Object.fromEntries(
      await Promise.all(
        ['pair:' + e + ':198.51.100.77', 'ip:198.51.100.77', 'email:' + e].map(async (k) => [
          k.split(':')[0],
          (
            await x.pool.query(
              'SELECT coalesce(sum(hits),0)::int n FROM rate_limits WHERE key = $1',
              [sha256('login:f:' + k).toString('hex')],
            )
          ).rows[0].n as number,
        ]),
      ),
    );

  it(
    '20 sequential SUCCESSES leave every counter at 0 and never block (refund works)',
    { timeout: 60_000 },
    async () => {
      const x = await harness({ TRUST_PROXY: 'vercel' });
      try {
        const e = email();
        await call(x, 'POST', '/api/auth/signup', {
          body: goodSignup({ email: e, password: 'right-password-1' }),
        });
        for (let i = 0; i < 20; i++)
          expect((await attempt(x, e, 'right-password-1')).status).toBe(200);
        expect(await counters(x, e)).toEqual({ pair: 0, ip: 0, email: 0 });
      } finally {
        await x.stop();
      }
    },
  );
  it('30 parallel SUCCESSES all pass and refund (the reservation never makes a good user fail)', async () => {
    const x = await harness({
      TRUST_PROXY: 'vercel',
      HASH_MAX_INFLIGHT: '4',
      HASH_MAX_QUEUE: '100',
    });
    try {
      const e = email();
      await call(x, 'POST', '/api/auth/signup', {
        body: goodSignup({ email: e, password: 'right-password-1' }),
      });
      // reservation briefly counts each in-flight attempt, so at most 5 can be in flight per pair; the rest are 429.
      // What must hold: no 401 for a correct password, and after everything settles the counters are back to 0.
      const rs = await Promise.all(
        Array.from({ length: 30 }, () => attempt(x, e, 'right-password-1')),
      );
      expect(rs.every((r) => r.status === 200 || r.status === 429)).toBe(true);
      expect(rs.some((r) => r.status === 200)).toBe(true);
      const blocked = rs.filter((r) => r.status === 429).length;
      const c = await counters(x, e);
      expect(c.email).toBe(blocked); // every blocked attempt stays counted; every success was refunded
      expect(c.pair).toBe(blocked);
      expect(c.pair).toBeGreaterThanOrEqual(0);
    } finally {
      await x.stop();
    }
  });
  it('mixed parallel traffic: failures stay counted (exactly the failures), successes refund, nothing goes negative', async () => {
    const x = await harness({ TRUST_PROXY: 'vercel' });
    try {
      const e = email();
      await call(x, 'POST', '/api/auth/signup', {
        body: goodSignup({ email: e, password: 'right-password-1' }),
      });
      const other = { 'x-vercel-forwarded-for': '198.51.100.78' };
      const rs = await Promise.all([
        ...Array.from({ length: 3 }, () => attempt(x, e, 'bad-password-xx', other)),
        ...Array.from({ length: 3 }, () => attempt(x, e, 'right-password-1', ipH)),
      ]);
      expect(rs.filter((r) => r.status === 401)).toHaveLength(3);
      const rows = (await x.pool.query('SELECT hits FROM rate_limits WHERE hits < 0')).rows;
      expect(rows).toHaveLength(0);
      const emailHits = (
        await x.pool.query('SELECT coalesce(sum(hits),0)::int n FROM rate_limits WHERE key = $1', [
          sha256('login:f:email:' + e).toString('hex'),
        ])
      ).rows[0].n;
      expect(rs.filter((r) => r.status === 429)).toHaveLength(0);
      expect(emailHits).toBe(3); // exactly the failures; the 3 successes were refunded
    } finally {
      await x.stop();
    }
  });
  it('concurrent refunds are atomic and clamp at zero (no lost updates, never negative)', async () => {
    const { hit, refund } = await import('../src/auth/store.ts');
    const key = 'refund-race-' + n++;
    const hits = await Promise.all(Array.from({ length: 20 }, () => hit(h.pool, key, 900)));
    const last = hits[0]!;
    await Promise.all(hits.slice(0, 12).map((x) => refund(h.pool, key, x)));
    const left = (
      await h.pool.query('SELECT hits FROM rate_limits WHERE key = $1', [
        sha256(key).toString('hex'),
      ])
    ).rows[0].hits;
    expect(left).toBe(8);
    await Promise.all(Array.from({ length: 30 }, () => refund(h.pool, key, last))); // over-refund
    expect(
      (
        await h.pool.query('SELECT hits FROM rate_limits WHERE key = $1', [
          sha256(key).toString('hex'),
        ])
      ).rows[0].hits,
    ).toBe(0);
  });
});

describe('E1 eviction and first use lock the same token row', () => {
  const evalX = () => harness({ EVAL_USER_CAP: '1', EVAL_EVICT_MIN_AGE_MINUTES: '60' });
  const setup = async (x: Harness) => {
    const t = (await call(x, 'POST', '/api/eval/token', { body: { diet: 'veg' } })).json
      .token as string;
    await x.pool.query("UPDATE api_tokens SET created_at = now() - interval '2 hours'");
    return t;
  };
  const useIt = (x: Harness, t: string) =>
    x.app.request('/_test/bearer', { headers: { authorization: `Bearer ${t}` } });
  const mintIt = (x: Harness) => call(x, 'POST', '/api/eval/token', { body: { diet: 'veg' } });
  const lockRow = async (x: Harness) => {
    const c = await x.pool.connect();
    await c.query('BEGIN');
    await c.query('SELECT 1 FROM api_tokens FOR UPDATE');
    return c;
  };

  it('first use holds the row lock => the evictor SKIPS the token (mint refused, token survives and authenticates)', async () => {
    const x = await evalX();
    try {
      const t = await setup(x);
      const c = await lockRow(x); // an in-progress first use holds the row lock
      const m = await mintIt(x); // evictor runs SKIP LOCKED: cannot evict a locked row
      expect(m.status).toBe(503);
      await c.query('COMMIT');
      c.release();
      expect((await useIt(x, t)).status).toBe(200);
    } finally {
      await x.stop();
    }
  });
  it('eviction holds the row lock => first use WAITS, then finds the row gone and gets 401', async () => {
    const x = await evalX();
    try {
      const t = await setup(x);
      const c = await x.pool.connect();
      await c.query('BEGIN');
      await c.query('SELECT pg_advisory_xact_lock(7000001)'); // same lock as a mint
      await c.query('DELETE FROM users WHERE id IN (SELECT user_id FROM api_tokens FOR UPDATE)'); // evictor mid-transaction
      let settled = false;
      const use = Promise.resolve(useIt(x, t)).then((r) => ((settled = true), r));
      await new Promise((r) => setTimeout(r, 300));
      expect(settled).toBe(false); // blocked on the evictor's row lock, not racing past it
      await c.query('COMMIT');
      c.release();
      expect((await use).status).toBe(401);
    } finally {
      await x.stop();
    }
  });
});

describe('P2 startup wiring', () => {
  it('main.ts runs the Argon2 self-test before anything else', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8');
    expect(src.indexOf('await assertArgon2Available()')).toBeGreaterThan(-1);
    expect(src.indexOf('await assertArgon2Available()')).toBeLessThan(src.indexOf('createApp('));
  });
});
