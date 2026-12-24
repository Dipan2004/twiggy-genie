/** Node entry. Not used on serverless hosts, which import `createApp` and expose `app.fetch`. */
import { serve } from '@hono/node-server';
import { closePool, getPool } from '@twiggy/db';
import { createLlm, llmConfigFromEnv, type Llm } from '@twiggy/llm';
import pino from 'pino';
import { createApp } from './app.js';
import { assertArgon2Available } from './auth/crypto.js';
import { loadServerConfig } from './config.js';

await assertArgon2Available(); // fail closed: never start on a runtime that cannot hash passwords
const logger = pino({ level: process.env.LOG_LEVEL ?? 'info' });
// The Genie's model comes from LLM_CHAIN (e.g. sarvam-v2:sarvam-105b). Without it only /api/chat is unavailable.
let llm: Llm | undefined;
try {
  llm = createLlm(llmConfigFromEnv());
} catch (e) {
  logger.warn({ reason: (e as Error).message }, 'LLM_CHAIN not usable: /api/chat will answer 503');
}
const app = createApp({ pool: await getPool(), config: loadServerConfig(), logger, llm });
const server = serve({ fetch: app.fetch, port: Number(process.env.PORT ?? 3000) }, (i) =>
  logger.info({ port: i.port }, 'listening'),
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
