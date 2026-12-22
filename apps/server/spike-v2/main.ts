/** SPIKE (T05 follow-up): Node entry for the v2 spike. Not application code. */
import { serve } from '@hono/node-server';
import { closePool, getPool } from '@twiggy/db';
import { createSpikeV2App } from './app.ts';

const port = Number(process.env.PORT ?? 3000);
const tokens = process.env.SPIKE_TOKEN
  ? { [process.env.SPIKE_TOKEN]: { user_id: process.env.SPIKE_USER ?? 'spike-user' } }
  : {};
const pool = process.env.DATABASE_URL ? await getPool() : undefined;
const { app, close } = createSpikeV2App({
  tokens,
  pool,
  allowedOrigins: (process.env.ALLOWED_ORIGINS ?? '').split(',').filter(Boolean),
});
const server = serve({ fetch: app.fetch, port }, (i) =>
  console.log(`spike-v2 listening on :${i.port}`),
);
const stop = () =>
  void close().finally(() => server.close(() => void closePool().finally(() => process.exit(0))));
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
