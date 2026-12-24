/** H01: statement / lock / idle-in-transaction / connect timeouts, against a real PostgreSQL. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DEFAULT_TX_TIMEOUTS,
  createPool,
  isDbTimeout,
  loadDbConfig,
  withTx,
  type DbConfig,
  type Pool,
} from '../src/index.js';
import { startTestServer, type TestServer } from './pgServer.js';

let server: TestServer;
const pools: Pool[] = [];
beforeAll(async () => {
  server = await startTestServer();
}, 180_000);
afterAll(async () => {
  for (const p of pools) await p.end().catch(() => undefined);
  await server?.stop();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** The idle kill surfaces as the DB timeout, or - when a stalled client loses the FATAL to the Windows reset race (see DEVIATIONS) - as one of these exact connection errors. Nothing else. */
const isKillOrReset = (e: unknown) =>
  isDbTimeout(e) ||
  (e instanceof Error && /^(read|write) ECONNRESET$|^Client has encountered a connection error and is not queryable$|^Connection terminated unexpectedly$/.test(e.message));
async function mk(over: Partial<DbConfig> = {}, max = 5): Promise<Pool> {
  const p = await createPool({
    connectionString: await server.newDatabase(),
    driver: 'pg',
    max,
    ...over,
  });
  await p.query('CREATE TABLE kv (k text PRIMARY KEY, v int NOT NULL)');
  await p.query("INSERT INTO kv VALUES ('a', 1)");
  pools.push(p);
  return p;
}
/** A raw connection (no timeouts) that holds the row lock until released. */
async function holdRow(p: Pool) {
  const c = await p.connect();
  await c.query('BEGIN');
  await c.query("SELECT 1 FROM kv WHERE k = 'a' FOR UPDATE");
  return async () => {
    await c.query('ROLLBACK');
    c.release();
  };
}
async function settle(p: Pool) {
  for (let i = 0; i < 40 && (p.waitingCount > 0 || p.idleCount !== p.totalCount); i++)
    await sleep(25);
  return { total: p.totalCount, idle: p.idleCount, waiting: p.waitingCount };
}
const usable = (p: Pool) =>
  withTx(async (tx) => (await tx.query("UPDATE kv SET v = v + 1 WHERE k = 'a' RETURNING v")).rowCount, {
    pool: p,
  });

describe('defaults and configuration', () => {
  it('a pool made without timeout settings uses the documented defaults, per transaction', async () => {
    const p = await mk();
    const seen = await withTx(
      async (tx) =>
        (
          await tx.query(
            `SELECT current_setting('statement_timeout') s, current_setting('lock_timeout') l,
                    current_setting('idle_in_transaction_session_timeout') i`,
          )
        ).rows[0],
      { pool: p },
    );
    expect(DEFAULT_TX_TIMEOUTS).toEqual({ statementMs: 15_000, lockMs: 5_000, idleInTxMs: 15_000 });
    expect(seen).toEqual({ s: '15s', l: '5s', i: '15s' });
  });

  it('the limits are transaction-local: the next user of the pooled connection sees none', async () => {
    const p = await mk({ lockTimeoutMs: 300 }, 1); // one connection: the very same one is reused
    const inside = await withTx(
      async (tx) => (await tx.query("SELECT current_setting('lock_timeout') AS v")).rows[0].v,
      { pool: p },
    );
    expect(inside).toBe('300ms');
    expect((await p.query('SHOW lock_timeout')).rows[0].lock_timeout).toBe('0');
    expect((await p.query('SHOW statement_timeout')).rows[0].statement_timeout).toBe('0');
    expect((await p.query('SHOW idle_in_transaction_session_timeout')).rows[0]
      .idle_in_transaction_session_timeout).toBe('0');
  });

  it('timeouts: false (migrations, dataset import) runs with no limits', async () => {
    const p = await mk({ lockTimeoutMs: 300 });
    const v = await withTx(
      async (tx) => (await tx.query("SELECT current_setting('lock_timeout') AS v")).rows[0].v,
      { pool: p, timeouts: false },
    );
    expect(v).toBe('0');
  });

  it('loadDbConfig: env overrides parse, unset stays undefined, bad values fail without echoing the URL', () => {
    const url = 'postgres://user:s3cretpw@host.example/db';
    expect(loadDbConfig({ DATABASE_URL: url })).toMatchObject({
      connectTimeoutMs: undefined,
      statementTimeoutMs: undefined,
      lockTimeoutMs: undefined,
      idleInTxTimeoutMs: undefined,
    });
    expect(
      loadDbConfig({
        DATABASE_URL: url,
        DB_CONNECT_TIMEOUT_MS: '8000',
        DB_STATEMENT_TIMEOUT_MS: '20000',
        DB_LOCK_TIMEOUT_MS: '3000',
        DB_IDLE_IN_TX_TIMEOUT_MS: '12000',
      }),
    ).toMatchObject({
      connectTimeoutMs: 8000,
      statementTimeoutMs: 20000,
      lockTimeoutMs: 3000,
      idleInTxTimeoutMs: 12000,
    });
    for (const bad of [
      { DB_LOCK_TIMEOUT_MS: '0' },
      { DB_LOCK_TIMEOUT_MS: 'abc' },
      { DB_STATEMENT_TIMEOUT_MS: '1.5' },
      { DB_CONNECT_TIMEOUT_MS: '50' },
      { DB_IDLE_IN_TX_TIMEOUT_MS: '-1' },
    ])
      expect(() => loadDbConfig({ DATABASE_URL: url, ...bad })).toThrow(/milliseconds/);
    try {
      loadDbConfig({ DATABASE_URL: url, DB_LOCK_TIMEOUT_MS: 'x' });
    } catch (e) {
      expect((e as Error).message).not.toContain('s3cretpw');
    }
  });
});

describe('lock_timeout', () => {
  it('a transaction that waits too long for a row lock fails fast with 55P03, rolls back and the pool recovers', async () => {
    const p = await mk({ lockTimeoutMs: 300 });
    const release = await holdRow(p);
    const t0 = Date.now();
    let err: unknown;
    await withTx(
      async (tx) => {
        await tx.query("INSERT INTO kv VALUES ('b', 1)"); // must be rolled back with the failure
        await tx.query("SELECT 1 FROM kv WHERE k = 'a' FOR UPDATE");
      },
      { pool: p },
    ).catch((e: unknown) => (err = e));
    const took = Date.now() - t0;
    expect((err as { code?: string }).code).toBe('55P03');
    expect(isDbTimeout(err)).toBe(true);
    expect(took).toBeGreaterThanOrEqual(250);
    expect(took).toBeLessThan(3000);
    await release();
    expect((await p.query("SELECT 1 FROM kv WHERE k = 'b'")).rowCount).toBe(0);
    expect(await usable(p)).toBe(1);
    expect(await settle(p)).toMatchObject({ waiting: 0 });
    const s = await settle(p);
    expect(s.idle).toBe(s.total); // nothing is stuck checked out
  });

  it('an advisory-lock wait is bounded too (the eval-capacity lock)', async () => {
    const p = await mk({ lockTimeoutMs: 300 });
    const holder = await p.connect();
    await holder.query('BEGIN');
    await holder.query('SELECT pg_advisory_xact_lock(424242)');
    const err = await withTx((tx) => tx.query('SELECT pg_advisory_xact_lock(424242)'), {
      pool: p,
    }).catch((e: unknown) => e);
    expect((err as { code?: string }).code).toBe('55P03');
    await holder.query('ROLLBACK');
    holder.release();
    expect(await usable(p)).toBe(1);
  });
});

describe('statement_timeout', () => {
  it('a runaway statement is cancelled (57014); the connection is reused afterwards', async () => {
    const p = await mk({ statementTimeoutMs: 250 }, 1);
    const t0 = Date.now();
    const err = await withTx((tx) => tx.query('SELECT pg_sleep(10)'), { pool: p }).catch(
      (e: unknown) => e,
    );
    expect((err as { code?: string }).code).toBe('57014');
    expect(isDbTimeout(err)).toBe(true);
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(await usable(p)).toBe(1); // the single connection survived and was cleaned by ROLLBACK
    expect(await settle(p)).toMatchObject({ total: 1, idle: 1, waiting: 0 });
  });
});

describe('idle_in_transaction_session_timeout', () => {
  it('a transaction abandoned mid-way is killed by the server, its row lock is released and the pool recovers', async () => {
    const p = await mk({ idleInTxTimeoutMs: 250 });
    const err = await withTx(
      async (tx) => {
        await tx.query("SELECT 1 FROM kv WHERE k = 'a' FOR UPDATE");
        await sleep(1200); // the caller "froze": nothing is sent for much longer than the limit
        await tx.query('SELECT 1');
      },
      { pool: p },
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(isKillOrReset(err), String((err as Error).message)).toBe(true);
    // the dead transaction no longer holds the row: another connection locks it at once
    const other = await p.connect();
    await other.query('BEGIN');
    await other.query("SELECT 1 FROM kv WHERE k = 'a' FOR UPDATE NOWAIT");
    await other.query('ROLLBACK');
    other.release();
    expect(await usable(p)).toBe(1);
    const s = await settle(p);
    expect(s.idle).toBe(s.total);
  });

  // On Windows the server closes the socket abortively right after its FATAL 25P03: the client sees `25P03`, then ~7 ms
  // later `read ECONNRESET`. If the client's event loop is stalled across the kill, the reset lands first, Windows drops
  // the unread FATAL, and the caller only learns "not queryable": the timeout CAUSE is unobservable client-side. What
  // must still hold, on any platform and whichever error surfaces, is cleanup: the lock is gone and the pool recovers.
  it('a client stalled across the server-side kill still fails the transaction, frees the lock and recovers the pool', async () => {
    const p = await mk({ idleInTxTimeoutMs: 250 });
    const err = await withTx(
      async (tx) => {
        await tx.query("SELECT 1 FROM kv WHERE k = 'a' FOR UPDATE");
        for (const end = Date.now() + 500; Date.now() < end; ); // blocks this event loop across the 250 ms kill
        await sleep(800);
        await tx.query('SELECT 1');
      },
      { pool: p },
    ).catch((e: unknown) => e);
    expect(isKillOrReset(err), String((err as Error).message)).toBe(true); // 25P03 if the FATAL was read in time, else the reset
    const other = await p.connect();
    await other.query('BEGIN');
    await other.query("SELECT 1 FROM kv WHERE k = 'a' FOR UPDATE NOWAIT");
    await other.query('ROLLBACK');
    other.release();
    expect(await usable(p)).toBe(1);
    const s = await settle(p);
    expect(s.idle).toBe(s.total);
    expect(s.waiting).toBe(0);
  });
});

describe('connectionTimeoutMillis', () => {
  it('no free connection within the limit fails (never waits forever) and the waiter is gone afterwards', async () => {
    const p = await mk({ connectTimeoutMs: 300 }, 1);
    const only = await p.connect();
    const t0 = Date.now();
    const err = await withTx(async () => 'never', { pool: p }).catch((e: unknown) => e);
    expect((err as Error).message).toBe('timeout exceeded when trying to connect');
    expect(isDbTimeout(err)).toBe(true);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(250);
    expect(p.waitingCount).toBe(0);
    only.release();
    expect(await usable(p)).toBe(1);
  });
});

describe('isDbTimeout', () => {
  it('is false for everything that is not a timeout', () => {
    expect(isDbTimeout(new Error('boom'))).toBe(false);
    expect(isDbTimeout(Object.assign(new Error('dup'), { code: '23505' }))).toBe(false);
    expect(isDbTimeout(Object.assign(new Error('deadlock'), { code: '40P01' }))).toBe(false);
    expect(isDbTimeout('57014')).toBe(false);
    expect(isDbTimeout(null)).toBe(false);
  });
});
