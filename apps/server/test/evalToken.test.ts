/** T06: POST /api/eval/token contract (P0-01, P0-02), cap + GC, token storage, and no secrets in logs. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { sha256 } from '../src/auth/crypto.ts';
import { call, goodSignup, harness, sessionCookie, stopServer, type Harness } from './helpers.ts';

let h: Harness;
beforeAll(async () => {
  h = await harness();
}, 180_000);
afterAll(async () => {
  await h?.stop();
  await stopServer();
});

const mint = (body: unknown, headers: Record<string, string> = {}) =>
  call(h, 'POST', '/api/eval/token', { body, headers });
const userOf = async (token: string) =>
  (
    await h.pool.query(
      `SELECT u.* FROM users u JOIN api_tokens t ON t.user_id = u.id WHERE t.token_hash = $1`,
      [sha256(token)],
    )
  ).rows[0];

describe('exact contract (P0-01)', () => {
  it.each(['veg', 'jain', 'eggetarian', 'nonveg'])(
    'diet %s => 200 and a body of exactly {"token": ...}',
    async (diet) => {
      const r = await mint({ diet, allergens: ['peanut'], city: 'Bengaluru', budget: 500 });
      expect(r.status).toBe(200);
      expect(r.headers.get('content-type')).toMatch(/^application\/json/);
      expect(Object.keys(r.json)).toEqual(['token']); // no extra keys
      expect(r.text).toMatch(/^\{"token":"tg_eval_[A-Za-z0-9_-]{43}"\}$/);
      expect(r.headers.get('set-cookie')).toBeNull();
      const u = await userOf(r.json.token);
      expect(u).toMatchObject({
        is_eval: true,
        diet,
        allergens: ['peanut'],
        city: 'Bengaluru',
        budget_inr: 500,
        email: null,
        password_hash: null,
        delivery_address: null,
      });
    },
  );

  it('the token works as a bearer credential for its own user, and the profile reflects budget and diet', async () => {
    const r = await mint({ diet: 'jain', budget: 700, allergens: [], city: 'Bengaluru' });
    const who = await call(h, 'GET', '/_test/bearer', {
      headers: { authorization: `Bearer ${r.json.token}` },
    });
    expect(who.status).toBe(200);
    const u = await userOf(r.json.token);
    expect(who.json.user_id).toBe(u.id);
    expect(u).toMatchObject({ diet: 'jain', budget_inr: 700 });
  });

  it('every call creates a FRESH user and token, even for an identical request', async () => {
    const body = { diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 };
    const a = await mint(body);
    const b = await mint(body);
    expect(a.json.token).not.toBe(b.json.token);
    expect((await userOf(a.json.token)).id).not.toBe((await userOf(b.json.token)).id);
  });

  it('stores only the SHA-256 of the token; the raw token is found nowhere in the database', async () => {
    const r = await mint({ diet: 'veg' });
    const t: string = r.json.token;
    const row = (
      await h.pool.query(
        'SELECT token_hash, kind, scopes, expires_at, revoked_at, user_id FROM api_tokens WHERE token_hash = $1',
        [sha256(t)],
      )
    ).rows[0];
    expect(row.token_hash.equals(sha256(t))).toBe(true);
    expect(row.kind).toBe('eval');
    expect(row.scopes).toEqual(['mcp:tools']);
    expect(row.revoked_at).toBeNull();
    // TTL = 72 h (A8)
    const hours = (
      await h.pool.query(
        `SELECT extract(epoch FROM (expires_at - now()))/3600 AS h FROM api_tokens WHERE token_hash = $1`,
        [sha256(t)],
      )
    ).rows[0].h;
    expect(Number(hours)).toBeGreaterThan(71.9);
    expect(Number(hours)).toBeLessThanOrEqual(72);
    for (const table of ['users', 'api_tokens', 'audit_log', 'rate_limits', 'web_sessions']) {
      const dump = JSON.stringify((await h.pool.query(`SELECT * FROM ${table}`)).rows);
      expect(dump, table).not.toContain(t);
      expect(dump, table).not.toContain(t.slice(8)); // the random part
    }
    const audit = (
      await h.pool.query(
        `SELECT kind, user_id, detail FROM audit_log WHERE kind = 'token_minted' AND user_id = $1`,
        [row.user_id],
      )
    ).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0].detail).toEqual({ kind: 'eval' });
  });
});

describe('lenient input (P0-02)', () => {
  it('diet aliases and case are accepted and normalised', async () => {
    const cases: [unknown, string][] = [
      ['Vegetarian', 'veg'],
      ['VEG', 'veg'],
      [' veg ', 'veg'],
      ['non-veg', 'nonveg'],
      ['Non_Vegetarian', 'nonveg'],
      ['egg', 'eggetarian'],
      ['Eggetarian', 'eggetarian'],
      ['any', 'any'],
    ];
    for (const [diet, want] of cases) {
      const r = await mint({ diet, allergens: [], city: 'bengaluru' });
      expect(r.status, String(diet)).toBe(200);
      expect((await userOf(r.json.token)).diet).toBe(want);
    }
  });
  it('city is case-normalised to the dataset; unknown cities are accepted as given', async () => {
    const a = await mint({ diet: 'veg', city: 'bengaluru' });
    expect((await userOf(a.json.token)).city).toBe('Bengaluru');
    const b = await mint({ diet: 'veg', city: 'Atlantis' });
    expect(b.status).toBe(200);
    expect((await userOf(b.json.token)).city).toBe('Atlantis');
    const c = await mint({ diet: 'veg', city: '   ' }); // blank = omitted
    expect(c.status).toBe(200);
    expect((await userOf(c.json.token)).city).toBeNull();
    const d = await mint({ diet: 'veg', city: 'München 🌆' });
    expect((await userOf(d.json.token)).city).toBe('München 🌆');
  });
  it('invalid or missing diet => 400 (never defaulted to a more permissive diet)', async () => {
    for (const diet of ['banana', '', 'vegan', 3, null, true, [], {}, undefined]) {
      const r = await mint({ diet, allergens: [], city: 'Bengaluru' });
      expect(r.status, JSON.stringify(diet)).toBe(400);
      expect(r.json.error.code).toBe('VALIDATION');
    }
    expect((await mint({})).status).toBe(400);
  });
  it('arbitrary allergen strings are accepted: aliases normalised, unknown kept, never a 500', async () => {
    const r = await mint({
      diet: 'veg',
      allergens: [
        'sesame',
        'x',
        'Peanuts',
        'tree nuts',
        '  ',
        'ünï-cødé',
        "'; DROP TABLE users;--",
      ],
    });
    expect(r.status).toBe(200);
    expect((await userOf(r.json.token)).allergens).toEqual([
      'sesame',
      'x',
      'peanut',
      'tree_nuts',
      'ünï_cødé',
      "';_drop_table_users;_",
    ]);
    expect((await mint({ diet: 'veg', allergens: null })).status).toBe(200);
    expect((await userOf((await mint({ diet: 'veg' })).json.token)).allergens).toEqual([]);
    for (const bad of [
      'peanut',
      5,
      [1],
      ['a'.repeat(101)],
      Array.from({ length: 51 }, (_, i) => `a${i}`),
    ])
      expect(
        (await mint({ diet: 'veg', allergens: bad })).status,
        JSON.stringify(bad).slice(0, 40),
      ).toBe(400);
  });
  it('budget: optional positive integer (number or digit string); anything else is a 400', async () => {
    expect((await userOf((await mint({ diet: 'veg' })).json.token)).budget_inr).toBeNull();
    expect(
      (await userOf((await mint({ diet: 'veg', budget: null })).json.token)).budget_inr,
    ).toBeNull();
    expect((await userOf((await mint({ diet: 'veg', budget: '650' })).json.token)).budget_inr).toBe(
      650,
    );
    for (const budget of [0, -1, 1.5, 'abc', '1e3', '0', '-5', {}, [], true, 1e12])
      expect((await mint({ diet: 'veg', budget })).status, JSON.stringify(budget)).toBe(400);
  });
  it('optional address is stored as delivery_address; omitted/null => NULL; blank or >300 => 400', async () => {
    const a = await mint({ diet: 'veg', address: '12 MG Road' });
    expect(a.status).toBe(200);
    expect((await userOf(a.json.token)).delivery_address).toBe('12 MG Road');
    expect(
      (await userOf((await mint({ diet: 'veg', address: null })).json.token)).delivery_address,
    ).toBeNull();
    expect((await userOf((await mint({ diet: 'veg' })).json.token)).delivery_address).toBeNull();
    for (const address of ['', '   ', '\n\t', 'x'.repeat(301), 5, ['a']])
      expect((await mint({ diet: 'veg', address })).status, JSON.stringify(address)).toBe(400);
  });
  it('unknown request keys are ignored, never acted on (an evaluator cannot choose the user)', async () => {
    const r = await mint({
      diet: 'veg',
      user_id: '00000000-0000-0000-0000-000000000000',
      is_eval: false,
      email: 'x@y.co',
      password: 'hunter2hunter2',
      delivery_address: 'sneaky',
      extra: { a: 1 },
    });
    expect(r.status).toBe(200);
    expect(Object.keys(r.json)).toEqual(['token']);
    expect(await userOf(r.json.token)).toMatchObject({
      is_eval: true,
      email: null,
      password_hash: null,
      delivery_address: null,
    });
  });
});

describe('never a 5xx for bad requests', () => {
  const bodies = [
    '',
    '{',
    '{"diet":',
    'null',
    '[]',
    '"veg"',
    '42',
    'true',
    '{"diet":"veg"',
    '\u0000',
    '{"diet":"veg","allergens":' + '['.repeat(500) + '}',
    JSON.stringify({ diet: 'veg', allergens: ['a'.repeat(5000)] }),
    JSON.stringify({ diet: 'x'.repeat(100000) }),
  ];
  it.each(bodies.map((b, i) => [i, b] as const))('malformed body #%i', async (_i, raw) => {
    const r = await call(h, 'POST', '/api/eval/token', { raw });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(r.status).toBeLessThan(500);
    expect(r.json?.error?.code).toBeTruthy();
  });
  it('wrong content type => 415; GET/PUT/DELETE => 404/405-class (never 5xx)', async () => {
    expect(
      (
        await call(h, 'POST', '/api/eval/token', {
          raw: '{"diet":"veg"}',
          headers: { 'content-type': 'text/plain' },
        })
      ).status,
    ).toBe(415);
    for (const m of ['GET', 'PUT', 'DELETE', 'PATCH'])
      expect((await call(h, m, '/api/eval/token')).status, m).toBeLessThan(500);
  });
  it('an oversize body is 413', async () => {
    expect(
      (
        await call(h, 'POST', '/api/eval/token', {
          raw: JSON.stringify({ diet: 'veg', pad: 'x'.repeat(20_000) }),
        })
      ).status,
    ).toBe(413);
  });
});

describe('no per-IP rate limit (D10)', () => {
  it('60 requests from one IP are all served, and nothing is written to rate_limits for them', async () => {
    const before = (await h.pool.query('SELECT count(*)::int n FROM rate_limits')).rows[0].n;
    const rs = await Promise.all(
      Array.from({ length: 60 }, () =>
        mint({ diet: 'veg' }, { 'x-forwarded-for': '198.51.100.7' }),
      ),
    );
    expect(rs.every((r) => r.status === 200)).toBe(true);
    expect(new Set(rs.map((r) => r.json.token)).size).toBe(60);
    expect((await h.pool.query('SELECT count(*)::int n FROM rate_limits')).rows[0].n).toBe(before);
  });
});

describe('eval-user cap and garbage collection (A28)', () => {
  it('refuses with 503 + Retry-After at the cap; exactly `cap` of 20 concurrent mints succeed', async () => {
    const hc = await harness({ EVAL_USER_CAP: '5' });
    try {
      const rs = await Promise.all(
        Array.from({ length: 20 }, () =>
          call(hc, 'POST', '/api/eval/token', { body: { diet: 'veg' } }),
        ),
      );
      expect(rs.filter((r) => r.status === 200)).toHaveLength(5);
      const refused = rs.filter((r) => r.status === 503);
      expect(refused).toHaveLength(15);
      expect(refused[0]!.headers.get('retry-after')).toBe('60');
      expect(refused[0]!.json.error.code).toBe('EVAL_CAPACITY');
      expect(
        (await hc.pool.query('SELECT count(*)::int n FROM users WHERE is_eval')).rows[0].n,
      ).toBe(5); // refused calls created nothing
    } finally {
      await hc.stop();
    }
  });
  it('expired eval users are garbage-collected, which frees capacity; users with orders are kept', async () => {
    const hc = await harness({ EVAL_USER_CAP: '3' });
    try {
      const tokens: string[] = [];
      for (let i = 0; i < 3; i++)
        tokens.push(
          (await call(hc, 'POST', '/api/eval/token', { body: { diet: 'veg' } })).json.token,
        );
      expect((await call(hc, 'POST', '/api/eval/token', { body: { diet: 'veg' } })).status).toBe(
        503,
      );
      // expire two tokens; give the first user an order so it must survive GC
      await hc.pool.query(
        `UPDATE api_tokens SET expires_at = now() - interval '1 hour' WHERE token_hash = ANY($1)`,
        [tokens.slice(0, 2).map(sha256)],
      );
      const keep = (
        await hc.pool.query('SELECT user_id FROM api_tokens WHERE token_hash = $1', [
          sha256(tokens[0]!),
        ])
      ).rows[0].user_id;
      const cart = (
        await hc.pool.query(
          `INSERT INTO carts (user_id, status) VALUES ($1, 'ORDERED') RETURNING id`,
          [keep],
        )
      ).rows[0].id;
      const prev = (
        await hc.pool.query(
          `INSERT INTO order_previews (token_hash, user_id, cart_id, cart_version, fingerprint, snapshot, total_inr, status, consumed_at, expires_at)
         VALUES ($1, $2, $3, 1, $4, '{}', 100, 'CONSUMED', now(), now() + interval '5 minutes') RETURNING id`,
          [sha256('p'), keep, cart, sha256('f')],
        )
      ).rows[0].id;
      await hc.pool.query(
        `INSERT INTO orders (user_id, restaurant_id, preview_id, total_inr, eta_minutes, eta_basis) VALUES ($1, 'R001', $2, 100, 20, '{}')`,
        [keep, prev],
      );
      const r = await call(hc, 'POST', '/api/eval/token', { body: { diet: 'veg' } });
      expect(r.status).toBe(200); // a slot was freed
      const ids = (await hc.pool.query('SELECT id FROM users WHERE is_eval')).rows.map((x) => x.id);
      expect(ids).toContain(keep); // expired but has an order: retained
      expect(ids).toHaveLength(3); // 3 live + 1 expired-with-order... = kept(1) + live(1 old) + new(1)
      const gone = (
        await hc.pool.query('SELECT count(*)::int n FROM api_tokens WHERE token_hash = $1', [
          sha256(tokens[1]!),
        ])
      ).rows[0].n;
      expect(gone).toBe(0); // the expired order-less user (and its token) was collected
    } finally {
      await hc.stop();
    }
  });
  it('GC never touches human users or live eval users', async () => {
    const hc = await harness({ EVAL_USER_CAP: '2' });
    try {
      const human = await call(hc, 'POST', '/api/auth/signup', { body: goodSignup() });
      await hc.pool.query(`UPDATE users SET created_at = now() - interval '30 days'`);
      const live = (await call(hc, 'POST', '/api/eval/token', { body: { diet: 'veg' } })).json
        .token;
      for (let i = 0; i < 3; i++)
        await call(hc, 'POST', '/api/eval/token', { body: { diet: 'veg' } });
      expect(
        (await hc.pool.query('SELECT count(*)::int n FROM users WHERE NOT is_eval')).rows[0].n,
      ).toBe(1);
      expect(sessionCookie(human)).toBeTruthy();
      expect(
        (
          await hc.pool.query('SELECT count(*)::int n FROM api_tokens WHERE token_hash = $1', [
            sha256(live),
          ])
        ).rows[0].n,
      ).toBe(1);
    } finally {
      await hc.stop();
    }
  });
});

describe('secrets never reach the logs', () => {
  it('passwords, tokens, session ids, CSRF tokens, cookies and emails are absent from every log line', async () => {
    const hl = await harness();
    try {
      const PW = 'Sup3r-secret-passphrase-ZZ';
      const EMAIL = 'leakcheck@example.com';
      const su = await call(hl, 'POST', '/api/auth/signup', {
        body: goodSignup({ email: EMAIL, password: PW }),
      });
      const sid = sessionCookie(su)!;
      const csrf = su.json.csrf_token as string;
      await call(hl, 'POST', '/api/auth/login', { body: { email: EMAIL, password: PW } });
      await call(hl, 'POST', '/api/auth/login', {
        body: { email: EMAIL, password: 'WRONG-pass-phrase-QQ' },
      });
      await call(hl, 'PUT', '/api/profile', {
        cookie: sid,
        csrf,
        body: { diet: 'jain', delivery_address: 'Secret Lane 7' },
      });
      const tok = (
        await call(hl, 'POST', '/api/eval/token', {
          body: { diet: 'veg', address: 'Hidden Street 9' },
        })
      ).json.token as string;
      await call(hl, 'GET', `/_test/bearer?access_token=${tok}`, {
        headers: { authorization: `Bearer ${tok}` },
      });
      await call(hl, 'GET', `/api/profile?token=${tok}&sid=${sid}`, { cookie: sid });
      await call(hl, 'POST', '/api/auth/logout', { cookie: sid, csrf });
      await call(hl, 'POST', '/api/auth/signup', {
        raw: `{"email":"${EMAIL}","password":"${PW}",`,
      }); // malformed
      const all = hl.logs.join('\n');
      expect(hl.logs.length).toBeGreaterThan(5); // we really did log requests
      for (const secret of [
        PW,
        'WRONG-pass-phrase-QQ',
        tok,
        tok.slice(8),
        sid,
        csrf,
        EMAIL,
        'Secret Lane',
        'Hidden Street',
        'scrypt$',
      ])
        expect(all, `leaked: ${secret.slice(0, 12)}…`).not.toContain(secret);
      expect(all).not.toMatch(/authorization|cookie|set-cookie/i);
      // what IS logged: method, path without query, status
      expect(all).toContain('"path":"/api/eval/token"');
      expect(all).not.toContain('access_token');
    } finally {
      await hl.stop();
    }
  });
  it('an unexpected internal error logs only a message and returns a generic 500 body', async () => {
    const logs: string[] = [];
    const { default: pino } = await import('pino');
    const broken = new Proxy({} as never, {
      get: () => () => {
        throw new Error('connection to db at postgres://user:SECRETPW@host/db refused');
      },
    });
    const app = createApp({
      pool: broken,
      config: h.config,
      logger: pino({ level: 'debug' }, { write: (s: string) => void logs.push(s) }),
    });
    const res = await app.request('/api/eval/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"diet":"veg"}',
    });
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text).error.code).toBe('INTERNAL');
    expect(text).not.toContain('SECRETPW');
    expect(logs.join('')).toContain('unhandled error');
  });
  it('/healthz does not touch the database', async () => {
    const calls: string[] = [];
    const { default: pino } = await import('pino');
    const spy = new Proxy({} as never, {
      get: (_t, p) => {
        calls.push(String(p));
        throw new Error('DB touched');
      },
    });
    const app = createApp({ pool: spy, config: h.config, logger: pino({ level: 'silent' }) });
    expect((await app.request('/healthz')).status).toBe(200);
    expect(calls).toEqual([]);
  });
});
