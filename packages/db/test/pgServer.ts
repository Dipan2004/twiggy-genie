import EmbeddedPostgres from 'embedded-postgres';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';

export interface TestServer {
  /** Fresh empty database on a real Postgres; returns its URL. */
  newDatabase(): Promise<string>;
  stop(): Promise<void>;
}

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

/**
 * TEST_DATABASE_URL (any Postgres 15+ superuser URL) => use it and create throwaway databases on it.
 * Otherwise start a real, disposable Postgres 17 (embedded-postgres) in a temp dir on a free port.
 */
export async function startTestServer(): Promise<TestServer> {
  let adminUrl = process.env.TEST_DATABASE_URL;
  let embedded: EmbeddedPostgres | undefined;
  let dir: string | undefined;
  if (!adminUrl) {
    dir = await mkdtemp(join(tmpdir(), 'tg-pg-'));
    const port = await freePort();
    embedded = new EmbeddedPostgres({ databaseDir: join(dir, 'data'), user: 'postgres', password: 'pw', port, persistent: false, onLog: () => {}, onError: () => {}, initdbFlags: ['--encoding=UTF8', '--locale=C'] });
    await embedded.initialise();
    await embedded.start();
    adminUrl = `postgres://postgres:pw@127.0.0.1:${port}/postgres`;
  }
  let n = 0;
  return {
    async newDatabase() {
      const name = `tg_test_${process.pid}_${Date.now()}_${n++}`;
      // Not a Pool: pool.end() resolves before the socket has closed, so stop() could shut Postgres down
      // under it, and the 57P01 message then failed the run as an uncaught error. client.end() waits.
      const admin = new pg.Client({ connectionString: adminUrl });
      await admin.connect();
      try {
        await admin.query(`CREATE DATABASE ${name}`);
      } finally {
        await admin.end();
      }
      const u = new URL(adminUrl);
      u.pathname = `/${name}`;
      return u.toString();
    },
    async stop() {
      if (embedded) await embedded.stop();
      if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); // Windows holds files briefly after pg stops
    },
  };
}
