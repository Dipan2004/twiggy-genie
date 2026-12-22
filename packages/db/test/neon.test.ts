/**
 * T05: exercises the REAL @neondatabase/serverless WebSocket Pool (the Vercel driver) through createPool.
 * No Neon account: a local ws<->TCP bridge plays the role of Neon's wsproxy in front of a real Postgres.
 * This proves driver wiring, interactive transactions, rollback and CAS over WebSocket.
 * It does NOT prove: Neon TLS/SNI, Neon's pooler (pgbouncer) semantics, or real network latency.
 */
import { neonConfig } from '@neondatabase/serverless';
import { connect } from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { createPool, withTx, type Pool } from '../src/index.js';
import { startTestServer, type TestServer } from './pgServer.js';

let pgs: TestServer;
let wss: WebSocketServer;
let pool: Pool;

beforeAll(async () => {
  pgs = await startTestServer();
  const url = new URL(await pgs.newDatabase());
  wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((r) => wss.once('listening', r));
  wss.on('connection', (ws) => {
    const tcp = connect(Number(url.port), url.hostname);
    const pending: Buffer[] = [];
    let open = false;
    tcp.once('connect', () => {
      open = true;
      for (const b of pending) tcp.write(b);
    });
    ws.on('message', (d) => {
      const b = Buffer.isBuffer(d) ? d : Buffer.concat(d as Buffer[]);
      if (open) tcp.write(b);
      else pending.push(b);
    });
    tcp.on('data', (d) => ws.send(d));
    tcp.on('close', () => ws.close());
    tcp.on('error', () => ws.terminate());
    ws.on('close', () => tcp.destroy());
    ws.on('error', () => tcp.destroy());
  });
  const wsPort = (wss.address() as AddressInfo).port;
  neonConfig.webSocketConstructor = WebSocket;
  neonConfig.useSecureWebSocket = false;
  neonConfig.pipelineConnect = false;
  neonConfig.wsProxy = () => `127.0.0.1:${wsPort}`;
  pool = await createPool({ connectionString: url.toString(), driver: 'neon', max: 8 });
  await pool.query('CREATE TABLE cas (id int PRIMARY KEY, owner text)');
  await pool.query('INSERT INTO cas VALUES (1, NULL)');
}, 120_000);

afterAll(async () => {
  await pool?.end();
  await new Promise((r) => wss?.close(r));
  await pgs?.stop();
}, 60_000);

describe('Neon WebSocket pool (local wsproxy bridge)', () => {
  it('really is the Neon driver, and queries work', async () => {
    expect(pool.constructor.name).toBe('NeonPool'); // the class createPool builds for driver=neon
    const r = await pool.query('SELECT 1 AS x');
    expect(r.rows[0].x).toBe(1);
  });

  it('withTx commits and rolls back over WebSocket', async () => {
    await pool.query('CREATE TABLE t (n int)');
    await withTx((tx) => tx.query('INSERT INTO t VALUES (1)'), { pool });
    await expect(
      withTx(async (tx) => {
        await tx.query('INSERT INTO t VALUES (2)');
        throw new Error('boom');
      }, { pool }),
    ).rejects.toThrow('boom');
    expect((await pool.query('SELECT n FROM t')).rows).toEqual([{ n: 1 }]);
  });

  it('20 parallel CAS attempts => exactly one winner (advisory xact lock + UPDATE)', async () => {
    const res = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        withTx(async (tx) => {
          await tx.query('SELECT pg_advisory_xact_lock(7)');
          return (await tx.query('UPDATE cas SET owner = $1 WHERE id = 1 AND owner IS NULL RETURNING id', [`w${i}`])).rowCount;
        }, { pool }),
      ),
    );
    expect(res.filter((n) => n === 1)).toHaveLength(1);
  });

  it('pool.end() closes every WebSocket connection', async () => {
    const before = wss.clients.size;
    expect(before).toBeGreaterThan(0);
    await pool.end();
    await new Promise((r) => setTimeout(r, 200));
    expect(wss.clients.size).toBe(0);
    pool = await createPool({ connectionString: 'postgres://x:y@127.0.0.1:1/z', driver: 'neon', max: 1 }); // so afterAll's end() is safe
  });
});
