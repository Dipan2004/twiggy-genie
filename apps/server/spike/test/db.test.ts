/** SPIKE (T05): DB runtime checks on a REAL Postgres through the shared @twiggy/db layer + the MCP surface. */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { spawn } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool, withTx, type Pool } from '@twiggy/db';
import { startTestServer, type TestServer } from '../../../../packages/db/test/pgServer.ts';
import { start } from './helpers.ts';

const TOKEN = 'tg_user_dbtest_EEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEE';
let pgs: TestServer;
let url: string;
let pool: Pool;

beforeAll(async () => {
  pgs = await startTestServer();
  url = await pgs.newDatabase();
  pool = await createPool({ connectionString: url, driver: 'pg', max: 10 });
  await pool.query('CREATE TABLE spike_counter (id int PRIMARY KEY, n int NOT NULL)');
  await pool.query('INSERT INTO spike_counter VALUES (1, 0)');
  await pool.query('CREATE TABLE spike_cas (id int PRIMARY KEY, owner text)');
  await pool.query('INSERT INTO spike_cas VALUES (1, NULL)');
}, 120_000);
afterAll(async () => {
  await pool.end();
  await pgs.stop();
}, 60_000);

describe('interactive transactions through the shared pool', () => {
  it('20 parallel CAS attempts => exactly one winner', async () => {
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        withTx(
          async (tx) =>
            (
              await tx.query(
                'UPDATE spike_cas SET owner = $1 WHERE id = 1 AND owner IS NULL RETURNING id',
                [`w${i}`],
              )
            ).rowCount,
          { pool },
        ),
      ),
    );
    expect(results.filter((n) => n === 1)).toHaveLength(1);
    expect(results.filter((n) => n === 0)).toHaveLength(19);
  });

  it('20 parallel SELECT … FOR UPDATE read-modify-write increments lose no update', async () => {
    await Promise.all(
      Array.from({ length: 20 }, () =>
        withTx(
          async (tx) => {
            const { rows } = await tx.query('SELECT n FROM spike_counter WHERE id = 1 FOR UPDATE');
            await tx.query('UPDATE spike_counter SET n = $1 WHERE id = 1', [rows[0].n + 1]);
          },
          { pool },
        ),
      ),
    );
    expect((await pool.query('SELECT n FROM spike_counter')).rows[0].n).toBe(20);
  });

  it('pg_advisory_xact_lock serialises and is released at commit', async () => {
    const order: string[] = [];
    await Promise.all(
      ['a', 'b', 'c'].map((k) =>
        withTx(
          async (tx) => {
            await tx.query('SELECT pg_advisory_xact_lock(42)');
            order.push(`${k}-in`);
            await new Promise((r) => setTimeout(r, 30));
            order.push(`${k}-out`);
          },
          { pool },
        ),
      ),
    );
    for (let i = 0; i < order.length; i += 2)
      expect(order[i]!.slice(0, 1)).toBe(order[i + 1]!.slice(0, 1)); // never interleaved
  });

  it('a throwing transaction rolls back and the connection returns to the pool', async () => {
    await expect(
      withTx(
        async (tx) => {
          await tx.query('UPDATE spike_counter SET n = -1');
          throw new Error('boom');
        },
        { pool },
      ),
    ).rejects.toThrow('boom');
    expect((await pool.query('SELECT n FROM spike_counter')).rows[0].n).toBe(20);
    expect(pool.waitingCount).toBe(0);
  });
});

describe('MCP tool doing a transaction (spike_tx), 30 concurrent HTTP calls', () => {
  it('no lost updates across independent stateless requests', async () => {
    const srv = await start({ tokens: { [TOKEN]: { user_id: 'db' } }, pool });
    try {
      const before = (await pool.query('SELECT n FROM spike_counter')).rows[0].n as number;
      const client = new Client({ name: 'spike', version: '0' });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${srv.url}/mcp`), {
          requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } },
        }),
      );
      const out = await Promise.all(
        Array.from({ length: 30 }, () => client.callTool({ name: 'spike_tx', arguments: {} })),
      );
      expect(out.every((r) => !r.isError)).toBe(true);
      const values = out
        .map((r) => (r.structuredContent as { value: number }).value)
        .sort((a, b) => a - b);
      expect(values).toEqual(Array.from({ length: 30 }, (_, i) => before + 1 + i)); // each call saw a distinct, consecutive value
      await client.close();
    } finally {
      await srv.close();
    }
  });
});

describe('connection lifecycle and cleanup', () => {
  it('pool recovers after its backends are terminated (idle timeout / Neon scale-to-zero / restart)', async () => {
    const p = await createPool({ connectionString: url, driver: 'pg', max: 4 });
    await Promise.all(Array.from({ length: 4 }, () => p.query('SELECT pg_sleep(0.05)')));
    expect(p.totalCount).toBeGreaterThan(0);
    await pool.query(
      'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()',
    );
    await new Promise((r) => setTimeout(r, 200)); // let the idle-client 'error' events fire (handled, logged, not crashing)
    // first call after the kill must succeed within a couple of attempts; a fresh pool connection is made
    let ok = false;
    for (let i = 0; i < 3 && !ok; i++)
      ok = await p.query('SELECT 1 AS x').then(
        () => true,
        () => false,
      );
    expect(ok).toBe(true);
    await p.end();
    expect(p.totalCount).toBe(0);
  });

  it('pool.end() drains every connection (no leaked backends)', async () => {
    const p = await createPool({ connectionString: url, driver: 'pg', max: 5 });
    await Promise.all(Array.from({ length: 5 }, () => p.query('SELECT pg_sleep(0.05)')));
    await p.end();
    const { rows } = await pool.query(
      'SELECT count(*)::int AS c FROM pg_stat_activity WHERE datname = current_database()',
    );
    expect(rows[0].c).toBeLessThanOrEqual(1 + 10); // only the shared test pool remains
    expect(p.totalCount).toBe(0);
  });
});

describe('cold start of the real Node entry (spawned process)', () => {
  const run = async (env: Record<string, string>) => {
    const t0 = performance.now();
    const child = spawn(process.execPath, ['apps/server/spike/main.ts'], {
      env: { ...process.env, ...env, PORT: String(env.PORT) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    const get = async (path: string, init?: RequestInit) => {
      for (;;) {
        try {
          return await fetch(`http://127.0.0.1:${env.PORT}${path}`, init);
        } catch {
          if (performance.now() - t0 > 20_000) throw new Error(`no start: ${out}`);
          await new Promise((r) => setTimeout(r, 25));
        }
      }
    };
    return { child, get, t0, out: () => out };
  };

  it('starts, answers /healthz and a tool call, and exits 0 on SIGTERM; cold start is measured', async () => {
    const port = 38000 + Math.floor(Math.random() * 1000);
    const { child, get, t0, out } = await run({
      PORT: String(port),
      SPIKE_TOKEN: TOKEN,
      DATABASE_URL: url,
    });
    try {
      expect((await get('/healthz')).status).toBe(200);
      const tHealth = performance.now() - t0;
      const res = await get('/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${TOKEN}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'spike_tx', arguments: {} },
        }),
      });
      const tTx = performance.now() - t0;
      expect(res.status).toBe(200);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect(((await res.json()) as any).result.structuredContent.value).toBeGreaterThan(0);
      console.log(
        `[cold-start local] process start -> /healthz ${tHealth.toFixed(0)} ms; -> first DB tool call ${tTx.toFixed(0)} ms`,
      );
      expect(tTx).toBeLessThan(10_000); // T05 target for the first request
      expect(out()).not.toContain(TOKEN); // tokens are never logged
      expect(out()).not.toContain(new URL(url).password);
    } finally {
      const exited = new Promise<number | null>((r) => child.once('exit', (c) => r(c)));
      child.kill('SIGTERM');
      const code = await Promise.race([
        exited,
        new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), 5000)),
      ]);
      if (code === 'timeout') child.kill('SIGKILL');
      // On Windows SIGTERM terminates the process abruptly (exit code null); on POSIX the handler gives 0.
      expect(code === 0 || code === null).toBe(true);
    }
  }, 40_000);
});
