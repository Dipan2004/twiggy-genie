/** F1: password hashing on a worker thread. A failure there must never sign anyone in and never say "wrong password". */
import { spawnSync } from 'node:child_process';
import { argon2Sync, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.ts';
import { sha256 } from '../src/auth/crypto.ts';
import {
  assertHasherWorks,
  createHasher,
  HashBusy,
  HashFailed,
  type Hasher,
} from '../src/auth/hasher.ts';
import { call, goodSignup, harness, sessionCookie, stopServer, type Harness } from './helpers.ts';

const dir = mkdtempSync(join(tmpdir(), 'tg-hasher-'));
const TIMEOUT_MS = 3000;
let n = 0;
const open: Hasher[] = [];
/** A hasher whose worker plays `set(...)` once, and everything it logged. */
function faulty(maxInFlight = 2, maxQueue = 4) {
  const file = join(dir, `fault-${++n}`);
  const logs: string[] = [];
  const logger = pino({ level: 'debug' }, { write: (s: string) => void logs.push(s) });
  // a Worker drops the query of its URL, so each hasher gets a small file that tells the fixture where to look
  const workerFile = join(dir, `worker-${n}.mjs`);
  const fixture = new URL('./fixtures/faultyHashWorker.ts', import.meta.url).href;
  writeFileSync(
    workerFile,
    `globalThis.faultFile = ${JSON.stringify(file)}; await import(${JSON.stringify(fixture)});`,
  );
  const workerUrl = pathToFileURL(workerFile);
  const hasher = createHasher(maxInFlight, maxQueue, { workerUrl, timeoutMs: TIMEOUT_MS, logger });
  open.push(hasher);
  return {
    hasher,
    logs,
    logger,
    set: (fault: string, op: 'hash' | 'verify') => writeFileSync(file, `${fault} ${op}`),
    taken: () => vi.waitFor(() => expect(existsSync(file)).toBe(false), { timeout: 10_000 }),
  };
}
const failure = (p: Promise<unknown>) =>
  p.then(
    (v) => ({ resolved: v }),
    (e: unknown) => e,
  );

let h: Harness;
beforeAll(async () => {
  h = await harness();
}, 180_000);
afterAll(async () => {
  for (const x of open) await x.close();
  await h.app.close();
  await h.stop();
  await stopServer();
  rmSync(dir, { recursive: true, force: true });
});

describe('the worker', () => {
  it('hashes and verifies; a malformed stored hash and an unknown account are false', async () => {
    const hasher = createHasher(2, 4);
    open.push(hasher);
    const stored = await hasher.hash('correct horse battery');
    expect(await hasher.verify('correct horse battery', stored)).toBe(true);
    expect(await hasher.verify('wrong horse battery', stored)).toBe(false);
    expect(await hasher.verify('correct horse battery', 'garbage')).toBe(false);
    expect(await hasher.verify('correct horse battery', null)).toBe(false);
  });
  it('a derivation that fails inside the real worker is a HashFailed, and the worker goes on', async () => {
    const hasher = createHasher(2, 4);
    open.push(hasher);
    expect(await failure(hasher.verify(undefined as never, null))).toBeInstanceOf(HashFailed);
    expect(await failure(hasher.hash(undefined as never))).toBeInstanceOf(HashFailed);
    expect(await hasher.verify('x', null)).toBe(false);
  });
  it.each(['exit', 'throw', 'hang'])(
    '%s: every hash in flight fails, the queued ones run on a new worker, late events change nothing',
    async (fault) => {
      const f = faulty();
      f.set(fault, 'hash');
      const jobs = [1, 2, 3, 4].map((i) => failure(f.hasher.hash(`secret-password-${i}`)));
      const out = await Promise.all(jobs);
      expect(out[0]).toBeInstanceOf(HashFailed);
      expect(out[0]).toBeInstanceOf(HashBusy); // the routes answer 429 and refund
      // a hung job does not stop its neighbour from finishing first
      if (fault !== 'hang') expect(out[1]).toBeInstanceOf(HashFailed);
      expect(JSON.stringify(out.slice(2))).toMatch(/argon2id.*argon2id/);
      expect([f.hasher.gate.inFlight, f.hasher.gate.queued]).toEqual([0, 0]);
      expect(await f.hasher.verify('x', null)).toBe(false);
      const logged = f.logs.map((l) => JSON.parse(l) as { msg: string; code?: string });
      expect(logged.map((l) => l.msg)).toEqual(['password worker stopped']); // once, not once per event
      if (fault === 'throw') expect(logged[0]!.code).toBe('ERR_TEST_FAULT');
      expect(f.logs.join()).not.toMatch(/secret-password|leaked|argon2id/);
    },
  );
  it('a worker file that is missing: HashFailed, logged by code without its path', async () => {
    const logs: string[] = [];
    const hasher = createHasher(1, 0, {
      workerUrl: new URL('./fixtures/no-such-worker.ts', import.meta.url),
      logger: pino({}, { write: (s: string) => void logs.push(s) }),
    });
    await expect(assertHasherWorks(hasher)).rejects.toBeInstanceOf(HashFailed);
    expect(logs).toHaveLength(1);
    expect(JSON.parse(logs[0]!)).toMatchObject({ code: 'MODULE_NOT_FOUND' });
    expect(logs[0]).not.toContain('no-such-worker');
  });
  it('the startup check passes only when the worker answers that the password does not match', async () => {
    const f = faulty();
    await expect(assertHasherWorks(f.hasher)).resolves.toBeUndefined();
    for (const fault of ['exit', 'hang', 'refuse']) {
      f.set(fault, 'verify');
      await expect(assertHasherWorks(f.hasher), fault).rejects.toBeInstanceOf(HashFailed);
    }
    expect(f.logs.map((l) => (JSON.parse(l) as { reason: string }).reason)).toEqual([
      'exit',
      'timeout',
      'derivation',
    ]);
    await expect(
      assertHasherWorks({ ...f.hasher, verify: () => Promise.resolve(true) }),
    ).rejects.toThrow(/refusing to start/);
  });
  it('close() with hashes in flight and queued ends promptly; nothing starts afterwards', async () => {
    const f = faulty(1, 2);
    f.set('hang', 'hash');
    const jobs = [1, 2, 3].map((i) => failure(f.hasher.hash(`secret-password-${i}`)));
    await f.taken();
    const t0 = performance.now();
    await f.hasher.close();
    for (const r of await Promise.all(jobs)) expect(r).toBeInstanceOf(HashFailed);
    expect(performance.now() - t0).toBeLessThan(TIMEOUT_MS / 2); // not the job timeout
    expect(await failure(f.hasher.verify('x', null))).toBeInstanceOf(HashFailed);
    expect([f.hasher.gate.inFlight, f.hasher.gate.queued]).toEqual([0, 0]);
    expect(f.logs).toEqual([]); // a wanted stop is not a fault
    await f.hasher.close(); // twice is fine
  });
  it('app.close() closes the hasher', async () => {
    const f = faulty();
    const app = createApp({ pool: h.pool, config: h.config, logger: f.logger, hasher: f.hasher });
    expect(await f.hasher.verify('x', null)).toBe(false);
    await app.close();
    expect(await failure(f.hasher.verify('x', null))).toBeInstanceOf(HashFailed);
  });
  it('built (dist, needs pnpm build): the worker starts, and neither an idle nor a closed one holds the process', () => {
    const url = new URL('../dist/auth/hasher.js', import.meta.url).href;
    for (const end of [
      '',
      `const p = hasher.hash('b').catch((e) => e.name); await hasher.close(); console.log(await p);`,
    ]) {
      const t0 = performance.now();
      const r = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `const { createHasher } = await import(${JSON.stringify(url)});
           const hasher = createHasher(2, 2);
           console.log(await hasher.verify('a', await hasher.hash('a')));${end}`,
        ],
        { encoding: 'utf8', timeout: 25_000 },
      );
      expect(r.stderr).toBe('');
      expect(r.status).toBe(0);
      expect(r.stdout.trim().split(/\s+/)).toEqual(end ? ['true', 'HashFailed'] : ['true']);
      expect(performance.now() - t0).toBeLessThan(20_000); // the 30 s job timer was cleared
    }
  });
});

describe('a worker failure over HTTP', () => {
  const PASSWORD = 'right-password-1';
  const email = () => `f1-${++n}@example.com`;
  const hits = async (e: string) =>
    (
      await h.pool.query('SELECT coalesce(sum(hits),0)::int n FROM rate_limits WHERE key = $1', [
        sha256(`login:f:email:${e}`).toString('hex'),
      ])
    ).rows[0].n as number;
  const rows = async (sql: string, args: unknown[] = []) =>
    (await h.pool.query(sql, args)).rows[0].n as number;
  const sessions = () => rows('SELECT count(*)::int n FROM web_sessions');
  const failedLogins = () =>
    rows(`SELECT count(*)::int n FROM audit_log WHERE kind = 'login_failed'`);
  const users = (e: string) => rows('SELECT count(*)::int n FROM users WHERE email = $1', [e]);
  const storedHash = async (e: string) =>
    (await h.pool.query('SELECT password_hash h FROM users WHERE email = $1', [e])).rows[0]
      .h as string;
  const account = async () => {
    const e = email();
    const r = await call(h, 'POST', '/api/auth/signup', {
      body: goodSignup({ email: e, password: PASSWORD }),
    });
    expect(r.status).toBe(201);
    return e;
  };
  const withFault = () => {
    const f = faulty();
    const app = createApp({ pool: h.pool, config: h.config, logger: f.logger, hasher: f.hasher });
    return { ...f, on: { ...h, app } as Harness };
  };
  /** Sends the request while the worker fails; `shutdown` closes the hasher once the worker has the job. */
  async function during(
    f: ReturnType<typeof withFault>,
    fault: string,
    op: 'hash' | 'verify',
    path: string,
    body: unknown,
  ) {
    f.set(fault === 'shutdown' ? 'hang' : fault, op);
    const res = call(f.on, 'POST', path, { body });
    if (fault === 'shutdown') {
      await f.taken();
      await f.hasher.close();
    }
    return res;
  }
  function expectBusy(r: Awaited<ReturnType<typeof call>>) {
    expect(r.status).toBe(429);
    expect(r.json.error.code).toBe('BUSY');
    expect(r.headers.get('retry-after')).toBe('5');
    expect(r.text).not.toMatch(/incorrect|INVALID_CREDENTIALS/);
    expect(sessionCookie(r)).toBeUndefined();
  }

  describe.each(['exit', 'throw', 'hang', 'refuse', 'shutdown'])('%s', (fault) => {
    it('signup: 429, no account and no session; the same signup works next', async () => {
      const f = withFault();
      const e = email();
      const body = goodSignup({ email: e, password: PASSWORD });
      const before = await sessions();
      expectBusy(await during(f, fault, 'hash', '/api/auth/signup', body));
      expect(await users(e)).toBe(0);
      expect(await sessions()).toBe(before);
      if (fault !== 'shutdown')
        expect((await call(f.on, 'POST', '/api/auth/signup', { body })).status).toBe(201);
      expect(f.logs.join()).not.toContain(PASSWORD);
    });
    it.each(['right password', 'wrong password', 'unknown email'])(
      'login, %s: 429, no session, not counted as a failure; the next answer is the true one',
      async (who) => {
        const f = withFault();
        const e = who === 'unknown email' ? email() : await account();
        const body = {
          email: e,
          password: who === 'wrong password' ? 'wrong-password-1' : PASSWORD,
        };
        const before = [await sessions(), await failedLogins()];
        expectBusy(await during(f, fault, 'verify', '/api/auth/login', body));
        expect([await sessions(), await failedLogins()]).toEqual(before);
        expect(await hits(e)).toBe(0);
        if (fault !== 'shutdown')
          expect((await call(f.on, 'POST', '/api/auth/login', { body })).status).toBe(
            who === 'right password' ? 200 : 401,
          );
        expect(f.logs.join()).not.toMatch(/right-password|wrong-password|argon2id/);
      },
    );
    it('rehash at sign-in: the proven password still signs in, the old hash stays, the next sign-in upgrades it', async () => {
      const f = withFault();
      const e = await account();
      const salt = randomBytes(16);
      const b64 = (b: Buffer) => b.toString('base64').replace(/=+$/, '');
      const key = argon2Sync('argon2id', {
        message: PASSWORD,
        nonce: salt,
        parallelism: 1,
        tagLength: 32,
        memory: 4096,
        passes: 2,
      });
      const weak = `$argon2id$v=19$m=4096,t=2,p=1$${b64(salt)}$${b64(key)}`;
      await h.pool.query('UPDATE users SET password_hash = $2 WHERE email = $1', [e, weak]);
      const body = { email: e, password: PASSWORD };
      const r = await during(f, fault, 'hash', '/api/auth/login', body);
      expect(r.status).toBe(200);
      expect(await storedHash(e)).toBe(weak);
      expect(await hits(e)).toBe(0);
      if (fault !== 'shutdown') {
        expect((await call(f.on, 'POST', '/api/auth/login', { body })).status).toBe(200);
        expect(await storedHash(e)).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
      }
    });
  });
});
