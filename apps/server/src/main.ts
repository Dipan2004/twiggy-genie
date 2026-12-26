/** Node entry. Not used on serverless hosts, which import `createApp` and expose `app.fetch`. */
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { closePool, getPool } from '@twiggy/db';
import { createLlm, llmConfigFromEnv, type Llm } from '@twiggy/llm';
import pino from 'pino';
import { createApp } from './app.js';
import { logFields } from './requestLog.js';
import { assertArgon2Available } from './auth/crypto.js';
import { assertHasherWorks, createHasher } from './auth/hasher.js';
import { loadServerConfig } from './config.js';

await assertArgon2Available(); // fail closed: never start on a runtime that cannot hash passwords
const logger = pino({ level: process.env.LOG_LEVEL ?? 'info', mixin: logFields });
const config = loadServerConfig();
const hasher = createHasher(config.hashMaxInFlight, config.hashMaxQueue, { logger });
await assertHasherWorks(hasher); // and never without the worker that does it
// The Genie's model comes from LLM_CHAIN (e.g. sarvam-v2:sarvam-105b). Without it only /api/chat is unavailable.
let llm: Llm | undefined;
try {
  llm = createLlm(llmConfigFromEnv());
} catch (e) {
  logger.warn({ reason: (e as Error).message }, 'LLM_CHAIN not usable: /api/chat will answer 503');
}
// apps/server/dist -> apps/web/dist: one process serves the API, /mcp and the web app.
const webDist = fileURLToPath(new URL('../../web/dist', import.meta.url));
const webRoot = existsSync(`${webDist}/index.html`) ? webDist : undefined;
if (!webRoot) logger.warn('apps/web/dist is not built: serving the API only (run pnpm build)');
const app = createApp({ pool: await getPool(), config, logger, hasher, llm, webRoot });
// Render looks for the open port on 0.0.0.0; Node's own default is `::`
const server = serve(
  { fetch: app.fetch, hostname: '0.0.0.0', port: Number(process.env.PORT ?? 3000) },
  (i) => logger.info({ address: i.address, port: i.port }, 'listening'),
);
const stop = () =>
  server.close(
    () =>
      void app
        .close()
        .then(() => closePool())
        .finally(() => process.exit(0)),
  );
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
