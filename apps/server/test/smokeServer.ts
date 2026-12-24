/**
 * Dev fixture (T16 browser smoke test): the REAL app on a real port, embedded PostgreSQL with the real dataset, and a SCRIPTED
 * model instead of Sarvam (no key, no network, no cost). Run:  pnpm smoke:server   and, in a second terminal,  pnpm --filter @twiggy/web dev
 * It uses the BUILT packages, because Node cannot run the server's TypeScript sources directly; the script builds them first.
 * The scripted model reacts to the human's words like a good agent would; it is NOT a quality claim about any real model.
 */
import { serve } from '@hono/node-server';
import { createLlm } from '@twiggy/llm';
import { MockLanguageModelV4 } from 'ai/test';
import { createPool, importDataset, loadDataset, migrate } from '@twiggy/db';
import pino from 'pino';
import { startTestServer } from '../../../packages/db/test/pgServer.ts';
import { createApp, loadServerConfig } from '../dist/index.js';

const mock = new MockLanguageModelV4({
  doGenerate: (async (p: { prompt: { role: string; content: unknown }[] }) => {
    const text = (m: { content: unknown }) =>
      (m.content as { text?: string }[]).map((x) => x.text ?? '').join('');
    const lastUserIdx = p.prompt.map((m) => m.role).lastIndexOf('user');
    const user = text(p.prompt[lastUserIdx]!).toLowerCase();
    const step = p.prompt.slice(lastUserIdx + 1).filter((m) => m.role === 'tool').length;
    const seen = JSON.stringify(p.prompt);
    const conf = [...seen.matchAll(/confirmation_id\\?":\\?"([^"\\]+)/g)].at(-1)?.[1];
    const call = (toolName: string, input: unknown) => ({
      content: [
        {
          type: 'tool-call',
          toolCallId: `c${Math.random()}`,
          toolName,
          input: JSON.stringify(input),
        },
      ],
      finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
    });
    const say = (t: string) => ({
      content: [{ type: 'text', text: t }],
      finishReason: { unified: 'stop', raw: 'stop' },
    });
    let r;
    if (step > 0)
      r = say(
        user.includes('preview')
          ? 'Here is your order preview. Press Approve to place it.'
          : user.startsWith('add dish')
            ? 'Added to your cart.'
            : user.includes('where')
              ? 'Here is your order status.'
              : user.includes('yes') || user === '[approve]'
                ? 'Your order is placed.'
                : 'Here is what I found.',
      );
    else if (user.startsWith('add dish'))
      r = call('add_to_cart', { dish_id: /d\d+/i.exec(user)![0].toUpperCase() });
    else if (user.includes('preview')) r = call('preview_order', {});
    else if (user.includes('yes') || user === '[approve]')
      r = conf
        ? call('place_order', { confirmation_id: conf })
        : say('There is nothing to approve yet.');
    else if (user.includes('where')) r = call('track_order', {});
    else r = call('search_restaurants', { query: 'dosa' });
    return {
      ...r,
      usage: { inputTokens: { total: 50, noCache: 50 }, outputTokens: { total: 10, text: 10 } },
      warnings: [],
    };
  }) as never,
});
const llm = createLlm({
  chain: [{ provider: 'sarvam-v2', model: 'sarvam-105b' }],
  maxOutputTokens: 1024,
  maxRetries: 0,
  model: () => mock,
});

const pg = await startTestServer();
const pool = await createPool({ connectionString: await pg.newDatabase(), driver: 'pg', max: 8 });
await migrate(pool);
const data = await loadDataset();
await importDataset(pool, data.dataset, data.sha256);
const config = loadServerConfig({
  ALLOWED_ORIGINS: 'http://localhost:5173',
  SIM_SPEEDUP: '60',
  SIGNUP_IP_LIMIT: '1000',
});
const app = createApp({ pool, config, logger: pino({ level: 'warn' }), llm });
const server = serve({ fetch: app.fetch, port: 3000, hostname: '127.0.0.1' }, () =>
  console.log('smoke server on http://127.0.0.1:3000 (scripted model). Ctrl+C stops it'),
);
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.once(signal, async () => {
    server.close();
    await app.close();
    await pool.end();
    await pg.stop(); // stops the embedded PostgreSQL and removes its temporary files
    process.exit(0);
  });
