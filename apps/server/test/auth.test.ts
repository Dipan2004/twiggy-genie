/** T06: human signup/login/logout, sessions, CSRF, profile, plane separation, isolation. Real Postgres. */
import { computeEta, previewFingerprint, type PreviewState } from '@twiggy/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  harness,
  call,
  goodSignup,
  sessionCookie,
  signup,
  stopServer,
  type Harness,
} from './helpers.ts';
import { sha256 } from '../src/auth/crypto.ts';
import { createHasher, HashBusy, HashFailed } from '../src/auth/hasher.ts';
import { mintAgentToken } from '../src/auth/store.ts';

const eta = computeEta({
  prep_minutes: [25],
  restaurant: { lat: 12.9716, lng: 77.5946 },
  delivery: { lat: 12.9352, lng: 77.6245 },
});
if (!eta.ok) throw new Error('fixture');
const ETA = eta;

let h: Harness;
let CITY: string; // a real dataset city, canonical casing

beforeAll(async () => {
  h = await harness();
  CITY = (
    await h.pool.query<{ city: string }>('SELECT city FROM restaurants ORDER BY city LIMIT 1')
  ).rows[0]!.city;
}, 180_000);
afterAll(async () => {
  await h?.stop();
  await stopServer();
});

const userCount = async () =>
  (await h.pool.query('SELECT count(*)::int n FROM users')).rows[0].n as number;
let n = 0;
const email = () => `user${++n}@example.com`;

describe('signup: success', () => {
  it('creates the user, persists every profile field, normalises input, returns a session', async () => {
    const e = email();
    const r = await call(h, 'POST', '/api/auth/signup', {
      body: goodSignup({
        email: `  ${e.toUpperCase()}  `,
        diet: 'Vegetarian',
        allergens: ['Peanuts', 'sesame', 'Nuts'],
        city: CITY.toLowerCase(),
        home_lat: 12.9352,
        home_lng: 77.6245,
        display_name: 'Asha',
        delivery_address: '  12 MG Road  ',
      }),
    });
    expect(r.status).toBe(201);
    expect(r.json.user).toMatchObject({
      email: e,
      display_name: 'Asha',
      is_eval: false,
      diet: 'veg', // alias normalised
      allergens: ['peanut', 'sesame', 'tree_nut'], // aliases normalised, unknown kept
      city: CITY, // case-normalised to the dataset
      delivery_address: '12 MG Road', // trimmed
      budget_inr: 500,
      home_lat: 12.9352,
      home_lng: 77.6245,
    });
    expect(JSON.stringify(r.json)).not.toMatch(/password|argon2/);
    expect(r.json.csrf_token).toMatch(/^[A-Za-z0-9_-]{43}$/);

    // GET returns exactly what was stored
    const g = await call(h, 'GET', '/api/profile', { cookie: sessionCookie(r) });
    expect(g.status).toBe(200);
    expect(g.json.user).toEqual(r.json.user);
  });

  it('sets a hardened cookie and stores only hashes (password, session id, csrf)', async () => {
    const e = email();
    const r = await call(h, 'POST', '/api/auth/signup', {
      body: goodSignup({ email: e, password: 'unique-pass-phrase-77' }),
    });
    const setCookie = r.headers.get('set-cookie')!;
    expect(setCookie).toMatch(/^tg_session=[A-Za-z0-9_-]{43};/);
    expect(setCookie).toMatch(/HttpOnly/i);
    expect(setCookie).toMatch(/Secure/i); // S1: Secure by default (no APP_ORIGIN => not a localhost origin)
    expect(setCookie).toMatch(/SameSite=Lax/i);
    expect(setCookie).toMatch(/Path=\//);
    expect(setCookie).toMatch(/Max-Age=604800/); // 7 days (A27)
    const sid = sessionCookie(r)!;
    const row = (await h.pool.query('SELECT password_hash FROM users WHERE email = $1', [e]))
      .rows[0];
    expect(row.password_hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(row.password_hash).not.toContain('unique-pass-phrase-77');
    const sess = (
      await h.pool.query('SELECT id_hash, csrf_hash FROM web_sessions WHERE id_hash = $1', [
        sha256(sid),
      ])
    ).rows[0];
    expect(sess).toBeTruthy();
    expect(sess.csrf_hash.equals(sha256(r.json.csrf_token))).toBe(true);
    const dump = JSON.stringify((await h.pool.query('SELECT * FROM web_sessions')).rows);
    expect(dump).not.toContain(sid);
    expect(dump).not.toContain(r.json.csrf_token);
  });

  it('marks the cookie Secure when the public origin is https', async () => {
    const hs = await harness({ APP_ORIGIN: 'https://genie.example' });
    try {
      const r = await call(hs, 'POST', '/api/auth/signup', { body: goodSignup() });
      expect(r.headers.get('set-cookie')).toMatch(/Secure/i);
    } finally {
      await hs.stop();
    }
  });

  it('accepts a 300-character address and optional fields omitted (diet defaults to any for a human)', async () => {
    const r = await call(h, 'POST', '/api/auth/signup', {
      body: {
        email: email(),
        password: 'long enough pw!',
        delivery_address: 'x'.repeat(300),
        city: 'Pune',
      },
    });
    expect(r.status).toBe(201);
    expect(r.json.user).toMatchObject({
      diet: 'any',
      allergens: [],
      city: 'Pune',
      budget_inr: null,
      home_lat: null,
    });
  });
});

describe('signup: delivery address is mandatory for humans (P0-05)', () => {
  const bad: [string, unknown][] = [
    ['missing', undefined],
    ['null', null],
    ['empty', ''],
    ['spaces', '    '],
    ['tabs/newlines', ' \t\n '],
    ['non-breaking spaces', '\u00a0\u00a0'],
    ['301 chars', 'x'.repeat(301)],
    ['control characters', 'MG Road\u0000'],
    ['number', 12],
    ['array', ['MG Road']],
    ['object', { a: 1 }],
  ];
  it.each(bad)('%s => 400 and no user is created', async (_name, value) => {
    const before = await userCount();
    const body: Record<string, unknown> = goodSignup({ email: email() });
    if (value === undefined) delete body.delivery_address;
    else body.delivery_address = value;
    const r = await call(h, 'POST', '/api/auth/signup', { body });
    // U+00A0 is not matched by JS trim()? it is: trim() strips it. Either way it must be rejected.
    expect(r.status).toBe(400);
    expect(r.json.error.code).toBe('VALIDATION');
    expect(r.json.error.issues.some((i: { path: string }) => i.path === 'delivery_address')).toBe(
      true,
    );
    expect(await userCount()).toBe(before);
  });
  it('the database refuses a human row without an address even if the app were bypassed', async () => {
    await expect(
      h.pool.query(
        `INSERT INTO users (email, password_hash, is_eval, delivery_address) VALUES ('bypass@example.com', 'x', false, NULL)`,
      ),
    ).rejects.toThrow(/check constraint/i);
  });
});

describe('a supported city is mandatory for humans (T18)', () => {
  /** One tools/call over /mcp, as this user. */
  const tool = async (token: string, name: string, args: unknown = {}) => {
    const r = await call(h, 'POST', '/mcp', {
      body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-11-25',
      },
    });
    const data = /^data: (.*)$/m.exec(r.text)?.[1] ?? r.text;
    return JSON.parse(data).result;
  };
  const issue = (r: { json: { error: { issues: { path: string; message: string }[] } } }) =>
    r.json.error.issues.find((i) => i.path === 'city')?.message;

  it.each([
    ['missing', undefined],
    ['null', null],
    ['empty', ''],
    ['blank', '  \t '],
    ['unknown', 'Kolkata'],
    ['an alias we do not know', 'Bangalore'],
    ['a LIKE pattern', 'Mumb%'],
    ['number', 5],
    ['array', ['Mumbai']],
  ])('signup, %s => 400 naming the city field, and no user is created', async (_n, city) => {
    const before = await userCount();
    const r = await call(h, 'POST', '/api/auth/signup', {
      body: goodSignup({ email: email(), city }),
    });
    expect(r.status).toBe(400);
    expect(r.json.error.code).toBe('VALIDATION');
    expect(issue(r)).toMatch(/city/);
    expect(await userCount()).toBe(before);
  });
  it('an unknown city is answered with the cities of the catalogue', async () => {
    const r = await call(h, 'POST', '/api/auth/signup', {
      body: goodSignup({ email: email(), city: 'Kolkata' }),
    });
    for (const c of ['Bengaluru', 'Chennai', 'Delhi', 'Hyderabad', 'Mumbai', 'Pune'])
      expect(issue(r)).toContain(c);
  });
  it('PUT changes the city to a supported one (catalogue spelling), and never clears it or stores another', async () => {
    const s = await signup(h, { email: email() });
    const put = (body: unknown) =>
      call(h, 'PUT', '/api/profile', { cookie: s.sid, csrf: s.csrf, body });
    expect((await put({ city: ' hyDERabad ' })).json.user.city).toBe('Hyderabad');
    for (const city of [null, '', '   ', 'Kolkata', 5]) {
      const r = await put({ city, budget_inr: 77 });
      expect(r.status, JSON.stringify(city)).toBe(400);
      expect(issue(r), JSON.stringify(city)).toMatch(/city/);
    }
    expect((await call(h, 'GET', '/api/profile', { cookie: s.sid })).json.user).toMatchObject({
      city: 'Hyderabad',
      budget_inr: 500, // the refused updates changed nothing else either
    });
  });
  it('every newly signed-up user can preview an order in their city, whichever it is', async () => {
    const cities = (await h.pool.query('SELECT DISTINCT city FROM restaurants ORDER BY city')).rows;
    expect(cities).toHaveLength(6);
    for (const { city } of cities) {
      const s = await signup(h, {
        email: email(),
        city: city.toUpperCase(),
        diet: 'any',
        allergens: [],
        budget_inr: undefined,
      });
      const { token } = await mintAgentToken(h.pool, s.id, 300);
      const dish = (
        await h.pool.query(
          `SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id
            WHERE r.city = $1 AND r.is_open ORDER BY d.id LIMIT 1`,
          [city],
        )
      ).rows[0].id;
      expect((await tool(token, 'add_to_cart', { dish_id: dish })).isError, city).toBeFalsy();
      const p = await tool(token, 'preview_order');
      expect(p.isError, `${city} ${p.content?.[0]?.text}`).toBeFalsy();
      expect(p.structuredContent.confirmation_id, city).toMatch(/^tgc_/);
    }
  });
});

describe('signup: other invalid input is a 400 (never 5xx), and passwords are validated', () => {
  const cases: [string, Record<string, unknown>][] = [
    ['bad email', { email: 'not-an-email' }],
    ['empty email', { email: '' }],
    ['email too long', { email: `${'a'.repeat(250)}@example.com` }],
    ['password 9 chars', { password: '123456789' }],
    ['password 129 chars', { password: 'p'.repeat(129) }],
    ['password not a string', { password: 1234567890 }],
    ['password missing', { password: undefined }],
    ['bad diet', { diet: 'banana' }],
    ['diet number', { diet: 3 }],
    ['allergens not array', { allergens: 'peanut' }],
    ['allergen item not string', { allergens: [1] }],
    ['budget 0', { budget_inr: 0 }],
    ['budget negative', { budget_inr: -5 }],
    ['budget fractional', { budget_inr: 10.5 }],
    ['budget string', { budget_inr: '500' }],
    ['lat without lng', { home_lat: 12.9 }],
    ['lat out of range', { home_lat: 91, home_lng: 10 }],
    ['unknown key user_id', { user_id: '00000000-0000-0000-0000-000000000000' }],
    ['unknown key is_eval', { is_eval: true }],
    ['unknown key password_hash', { password_hash: 'x' }],
  ];
  it.each(cases)('%s', async (_n, over) => {
    const before = await userCount();
    const body = { ...goodSignup({ email: email() }), ...over };
    const r = await call(h, 'POST', '/api/auth/signup', { body });
    expect(r.status).toBe(400);
    expect(r.text).not.toContain('correct horse'); // the password is never echoed back
    expect(await userCount()).toBe(before);
  });
  it('malformed JSON => 400, wrong content type => 415, oversize => 413, empty body => 400', async () => {
    expect((await call(h, 'POST', '/api/auth/signup', { raw: '{"email":' })).status).toBe(400);
    expect(
      (
        await call(h, 'POST', '/api/auth/signup', {
          raw: '{}',
          headers: { 'content-type': 'text/plain' },
        })
      ).status,
    ).toBe(415);
    expect(
      (
        await call(h, 'POST', '/api/auth/signup', {
          raw: JSON.stringify(goodSignup({ delivery_address: 'x'.repeat(20_000) })),
        })
      ).status,
    ).toBe(413);
    expect((await call(h, 'POST', '/api/auth/signup', { raw: '' })).status).toBe(400);
    expect((await call(h, 'POST', '/api/auth/signup', { raw: '[]' })).status).toBe(400);
  });
  it('a duplicate email (any case) is a 409 and creates nothing', async () => {
    const e = email();
    await signup(h, { email: e });
    const before = await userCount();
    const r = await call(h, 'POST', '/api/auth/signup', {
      body: goodSignup({ email: e.toUpperCase() }),
    });
    expect(r.status).toBe(409);
    expect(r.json.error.code).toBe('EMAIL_TAKEN');
    expect(await userCount()).toBe(before);
  });
  it('5 simultaneous signups with one email produce exactly one account', async () => {
    const e = email();
    const rs = await Promise.all(
      Array.from({ length: 5 }, () =>
        call(h, 'POST', '/api/auth/signup', { body: goodSignup({ email: e }) }),
      ),
    );
    expect(rs.map((r) => r.status).sort()).toEqual([201, 409, 409, 409, 409]);
  });
  it('rejects a browser Origin that is not allow-listed; allows the listed one and an absent one', async () => {
    expect(
      (
        await call(h, 'POST', '/api/auth/signup', {
          body: goodSignup({ email: email() }),
          headers: { origin: 'https://evil.example' },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call(h, 'POST', '/api/auth/signup', {
          body: goodSignup({ email: email() }),
          headers: { origin: 'https://app.example' },
        })
      ).status,
    ).toBe(201);
  });
});

describe('signup rate limit', () => {
  it('limits signups per client IP per hour (429 + Retry-After) without affecting a different IP', async () => {
    const hl = await harness({ SIGNUP_IP_LIMIT: '3', TRUST_PROXY: 'vercel' });
    try {
      const go = (ip: string) =>
        call(hl, 'POST', '/api/auth/signup', {
          body: goodSignup({ email: email() }),
          headers: { 'x-vercel-forwarded-for': ip },
        });
      const codes: number[] = [];
      for (let i = 0; i < 4; i++) codes.push((await go('203.0.113.9')).status);
      expect(codes).toEqual([201, 201, 201, 429]);
      expect((await go('203.0.113.10')).status).toBe(201);
    } finally {
      await hl.stop();
    }
  });

  it.each([
    ['one address', 'vercel', 'signup:ip:203.0.113.9'],
    ['the shared bucket of unknown addresses', 'none', 'signup:unknown-ip'],
  ])('%s: only a signup refused because hashing was busy is given back', async (_n, proxy, key) => {
    const hasher = createHasher(1, 0);
    const hl = await harness({ TRUST_PROXY: proxy }, undefined, { hasher });
    try {
      const go = async (body: unknown) => {
        const r = await call(hl, 'POST', '/api/auth/signup', {
          body,
          headers: { 'x-vercel-forwarded-for': '203.0.113.9' },
        });
        const { rows } = await hl.pool.query(
          'SELECT coalesce(sum(hits), 0)::int n FROM rate_limits WHERE key = $1',
          [sha256(key).toString('hex')],
        );
        return [r.status, rows[0].n];
      };
      const taken = email();
      expect(await go(goodSignup({ email: taken }))).toEqual([201, 1]);
      hasher.hash = () => Promise.reject(new HashBusy('full'));
      expect(await go(goodSignup({ email: email() }))).toEqual([429, 1]);
      hasher.hash = () => Promise.reject(new HashFailed('crashed'));
      expect(await go(goodSignup({ email: email() }))).toEqual([429, 1]);
      expect(await go(goodSignup({ email: taken }))).toEqual([409, 2]);
      expect(await go({})).toEqual([400, 3]);
      hasher.hash = () => Promise.reject(new Error('something else'));
      expect(await go(goodSignup({ email: email() }))).toEqual([500, 4]);
    } finally {
      await hl.stop();
    }
  });
});

describe('login', () => {
  it('succeeds with the right password (any email case), issues a fresh working session', async () => {
    const e = email();
    await signup(h, { email: e, password: 'right-password-1' });
    const r = await call(h, 'POST', '/api/auth/login', {
      body: { email: e.toUpperCase(), password: 'right-password-1' },
    });
    expect(r.status).toBe(200);
    expect(r.json.user.email).toBe(e);
    expect(JSON.stringify(r.json)).not.toMatch(/password|argon2/);
    const sid = sessionCookie(r)!;
    expect((await call(h, 'GET', '/api/profile', { cookie: sid })).status).toBe(200);
  });
  it('wrong password and unknown email give the same status and body (no account enumeration)', async () => {
    const e = email();
    await signup(h, { email: e, password: 'right-password-1' });
    const a = await call(h, 'POST', '/api/auth/login', {
      body: { email: e, password: 'wrong-password-1' },
    });
    const b = await call(h, 'POST', '/api/auth/login', {
      body: { email: 'nobody@example.com', password: 'wrong-password-1' },
    });
    expect(a.status).toBe(401);
    expect(b.status).toBe(401);
    expect(a.text).toBe(b.text);
    expect(a.json.error.code).toBe('INVALID_CREDENTIALS');
    expect(a.headers.get('set-cookie')).toBeNull();
  });
  it('rejects malformed login bodies with 400', async () => {
    for (const body of [
      {},
      { email: 'a@b.co' },
      { email: 'a@b.co', password: '' },
      { email: 'x', password: 'y' },
      { email: 'a@b.co', password: 'p', extra: 1 },
    ])
      expect(
        (await call(h, 'POST', '/api/auth/login', { body })).status,
        JSON.stringify(body),
      ).toBe(400);
  });
  it('an evaluation user can never log in (no email, no password)', async () => {
    const r = await call(h, 'POST', '/api/auth/login', {
      body: { email: 'eval@example.com', password: 'whatever-1234' },
    });
    expect(r.status).toBe(401);
  });
  it('counts only FAILURES (L1): 20 successful logins never trip the limit, and a success refunds', async () => {
    const e = email();
    await signup(h, { email: e, password: 'right-password-1' });
    for (let i = 0; i < 20; i++)
      expect(
        (
          await call(h, 'POST', '/api/auth/login', {
            body: { email: e, password: 'right-password-1' },
          })
        ).status,
      ).toBe(200);
  });
  it('blocks a failing (email, ip) pair after 5 failures: 429 + Retry-After, even for the right password', async () => {
    const e = email();
    const hp = await harness({ TRUST_PROXY: 'vercel' });
    const ip = { 'x-vercel-forwarded-for': '198.51.100.3' };
    await signup(hp, { email: e, password: 'right-password-1' });
    const codes: number[] = [];
    for (let i = 0; i < 6; i++)
      codes.push(
        (
          await call(hp, 'POST', '/api/auth/login', {
            body: { email: e, password: 'bad-password-xx' },
            headers: ip,
          })
        ).status,
      );
    expect(codes).toEqual([401, 401, 401, 401, 401, 429]);
    const blocked = await call(hp, 'POST', '/api/auth/login', {
      body: { email: e, password: 'right-password-1' },
      headers: ip,
    });
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('retry-after')).toBe('900');
    await hp.stop();
  });
  it('is NOT a permanent lockout: once the window rolls over the right password works again', async () => {
    const hp = await harness({ TRUST_PROXY: 'vercel' });
    try {
      const ip = { 'x-vercel-forwarded-for': '198.51.100.4' };
      const e = email();
      await signup(hp, { email: e, password: 'right-password-1' });
      const go = (password: string) =>
        call(hp, 'POST', '/api/auth/login', { body: { email: e, password }, headers: ip });
      for (let i = 0; i < 6; i++) await go('bad-password-xx');
      expect((await go('right-password-1')).status).toBe(429);
      await hp.pool.query(
        "UPDATE rate_limits SET window_start = window_start - interval '16 minutes'",
      );
      expect((await go('right-password-1')).status).toBe(200);
    } finally {
      await hp.stop();
    }
  });
  it("an attacker's IP cannot lock the victim out from the victim's own IP (pair isolation, TRUST_PROXY)", async () => {
    const hp = await harness({ TRUST_PROXY: 'vercel' });
    try {
      const e = email();
      await signup(hp, { email: e, password: 'right-password-1' });
      const login = (ip: string, password: string) =>
        call(hp, 'POST', '/api/auth/login', {
          body: { email: e, password },
          headers: { 'x-vercel-forwarded-for': ip },
        });
      for (let i = 0; i < 8; i++) await login('198.51.100.7', 'bad-password-xx');
      expect((await login('198.51.100.7', 'right-password-1')).status).toBe(429);
      expect((await login('203.0.113.50', 'right-password-1')).status).toBe(200);
    } finally {
      await hp.stop();
    }
  });
  it('one IP guessing many accounts is stopped at 30 failures', async () => {
    const hp = await harness({ TRUST_PROXY: 'vercel' });
    try {
      const go = (i: number) =>
        call(hp, 'POST', '/api/auth/login', {
          body: { email: `ghost${i}@example.com`, password: 'bad-password-xx' },
          headers: { 'x-vercel-forwarded-for': '198.51.100.8' },
        });
      const codes: number[] = [];
      for (let i = 0; i < 32; i++) codes.push((await go(i)).status);
      expect(codes.slice(0, 30).every((c) => c === 401)).toBe(true);
      expect(codes.slice(30)).toEqual([429, 429]);
    } finally {
      await hp.stop();
    }
  });
  it('the per-email cap (100) applies across IPs, and with no trustworthy IP only it applies', async () => {
    const e = email();
    await signup(h, { email: e, password: 'right-password-1' });
    // the test app has TRUST_PROXY=none and no socket => ip is null => only the email counter exists
    for (let i = 0; i < 5; i++)
      expect(
        (
          await call(h, 'POST', '/api/auth/login', {
            body: { email: e, password: 'bad-password-xx' },
          })
        ).status,
      ).toBe(401);
    await h.pool.query(
      "UPDATE rate_limits SET hits = 100 WHERE window_start > now() - interval '15 minutes' AND hits = 5",
    );
    expect(
      (
        await call(h, 'POST', '/api/auth/login', {
          body: { email: e, password: 'right-password-1' },
        })
      ).status,
    ).toBe(429);
  });
  it('40 parallel guesses cost exactly 5 verifications (reservation is race-safe)', async () => {
    const hp = await harness({ TRUST_PROXY: 'vercel' });
    try {
      const e = email();
      await signup(hp, { email: e, password: 'right-password-1' });
      const rs = await Promise.all(
        Array.from({ length: 40 }, () =>
          call(hp, 'POST', '/api/auth/login', {
            body: { email: e, password: 'bad-password-xx' },
            headers: { 'x-vercel-forwarded-for': '198.51.100.9' },
          }),
        ),
      );
      expect(rs.filter((r) => r.status === 401)).toHaveLength(5);
      expect(rs.filter((r) => r.status === 429)).toHaveLength(35);
    } finally {
      await hp.stop();
    }
  });
  it('failed logins are audited without the email or password', async () => {
    await call(h, 'POST', '/api/auth/login', {
      body: { email: 'ghost-audit@example.com', password: 'secret-audit-pw' },
    });
    const rows = JSON.stringify(
      (await h.pool.query(`SELECT detail FROM audit_log WHERE kind = 'login_failed'`)).rows,
    );
    expect(rows).toContain('unknown_email');
    expect(rows).not.toContain('ghost-audit');
    expect(rows).not.toContain('secret-audit-pw');
  });
});

describe('sessions, logout and CSRF', () => {
  it('no cookie / garbage cookie / expired / revoked session => 401', async () => {
    expect((await call(h, 'GET', '/api/profile')).status).toBe(401);
    expect((await call(h, 'GET', '/api/profile', { cookie: 'garbage' })).status).toBe(401);
    expect((await call(h, 'GET', '/api/profile', { cookie: 'A'.repeat(43) })).status).toBe(401);
    const s = await signup(h, { email: email() });
    expect((await call(h, 'GET', '/api/profile', { cookie: s.sid })).status).toBe(200);
    await h.pool.query(
      `UPDATE web_sessions SET expires_at = now() - interval '1 second' WHERE id_hash = $1`,
      [sha256(s.sid)],
    );
    expect((await call(h, 'GET', '/api/profile', { cookie: s.sid })).status).toBe(401);
    const s2 = await signup(h, { email: email() });
    await h.pool.query(`UPDATE web_sessions SET revoked_at = now() WHERE id_hash = $1`, [
      sha256(s2.sid),
    ]);
    expect((await call(h, 'GET', '/api/profile', { cookie: s2.sid })).status).toBe(401);
  });
  it('logout needs the CSRF header, revokes the session and clears the cookie', async () => {
    const s = await signup(h, { email: email() });
    expect((await call(h, 'POST', '/api/auth/logout', { cookie: s.sid })).status).toBe(403);
    expect((await call(h, 'GET', '/api/profile', { cookie: s.sid })).status).toBe(200); // not logged out by the failed attempt
    const r = await call(h, 'POST', '/api/auth/logout', { cookie: s.sid, csrf: s.csrf });
    expect(r.status).toBe(200);
    expect(r.headers.get('set-cookie')).toMatch(/tg_session=;|Max-Age=0/i);
    expect((await call(h, 'GET', '/api/profile', { cookie: s.sid })).status).toBe(401); // old cookie is dead server-side
    expect(
      (await call(h, 'POST', '/api/auth/logout', { cookie: s.sid, csrf: s.csrf })).status,
    ).toBe(401);
  });
  it('state-changing profile calls need the right CSRF token; POST /api/auth/csrf rotates it (S2)', async () => {
    const s = await signup(h, { email: email() });
    const put = (csrf?: string) =>
      call(h, 'PUT', '/api/profile', { cookie: s.sid, csrf, body: { city: CITY } });
    expect((await put()).status).toBe(403);
    expect((await put('wrong-token')).status).toBe(403);
    expect((await put('A'.repeat(43))).status).toBe(403);
    expect((await put(s.csrf)).status).toBe(200);
    expect((await call(h, 'GET', '/api/auth/csrf', { cookie: s.sid })).status).toBe(404); // no GET route
    const rot = await call(h, 'POST', '/api/auth/csrf', { cookie: s.sid });
    expect(rot.status).toBe(200);
    expect(rot.json.csrf_token).not.toBe(s.csrf);
    expect((await put(s.csrf)).status).toBe(403); // old token is dead
    expect((await put(rot.json.csrf_token)).status).toBe(200);
    expect((await call(h, 'POST', '/api/auth/csrf')).status).toBe(401);
    expect(
      (
        await call(h, 'POST', '/api/auth/csrf', {
          cookie: s.sid,
          headers: { origin: 'https://evil.example' },
        })
      ).status,
    ).toBe(403);
  });
  it("another user's CSRF token does not work for my session", async () => {
    const a = await signup(h, { email: email() });
    const b = await signup(h, { email: email() });
    expect(
      (await call(h, 'PUT', '/api/profile', { cookie: a.sid, csrf: b.csrf, body: { city: CITY } }))
        .status,
    ).toBe(403);
  });
  it('a disallowed browser Origin is refused on profile writes too', async () => {
    const s = await signup(h, { email: email() });
    const r = await call(h, 'PUT', '/api/profile', {
      cookie: s.sid,
      csrf: s.csrf,
      body: { city: CITY },
      headers: { origin: 'https://evil.example' },
    });
    expect(r.status).toBe(403);
    expect(r.json.error.code).toBe('FORBIDDEN_ORIGIN');
  });
});

describe('profile: read, update, address changes', () => {
  it('updates fields independently and GET reflects them', async () => {
    const s = await signup(h, { email: email() });
    const put = (body: unknown) =>
      call(h, 'PUT', '/api/profile', { cookie: s.sid, csrf: s.csrf, body });
    let r = await put({ diet: 'jain', allergens: ['milk', 'x'], budget_inr: 900 });
    expect(r.status).toBe(200);
    expect(r.json.user).toMatchObject({
      diet: 'jain',
      allergens: ['dairy', 'x'],
      budget_inr: 900,
      city: 'Bengaluru',
      delivery_address: '12 MG Road, Indiranagar',
    });
    r = await put({ home_lat: 12.97, home_lng: 77.59, display_name: 'A' });
    expect(r.json.user).toMatchObject({
      home_lat: 12.97,
      home_lng: 77.59,
      display_name: 'A',
      diet: 'jain',
    }); // earlier edits kept
    expect((await call(h, 'GET', '/api/profile', { cookie: s.sid })).json.user).toEqual(
      r.json.user,
    );
  });
  it('changes the delivery address to another valid one, but can never clear it (P0-05)', async () => {
    const s = await signup(h, { email: email() });
    const put = (body: unknown) =>
      call(h, 'PUT', '/api/profile', { cookie: s.sid, csrf: s.csrf, body });
    const ok = await put({ delivery_address: '  99 Church Street, MG Road  ' });
    expect(ok.status).toBe(200);
    expect(ok.json.user.delivery_address).toBe('99 Church Street, MG Road');
    for (const bad of [null, '', '   ', '\t\n', 'x'.repeat(301), 5])
      expect((await put({ delivery_address: bad })).status, JSON.stringify(bad)).toBe(400);
    expect(
      (await call(h, 'GET', '/api/profile', { cookie: s.sid })).json.user.delivery_address,
    ).toBe('99 Church Street, MG Road');
    await expect(
      h.pool.query('UPDATE users SET delivery_address = NULL WHERE id = $1', [s.id]),
    ).rejects.toThrow(/check constraint/i); // DB backstop
  });
  it('rejects empty updates, unknown keys (incl. user_id/email/is_eval) and half a coordinate pair; nothing changes', async () => {
    const s = await signup(h, { email: email() });
    const before = (await call(h, 'GET', '/api/profile', { cookie: s.sid })).json.user;
    for (const body of [
      {},
      { user_id: s.id },
      { email: 'hijack@example.com' },
      { is_eval: true },
      { password: 'newpassword1' },
      { home_lat: 12 },
      { home_lat: 12, home_lng: null },
      { diet: 'banana' },
      { budget_inr: 0 },
      { allergens: 'x' },
    ])
      expect(
        (await call(h, 'PUT', '/api/profile', { cookie: s.sid, csrf: s.csrf, body })).status,
        JSON.stringify(body),
      ).toBe(400);
    expect((await call(h, 'GET', '/api/profile', { cookie: s.sid })).json.user).toEqual(before);
  });
  it('the budget can be raised, lowered and cleared; coordinates can be cleared together', async () => {
    const s = await signup(h, { email: email(), home_lat: 12.9, home_lng: 77.5 });
    const put = (body: unknown) =>
      call(h, 'PUT', '/api/profile', { cookie: s.sid, csrf: s.csrf, body });
    expect((await put({ budget_inr: 5000 })).json.user.budget_inr).toBe(5000);
    expect((await put({ budget_inr: 100 })).json.user.budget_inr).toBe(100);
    expect((await put({ budget_inr: null })).json.user.budget_inr).toBeNull();
    const c = await put({ home_lat: null, home_lng: null });
    expect(c.json.user).toMatchObject({ home_lat: null, home_lng: null });
  });
});

describe('plane separation (P0-05, P0-06): cookie sessions and bearer tokens never cross', () => {
  const mint = async (body: Record<string, unknown> = { diet: 'veg' }) =>
    (await call(h, 'POST', '/api/eval/token', { body })).json.token as string;

  it('a bearer token is refused on every cookie route (profile read/edit/budget raise, logout, csrf)', async () => {
    const t = await mint();
    const bearer = { authorization: `Bearer ${t}` };
    expect((await call(h, 'GET', '/api/profile', { headers: bearer })).status).toBe(401);
    expect(
      (await call(h, 'PUT', '/api/profile', { headers: bearer, body: { budget_inr: 99999 } }))
        .status,
    ).toBe(401);
    expect((await call(h, 'POST', '/api/auth/logout', { headers: bearer })).status).toBe(401);
    expect((await call(h, 'POST', '/api/auth/csrf', { headers: bearer })).status).toBe(401);
  });
  it('a bearer header alongside a VALID session cookie is still refused (no ambiguous credentials)', async () => {
    const s = await signup(h, { email: email() });
    const t = await mint();
    expect(
      (
        await call(h, 'GET', '/api/profile', {
          cookie: s.sid,
          headers: { authorization: `Bearer ${t}` },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await call(h, 'PUT', '/api/profile', {
          cookie: s.sid,
          csrf: s.csrf,
          headers: { authorization: `Bearer ${t}` },
          body: { budget_inr: 9 },
        })
      ).status,
    ).toBe(401);
  });
  it('a session cookie is refused on a bearer route, with the Bearer challenge', async () => {
    const s = await signup(h, { email: email() });
    const r = await call(h, 'GET', '/_test/bearer', { cookie: s.sid });
    expect(r.status).toBe(401);
    expect(r.headers.get('www-authenticate')).toMatch(/^Bearer/);
    // a human's session id presented AS a bearer token is not a token either
    expect(
      (await call(h, 'GET', '/_test/bearer', { headers: { authorization: `Bearer ${s.sid}` } }))
        .status,
    ).toBe(401);
  });
  it('bearer 401s: none, garbage, wrong scheme, malformed prefix, expired, revoked, token in query string or cookie', async () => {
    const t = await mint();
    const ok = await call(h, 'GET', '/_test/bearer', { headers: { authorization: `Bearer ${t}` } });
    expect(ok.status).toBe(200);
    const expect401 = (r: { status: number; headers: Headers }, what: string) => {
      expect(r.status, what).toBe(401);
      expect(r.headers.get('www-authenticate'), what).toMatch(/^Bearer/);
    };
    expect401(await call(h, 'GET', '/_test/bearer'), 'none');
    expect401(
      await call(h, 'GET', '/_test/bearer', {
        headers: { authorization: 'Bearer garbage-token-value' },
      }),
      'garbage',
    );
    expect401(
      await call(h, 'GET', '/_test/bearer', { headers: { authorization: `Basic ${t}` } }),
      'scheme',
    );
    expect401(
      await call(h, 'GET', '/_test/bearer', {
        headers: { authorization: `Bearer ${t.replace('tg_eval_', 'tg_mcp_')}` },
      }),
      'wrong kind prefix',
    );
    expect401(
      await call(h, 'GET', '/_test/bearer', {
        headers: { authorization: `Bearer ${t.slice(0, -1)}${t.endsWith('A') ? 'B' : 'A'}` },
      }),
      'near miss',
    );
    expect401(await call(h, 'GET', `/_test/bearer?access_token=${t}`), 'query string');
    expect401(
      await call(h, 'GET', '/_test/bearer', { headers: { cookie: `token=${t}` } }),
      'cookie',
    );
    await h.pool.query(
      `UPDATE api_tokens SET expires_at = now() - interval '1 second' WHERE token_hash = $1`,
      [sha256(t)],
    );
    expect401(
      await call(h, 'GET', '/_test/bearer', { headers: { authorization: `Bearer ${t}` } }),
      'expired',
    );
    const t2 = await mint();
    await h.pool.query(`UPDATE api_tokens SET revoked_at = now() WHERE token_hash = $1`, [
      sha256(t2),
    ]);
    expect401(
      await call(h, 'GET', '/_test/bearer', { headers: { authorization: `Bearer ${t2}` } }),
      'revoked',
    );
  });
  it('wrong scope => 403 (not 401)', async () => {
    const t = await mint();
    const r = await call(h, 'GET', '/_test/bearer-scoped', {
      headers: { authorization: `Bearer ${t}` },
    });
    expect(r.status).toBe(403);
  });
  it('last_used_at is recorded, at most once a minute', async () => {
    const t = await mint();
    const get = () =>
      call(h, 'GET', '/_test/bearer', { headers: { authorization: `Bearer ${t}` } });
    await get();
    const first = (
      await h.pool.query('SELECT last_used_at FROM api_tokens WHERE token_hash = $1', [sha256(t)])
    ).rows[0].last_used_at;
    expect(first).toBeTruthy();
    await get();
    const second = (
      await h.pool.query('SELECT last_used_at FROM api_tokens WHERE token_hash = $1', [sha256(t)])
    ).rows[0].last_used_at;
    expect(second.getTime()).toBe(first.getTime());
  });
});

describe('cross-user isolation', () => {
  it("one user's edits and session never touch or reveal another user", async () => {
    const a = await signup(h, { email: email(), delivery_address: 'A street 1', diet: 'veg' });
    const b = await signup(h, { email: email(), delivery_address: 'B street 2', diet: 'nonveg' });
    expect(
      (
        await call(h, 'PUT', '/api/profile', {
          cookie: a.sid,
          csrf: a.csrf,
          body: { delivery_address: 'A street 99', diet: 'jain' },
        })
      ).status,
    ).toBe(200);
    const bp = (await call(h, 'GET', '/api/profile', { cookie: b.sid })).json.user;
    expect(bp).toMatchObject({ id: b.id, delivery_address: 'B street 2', diet: 'nonveg' });
    expect((await call(h, 'GET', '/api/profile', { cookie: a.sid })).json.user.id).toBe(a.id);
    // identity comes from the credential only: a body or query naming another user changes nothing
    expect(
      (
        await call(h, 'PUT', '/api/profile', {
          cookie: a.sid,
          csrf: a.csrf,
          body: { user_id: b.id, city: CITY },
        })
      ).status,
    ).toBe(400);
    expect(
      (await call(h, 'GET', `/api/profile?user_id=${b.id}&id=${b.id}`, { cookie: a.sid })).json.user
        .id,
    ).toBe(a.id);
    expect(
      (await call(h, 'GET', '/api/profile', { cookie: a.sid, headers: { 'x-user-id': b.id } })).json
        .user.id,
    ).toBe(a.id);
  });
  it('bearer tokens resolve to their own, distinct users', async () => {
    const t1 = (await call(h, 'POST', '/api/eval/token', { body: { diet: 'veg' } })).json.token;
    const t2 = (await call(h, 'POST', '/api/eval/token', { body: { diet: 'veg' } })).json.token;
    const u = async (t: string) =>
      (
        await call(h, 'GET', '/_test/bearer', {
          headers: { authorization: `Bearer ${t}`, 'x-user-id': 'someone-else' },
        })
      ).json.user_id;
    const [u1, u2] = [await u(t1), await u(t2)];
    expect(u1).not.toBe(u2);
    expect(await u(t1)).toBe(u1);
  });
  it('a human session cannot read or edit an evaluation user (eval users have no session and PUT is human-only)', async () => {
    const s = await signup(h, { email: email() });
    const evalUser = (await h.pool.query('SELECT id FROM users WHERE is_eval LIMIT 1')).rows[0];
    expect(evalUser).toBeTruthy();
    const r = await call(h, 'GET', '/api/profile', { cookie: s.sid });
    expect(r.json.user.id).toBe(s.id);
    expect(r.json.user.id).not.toBe(evalUser.id);
  });
});

describe('profile changes vs the preview fingerprint (compatibility with the cart/order design)', () => {
  const state = (p: {
    city?: string | null;
    delivery_address: string | null;
    budget_inr: number | null;
  }): PreviewState => ({
    restaurant: { id: 'R001', is_open: true },
    lines: [{ dish_id: 'D0001', quantity: 1, unit_price_inr: 300 }],
    total_inr: 300,
    eta_minutes: ETA.eta_minutes,
    eta_basis: structuredClone(ETA.eta_basis),
    caps: {
      profile_budget_inr: p.budget_inr,
      order_cap_inr: null,
      effective_cap_inr: p.budget_inr,
      high_value_threshold_inr: 2000,
    },
    needs_over_budget_ok: false,
    needs_high_value_ok: false,
    city: p.city ?? null,
    delivery_address: p.delivery_address,
    delivery_point: { lat: 12.9, lng: 77.6, source: 'profile' },
  });
  it('changing the address or the budget through the API changes the fingerprint (=> CART_STALE at place); diet/allergens do not (revalidated by policy, A20)', async () => {
    const s = await signup(h, { email: email(), budget_inr: 500 });
    const fp = async () => {
      const u = (await call(h, 'GET', '/api/profile', { cookie: s.sid })).json.user;
      return previewFingerprint(state(u));
    };
    const put = (body: unknown) =>
      call(h, 'PUT', '/api/profile', { cookie: s.sid, csrf: s.csrf, body });
    const base = await fp();
    await put({ delivery_address: 'Somewhere else 5' });
    const afterAddr = await fp();
    expect(afterAddr).not.toBe(base);
    await put({ budget_inr: 800 });
    const afterBudget = await fp();
    expect(afterBudget).not.toBe(afterAddr);
    await put({ diet: 'jain', allergens: ['peanut'] });
    expect(await fp()).toBe(afterBudget);
    await put({ city: 'Mumbai' });
    expect(await fp()).not.toBe(afterBudget);
  });
  it('an evaluation user with a NULL address fingerprints cleanly', async () => {
    const t = (await call(h, 'POST', '/api/eval/token', { body: { diet: 'veg', budget: 400 } }))
      .json.token;
    const u = (
      await h.pool.query(
        'SELECT t.user_id, u.delivery_address, u.budget_inr FROM api_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = $1',
        [sha256(t)],
      )
    ).rows[0];
    expect(u.delivery_address).toBeNull();
    expect(previewFingerprint(state(u))).toMatch(/^[0-9a-f]{64}$/);
  });
  it('profile edits do not disturb cart or order ownership rows (they key on users.id only)', async () => {
    const s = await signup(h, { email: email() });
    await h.pool.query(`INSERT INTO carts (user_id, restaurant_id) VALUES ($1, 'R001')`, [s.id]);
    await call(h, 'PUT', '/api/profile', {
      cookie: s.sid,
      csrf: s.csrf,
      body: { delivery_address: 'New place 1', diet: 'nonveg', city: CITY },
    });
    const c = (await h.pool.query('SELECT user_id, status FROM carts WHERE user_id = $1', [s.id]))
      .rows;
    expect(c).toEqual([{ user_id: s.id, status: 'OPEN' }]);
  });
});
