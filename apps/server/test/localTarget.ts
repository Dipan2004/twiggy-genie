/**
 * T12: a disposable local deployment for the black-box suites in tests/: real Postgres 17 (embedded), the real schema and
 * dataset, the real app served over real HTTP on two ports (two instances sharing one database, for P0-08c).
 */
import { serve } from '@hono/node-server';
import { createPool, importDataset, loadDataset, migrate } from '@twiggy/db';
import pino from 'pino';
import { startTestServer } from '../../../packages/db/test/pgServer.ts';
import { createApp } from '../src/app.ts';
import { loadServerConfig } from '../src/config.ts';

export interface LocalTarget {
  baseUrl: string;
  baseUrl2: string;
  databaseUrl: string;
  stop(): Promise<void>;
}

export async function startLocalTarget(env: Record<string, string> = {}): Promise<LocalTarget> {
  const pg = await startTestServer();
  const databaseUrl = await pg.newDatabase();
  const setup = await createPool({ connectionString: databaseUrl, driver: 'pg', max: 2 });
  await migrate(setup);
  const ds = await loadDataset();
  await importDataset(setup, ds.dataset, ds.sha256);
  await setup.end();

  const logger = pino({ level: 'silent' });
  const config = loadServerConfig({
    ALLOWED_ORIGINS: 'https://app.example',
    SIGNUP_IP_LIMIT: '100000',
    ...env,
  });
  const instances = await Promise.all(
    [0, 1].map(async () => {
      const pool = await createPool({ connectionString: databaseUrl, driver: 'pg', max: 10 });
      const app = createApp({ pool, config, logger });
      const server = await new Promise<ReturnType<typeof serve>>((resolve) => {
        const s = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, () => resolve(s));
      });
      return {
        pool,
        app,
        server,
        url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      };
    }),
  );
  return {
    baseUrl: instances[0]!.url,
    baseUrl2: instances[1]!.url,
    databaseUrl,
    async stop() {
      for (const i of instances) {
        (i.server as { closeAllConnections?: () => void }).closeAllConnections?.();
        await new Promise<void>((r) => i.server.close(() => r()));
        await i.app.close();
        await i.pool.end();
      }
      await pg.stop();
    },
  };
}
