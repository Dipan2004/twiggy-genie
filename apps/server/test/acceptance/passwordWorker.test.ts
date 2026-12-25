/**
 * Independent acceptance check of the password worker (F1). The owner's rule: a worker that crashes, hangs or is shut down never
 * signs anyone in and never says "wrong password". Everything goes through the real routes; the database decides who signed in.
 * The worker here is this file's own, so that a fault can also be permanent, or a thread that never yields.
 */
import { createHash, randomBytes, scryptSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import pino from 'pino';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.ts';
import { assertHasherWorks, createHasher, type Hasher } from '../../src/auth/hasher.ts';
import { call, goodSignup, harness, sessionCookie, stopServer, type Harness } from '../helpers.ts';

const TIMEOUT_MS = 5000;
const PASSWORD = 'correct horse battery';
const WRONG = 'wrong donkey battery';
const FAULTS = ['exit', 'throw', 'reject', 'hang', 'spin', 'refuse', 'garbage'] as const;
type Fault = (typeof FAULTS)[number];

const dir = mkdtempSync(join(tmpdir(), 'tg-f1-'));
/** Plays `fault` for the next `times` jobs of kind `op`, then hashes for real. The count is in a file: it outlives the worker. */
const WORKER = (state: string) => `
import { readFileSync, writeFileSync } from 'node:fs';
import { parentPort } from 'node:worker_threads';
const { hashPassword, verifyPassword } = await import(${JSON.stringify(new URL('../../src/auth/crypto.ts', import.meta.url).href)});
parentPort.on('message', async (job) => {
  const s = JSON.parse(readFileSync(${JSON.stringify(state)}, 'utf8'));
  if (s.times > 0 && s.op === job.op) {
    writeFileSync(${JSON.stringify(state)}, JSON.stringify({ ...s, times: s.times - 1 }));
    if (s.fault === 'exit') process.exit(1);
    if (s.fault === 'throw') throw new Error(job.password + ' ' + job.stored);
    if (s.fault === 'reject') return void Promise.reject(new Error(job.password + ' ' + job.stored));
    if (s.fault === 'hang') return;
    if (s.fault === 'spin') for (;;);
    if (s.fault === 'refuse') return parentPort.postMessage({ id: job.id, ok: false });
    if (s.fault === 'garbage') { parentPort.postMessage({ id: job.id + 1000, ok: true, value: true }); process.exit(0); }
  }
  const value = job.op === 'hash' ? await hashPassword(job.password) : await verifyPassword(job.password, job.stored);
  parentPort.postMessage({ id: job.id, ok: true, value });
});`;

let h: Harness;
let n = 0;
const hashers: Hasher[] = [];
const logs: string[] = [];
const logger = pino({ level: 'debug' }, { write: (s: string) => void logs.push(s) });
/** The app on the shared database, with a worker of its own that can be told to fail. */
function server(maxInFlight = 2, maxQueue = 8, timeoutMs = TIMEOUT_MS) {
  const state = join(dir, `state-${++n}.json`);
  const file = join(dir, `worker-${n}.mjs`);
  const set = (fault: Fault | 'none', op: 'hash' | 'verify' = 'verify', times = 1) =>
    writeFileSync(state, JSON.stringify({ fault, op, times: fault === 'none' ? 0 : times }));
  set('none');
  writeFileSync(file, WORKER(state));
  const workerUrl = pathToFileURL(file);
  const hasher = createHasher(maxInFlight, maxQueue, { workerUrl, timeoutMs, logger });
  hashers.push(hasher);
  const app = createApp({ pool: h.pool, config: h.config, logger, hasher });
  const left = () => (JSON.parse(readFileSync(state, 'utf8')) as { times: number }).times;
  // an address of its own, so that the limits of one test do not reach the next
  return { s: { ...h, app } as Harness, hasher, set, left, ip: `203.0.113.${n}` };
}
type Server = ReturnType<typeof server>;

beforeAll(async () => {
  h = await harness({ TRUST_PROXY: 'cloudflare' });
}, 300_000);
afterEach(() => {
  // whatever happened: no password and no hash in any log line
  const all = [...logs, ...h.logs].join('\n');
  for (const secret of [PASSWORD, WRONG, '$argon2', 'scrypt$']) expect(all).not.toContain(secret);
});
afterAll(async () => {
  for (const x of hashers) await x.close();
  await h?.app.close();
  await h?.stop();
  await stopServer();
  rmSync(dir, { recursive: true, force: true });
});

const headers = (x: Server) => ({ origin: 'https://app.example', 'cf-connecting-ip': x.ip });
const newEmail = () => `worker${++n}@example.com`;
const signup = (x: Server, email: string) =>
  call(x.s, 'POST', '/api/auth/signup', { headers: headers(x), body: goodSignup({ email }) });
const login = (x: Server, email: string, password = PASSWORD) =>
  call(x.s, 'POST', '/api/auth/login', { headers: headers(x), body: { email, password } });
const count = async (sql: string, args: unknown[] = []) =>
  (await h.pool.query(sql, args)).rows[0].n as number;
/** Everything a failed attempt could leave behind. */
const traces = async () => ({
  users: await count('SELECT count(*)::int n FROM users'),
  sessions: await count('SELECT count(*)::int n FROM web_sessions'),
  failures: await count(`SELECT count(*)::int n FROM audit_log WHERE kind = 'login_failed'`),
  hashes: (await h.pool.query('SELECT id, password_hash FROM users ORDER BY id')).rows,
});
/** The attempt counters of one person's logins. */
const attempts = (x: Server, email: string) => {
  const keys = [`pair:${email}:${x.ip}`, `ip:${x.ip}`, `email:${email}`];
  return Promise.all(
    keys.map((k) =>
      count('SELECT coalesce(sum(hits), 0)::int n FROM rate_limits WHERE key = $1', [
        createHash('sha256').update(`login:f:${k}`).digest('hex'),
      ]),
    ),
  );
};
/** "Try again", and nothing that looks like an answer about the password. */
const isBusy = (r: Awaited<ReturnType<typeof login>>, what: string) => {
  expect(r.status, `${what}: ${r.text}`).toBe(429);
  expect(r.json.error.code, what).toBe('BUSY');
  expect(r.text, what).not.toMatch(/incorrect|wrong|credential|invalid/i);
  expect(r.headers.get('set-cookie'), what).toBeNull();
  expect(r.headers.get('retry-after'), what).toBeTruthy();
  expect(r.json.user ?? r.json.csrf_token, what).toBeUndefined();
};

describe.each(FAULTS)('F1: the worker fails (%s)', (fault) => {
  it('login with the right, a wrong and an unknown password: the same "try again", and the next one works', async () => {
    const x = server();
    const email = newEmail();
    expect((await signup(x, email)).status).toBe(201);
    const who = { right: [email, PASSWORD], wrong: [email, WRONG], unknown: [newEmail(), WRONG] };
    const said = new Set<string>();
    for (const [what, [address, password]] of Object.entries(who)) {
      const before = await traces();
      const counted = await attempts(x, address!);
      x.set(fault);
      const r = await login(x, address!, password);
      expect(x.left(), what).toBe(0); // the fault was really played
      isBusy(r, what);
      said.add(r.text);
      expect(await traces(), what).toEqual(before);
      expect(await attempts(x, address!), what).toEqual(counted);
    }
    expect(said.size).toBe(1); // nobody learns which addresses exist
    const good = await login(x, email);
    expect(good.status, good.text).toBe(200);
    expect(sessionCookie(good)).toBeTruthy();
    expect((await login(x, email, WRONG)).status).toBe(401); // the new worker still refuses
  });

  it('signup: nobody is created or signed in, and the same person can sign up next', async () => {
    const x = server();
    const email = newEmail();
    const before = await traces();
    x.set(fault, 'hash');
    isBusy(await signup(x, email), 'signup');
    expect(x.left()).toBe(0);
    expect(await traces()).toEqual(before);
    expect((await signup(x, email)).status).toBe(201);
    expect((await login(x, email)).status).toBe(200);
  });
});

describe('F1: around the fault', () => {
  it.each(['exit', 'spin', 'refuse'] as const)(
    'an old hash that cannot be upgraded (%s): the checked person is in, the old hash stays, the next login upgrades it',
    async (fault) => {
      const x = server();
      const email = newEmail();
      await signup(x, email);
      const salt = randomBytes(16);
      const key = scryptSync(PASSWORD, salt, 32, { N: 16384, r: 8, p: 1 });
      const old = `scrypt$16384$8$1$${salt.toString('base64')}$${key.toString('base64')}`;
      await h.pool.query('UPDATE users SET password_hash = $2 WHERE email = $1', [email, old]);
      const stored = async () =>
        (await h.pool.query('SELECT password_hash p FROM users WHERE email = $1', [email])).rows[0]
          .p as string;
      x.set(fault, 'verify');
      isBusy(await login(x, email), 'the check itself fails');
      x.set(fault, 'hash');
      expect((await login(x, email, WRONG)).status).toBe(401);
      expect(x.left()).toBe(1); // a wrong password upgrades nothing
      expect((await login(x, email)).status).toBe(200);
      expect(x.left()).toBe(0);
      expect(await stored()).toBe(old);
      expect((await login(x, email)).status).toBe(200);
      expect(await stored()).toMatch(/^\$argon2id\$/);
      expect((await login(x, email, WRONG)).status).toBe(401);
      expect((await login(x, email)).status).toBe(200);
    },
  );

  it.each(['exit', 'spin'] as const)(
    'many logins at once while the worker dies (%s): right ones are in or told to retry, wrong ones never in',
    async (fault) => {
      const x = server(2, 20);
      const people = [newEmail(), newEmail(), newEmail()];
      for (const p of people) await signup(x, p);
      const { sessions } = await traces();
      x.set(fault, 'verify', 2);
      const tries = [PASSWORD, WRONG, PASSWORD].flatMap((pw) => people.map((p) => ({ p, pw })));
      const rs = await Promise.all(tries.map(({ p, pw }) => login(x, p, pw)));
      const got = rs.map((r, i) => `${tries[i]!.pw === PASSWORD ? 'right' : 'wrong'} ${r.status}`);
      expect(x.left()).toBe(0);
      const allowed = ['right 200', 'right 429', 'wrong 401', 'wrong 429'];
      for (const g of got) expect(allowed, got.join()).toContain(g);
      rs.forEach((r, i) => r.status === 429 && isBusy(r, got[i]!));
      expect(got.some((g) => g.endsWith('429'))).toBe(true);
      expect(got).toContain('right 200'); // those still in the queue got a new worker
      for (const p of people) {
        // only a password that was really checked counts as a failure
        const failed = rs.filter((r, i) => tries[i]!.p === p && r.status === 401).length;
        const [pair, , address] = await attempts(x, p);
        expect([pair, address], got.join()).toEqual([failed, failed]);
      }
      expect((await traces()).sessions - sessions).toBe(
        got.filter((g) => g === 'right 200').length,
      );
      expect(x.hasher.gate.inFlight + x.hasher.gate.queued).toBe(0);
      expect((await login(x, people[0]!)).status).toBe(200);
    },
  );

  it('a worker that dies every time locks nobody out: after 40 tries the person still gets in', async () => {
    const x = server();
    const email = newEmail();
    await signup(x, email);
    x.set('exit', 'verify', 1000);
    for (let i = 0; i < 40; i++) isBusy(await login(x, email), `try ${i}`);
    x.set('none');
    expect((await login(x, email)).status).toBe(200);
  });

  it('shutdown: logins and signups in flight, queued and later are told to retry; nobody is in', async () => {
    const x = server(1, 8, 60_000);
    const email = newEmail();
    await signup(x, email);
    const before = await traces();
    const counted = await attempts(x, email);
    x.set('hang');
    const late = [login(x, email)];
    await expect.poll(() => x.left(), { timeout: 20_000 }).toBe(0);
    late.push(login(x, email), login(x, email, WRONG), signup(x, newEmail()));
    await expect.poll(() => x.hasher.gate.queued, { timeout: 20_000 }).toBe(3);
    const t = performance.now();
    await x.s.app.close();
    for (const r of await Promise.all(late)) isBusy(r, 'in flight');
    expect(performance.now() - t).toBeLessThan(10_000); // it does not wait for the hash that never ends
    isBusy(await login(x, email), 'after');
    isBusy(await signup(x, newEmail()), 'after');
    expect(await traces()).toEqual(before);
    expect(await attempts(x, email)).toEqual(counted);
  });

  it('a worker that cannot load: "try again" for all, and the server refuses to start with it', async () => {
    const workerUrl = pathToFileURL(join(dir, 'missing.mjs'));
    const hasher = createHasher(2, 2, { workerUrl, timeoutMs: TIMEOUT_MS, logger });
    hashers.push(hasher);
    const app = createApp({ pool: h.pool, config: h.config, logger, hasher });
    const x = { ...server(), s: { ...h, app } as Harness };
    isBusy(await login(x, newEmail()), 'login');
    isBusy(await signup(x, newEmail()), 'signup');
    await expect(assertHasherWorks(hasher)).rejects.toThrow();
  });

  // OPEN (low): login gives its attempt back, signup does not. 20 crashes in an hour would close signup for that address.
  it.fails('a failed signup does not use up the signups of that address', async () => {
    const x = server();
    const used = () =>
      count('SELECT coalesce(sum(hits), 0)::int n FROM rate_limits WHERE key = $1', [
        createHash('sha256').update(`signup:ip:${x.ip}`).digest('hex'),
      ]);
    await signup(x, newEmail());
    const before = await used();
    expect(before).toBeGreaterThan(0);
    x.set('exit', 'hash');
    isBusy(await signup(x, newEmail()), 'signup');
    expect(await used()).toBe(before);
  });
});

describe('F1: the main thread', () => {
  it.each([1, 2])('is free while %i hashes run', async (parallel) => {
    const hasher = createHasher(2, 2, { logger }); // the real worker
    hashers.push(hasher);
    await assertHasherWorks(hasher);
    const gaps: number[] = [];
    for (let round = 0; round < 9; round++) {
      let longest = 0;
      let last = performance.now();
      const timer = setInterval(() => {
        const now = performance.now();
        longest = Math.max(longest, now - last);
        last = now;
      }, 1);
      await Promise.all(Array.from({ length: parallel }, () => hasher.hash(PASSWORD)));
      clearInterval(timer);
      gaps.push(Math.max(longest, performance.now() - last));
    }
    gaps.sort((a, b) => a - b);
    console.log(
      `longest main-thread gap, ${parallel} in flight: ${gaps.map((g) => g.toFixed(0)).join(' ')} ms`,
    );
    // Windows timers tick every ~16 ms; a hash on this thread blocks it for far longer. The median ignores a busy machine.
    expect(gaps[4]).toBeLessThan(40);
  });
});
