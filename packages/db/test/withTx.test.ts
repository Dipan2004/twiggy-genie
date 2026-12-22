import { readFileSync, readdirSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool, withTx, type Pool } from '../src/index.js';
import { startTestServer, type TestServer } from './pgServer.js';

let server: TestServer;
let pool: Pool;
const mk = async (max: number) => {
  const url = await server.newDatabase();
  const p = await createPool({ connectionString: url, driver: 'pg', max });
  await p.query('CREATE TABLE kv (k text PRIMARY KEY, v int NOT NULL)');
  return p;
};
const idle = (p: Pool) => ({ total: p.totalCount, idle: p.idleCount, waiting: p.waitingCount });

beforeAll(async () => {
  server = await startTestServer();
}, 180_000);
afterAll(async () => {
  await pool?.end();
  await server?.stop();
});

describe('withTx', () => {
  it('connects', async () => {
    pool = await mk(5);
    expect((await pool.query('SELECT 1 AS one')).rows[0]).toEqual({ one: 1 });
  });

  it('commits: result returned and data visible to other connections', async () => {
    const out = await withTx(async (tx) => {
      await tx.query("INSERT INTO kv VALUES ('a', 1)");
      return 'done';
    }, { pool });
    expect(out).toBe('done');
    expect((await pool.query("SELECT v FROM kv WHERE k='a'")).rows).toEqual([{ v: 1 }]);
  });

  it('uncommitted writes are invisible to other connections until commit', async () => {
    await withTx(async (tx) => {
      await tx.query("INSERT INTO kv VALUES ('pending', 1)");
      expect((await pool.query("SELECT 1 FROM kv WHERE k='pending'")).rowCount).toBe(0);
      expect((await tx.query("SELECT 1 FROM kv WHERE k='pending'")).rowCount).toBe(1);
    }, { pool });
    expect((await pool.query("SELECT 1 FROM kv WHERE k='pending'")).rowCount).toBe(1);
  });

  it('rolls back on throw and rethrows the identical error', async () => {
    const boom = new Error('boom');
    await expect(
      withTx(async (tx) => {
        await tx.query("INSERT INTO kv VALUES ('rb', 1)");
        throw boom;
      }, { pool }),
    ).rejects.toBe(boom);
    expect((await pool.query("SELECT 1 FROM kv WHERE k='rb'")).rowCount).toBe(0);
  });

  it('rolls back everything on a SQL error and preserves the pg error code', async () => {
    await expect(
      withTx(async (tx) => {
        await tx.query("INSERT INTO kv VALUES ('x', 1)");
        await tx.query("INSERT INTO kv VALUES ('a', 2)"); // duplicate key
      }, { pool }),
    ).rejects.toMatchObject({ code: '23505' });
    expect((await pool.query("SELECT 1 FROM kv WHERE k='x'")).rowCount).toBe(0);
  });

  it('rolls back when COMMIT itself fails (deferred constraint)', async () => {
    await pool.query('CREATE TABLE p (id int PRIMARY KEY); CREATE TABLE c (pid int REFERENCES p(id) DEFERRABLE INITIALLY DEFERRED)');
    await expect(
      withTx(async (tx) => {
        await tx.query('INSERT INTO c VALUES (42)'); // violates FK only at COMMIT
      }, { pool }),
    ).rejects.toMatchObject({ code: '23503' });
    expect((await pool.query('SELECT count(*)::int n FROM c')).rows[0]).toEqual({ n: 0 });
  });

  it('releases the connection after success and after failure (max=1 pool would hang otherwise)', async () => {
    const p = await mk(1);
    try {
      for (let i = 0; i < 5; i++) {
        await withTx(async (tx) => void (await tx.query('SELECT 1')), { pool: p });
        await expect(withTx(async () => { throw new Error('x'); }, { pool: p })).rejects.toThrow('x');
        await expect(withTx(async (tx) => void (await tx.query('SELECT bad_col')), { pool: p })).rejects.toBeTruthy();
      }
      expect(idle(p)).toEqual({ total: 1, idle: 1, waiting: 0 });
    } finally {
      await p.end();
    }
  });

  it('destroys (does not reuse) a connection whose ROLLBACK fails, and the pool recovers', async () => {
    const p = await mk(1);
    try {
      await expect(
        withTx(async (tx) => void (await tx.query('SELECT pg_terminate_backend(pg_backend_pid())')), { pool: p }),
      ).rejects.toBeTruthy();
      expect((await withTx(async (tx) => (await tx.query('SELECT 7 AS n')).rows[0], { pool: p }))).toEqual({ n: 7 });
      expect(idle(p).waiting).toBe(0);
    } finally {
      await p.end();
    }
  });

  it('concurrent transactions: distinct connections, no lost updates under FOR UPDATE', async () => {
    const p = await mk(5);
    try {
      await p.query("INSERT INTO kv VALUES ('counter', 0)");
      const pids = new Set<number>();
      let live = 0;
      let maxLive = 0;
      await Promise.all(
        Array.from({ length: 25 }, () =>
          withTx(async (tx) => {
            const { pid } = (await tx.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!;
            live++; maxLive = Math.max(maxLive, live); pids.add(pid);
            const { v } = (await tx.query<{ v: number }>("SELECT v FROM kv WHERE k='counter' FOR UPDATE")).rows[0]!;
            await new Promise((r) => setTimeout(r, 5));
            await tx.query("UPDATE kv SET v=$1 WHERE k='counter'", [v + 1]);
            live--;
          }, { pool: p }),
        ),
      );
      expect((await p.query("SELECT v FROM kv WHERE k='counter'")).rows[0]).toEqual({ v: 25 });
      expect(pids.size).toBeGreaterThan(1); // really ran on several connections
      expect(idle(p).waiting).toBe(0);
    } finally {
      await p.end();
    }
  });

  it('pg_advisory_xact_lock excludes other transactions and is released at commit/rollback', async () => {
    const p = await mk(3);
    try {
      let heldDuring: boolean | undefined;
      await withTx(async (a) => {
        await a.query('SELECT pg_advisory_xact_lock(99)');
        heldDuring = (await withTx(async (b) => (await b.query('SELECT pg_try_advisory_xact_lock(99) AS ok')).rows[0]!.ok, { pool: p })) as boolean;
      }, { pool: p });
      expect(heldDuring).toBe(false);
      const after = await withTx(async (b) => (await b.query('SELECT pg_try_advisory_xact_lock(99) AS ok')).rows[0]!.ok, { pool: p });
      expect(after).toBe(true);
    } finally {
      await p.end();
    }
  });

  it('source never uses session-level advisory locks', () => {
    const dir = new URL('../src/', import.meta.url);
    for (const f of readdirSync(dir)) {
      expect(readFileSync(new URL(f, dir), 'utf8'), f).not.toMatch(/pg_(try_)?advisory_lock/);
    }
  });
});
