/** SPIKE (T05): Node entry, the shape a Render/Node host runs. Not application code. */
import { serve } from '@hono/node-server';
import { closePool, getPool } from '@twiggy/db';
import { createSpikeApp } from './app.ts';

const port = Number(process.env.PORT ?? 3000);
const tokens = process.env.SPIKE_TOKEN
  ? { [process.env.SPIKE_TOKEN]: { user_id: process.env.SPIKE_USER ?? 'spike-user' } }
  : {};
const pool = process.env.DATABASE_URL ? await getPool() : undefined;
const server = serve(
  {
    fetch: createSpikeApp({
      tokens,
      pool,
      allowedOrigins: (process.env.ALLOWED_ORIGINS ?? '').split(',').filter(Boolean),
    }).fetch,
    port,
  },
  (i) => console.log(`spike listening on :${i.port}`),
);

const stop = () => {
  server.close(() => void closePool().finally(() => process.exit(0)));
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
