/** T14: what callers and the log see when the database cannot be reached, or hangs up half-way; and one log line per request. */
import { createPool, withTx, type Pool } from '@twiggy/db';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { call, harness, stopServer, type Harness } from './helpers.ts';

let h: Harness;
let dead: Pool;
let down: Harness; // the same app with no database behind it
let token = '';
const mcp = (x: Harness, name: string, args: object = {}, headers: Record<string, string> = {}) =>
  call(x, 'POST', '/mcp', {
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  });
const lines = (x: Harness) =>
  x.logs.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.msg === 'request');

beforeAll(async () => {
  h = await harness(
    {},
    {
      view_cart: (async (_: unknown, ctx: { pool: Pool }) =>
        withTx((tx) => tx.query('SELECT pg_terminate_backend(pg_backend_pid())'), {
          pool: ctx.pool,
        })) as never,
    },
  );
  token = (await call(h, 'POST', '/api/eval/token', { body: { diet: 'nonveg' } })).json.token;
  expect(token).toBeTruthy();
  dead = await createPool({
    connectionString: 'postgres://someone:hunter2@127.0.0.1:1/nowhere',
    driver: 'pg',
    max: 2,
  });
  down = await harness({}, undefined, { pool: dead });
}, 180_000);
afterAll(async () => {
  await dead?.end();
  await down?.stop();
  await h?.stop();
  await stopServer();
});

it('no database: 503 with Retry-After on every plane, /healthz still answers, nothing about the database leaks', async () => {
  const sid = 'a'.repeat(43);
  const answers = [
    await mcp(down, 'search_restaurants'),
    await call(down, 'POST', '/api/eval/token', { body: { diet: 'nonveg' } }),
    await call(down, 'GET', '/api/web/cart', { cookie: sid }),
    await call(down, 'GET', '/api/cart', { headers: { authorization: `Bearer ${token}` } }),
  ];
  for (const r of answers) {
    expect(r).toMatchObject({ status: 503, json: { error: { code: 'DB_BUSY' } } });
    expect(r.headers.get('retry-after')).toBe('2');
    expect(r.text).not.toMatch(/ECONN|127\.0\.0\.1|postgres|nowhere/);
  }
  expect((await call(down, 'GET', '/healthz')).status).toBe(200);
  const log = down.logs.join('\n');
  expect(log).toContain('database unavailable');
  expect(log).not.toMatch(/hunter2|nowhere|unhandled error/);
});

it('a connection lost inside a tool is a retryable error, and the next call works', async () => {
  const lost = await mcp(h, 'view_cart');
  expect(lost.status).toBe(200);
  expect(lost.text).toMatch(/retryable\\*":true/);
  expect(lost.text).not.toMatch(/terminat|57P01/);
  expect((await mcp(h, 'search_restaurants')).text).not.toMatch(/isError\\*":true/);
});

it('one line per request, /mcp too: our own id (also in the header), the tool, and no value the caller sent', async () => {
  h.logs.length = 0;
  const r = await mcp(
    h,
    'search_restaurants',
    { query: 'secret-dosa' },
    { 'x-request-id': 'forged' },
  );
  const id = r.headers.get('x-request-id');
  expect(id).toMatch(/^[0-9a-f-]{36}$/);
  expect(lines(h)).toEqual([
    expect.objectContaining({
      request_id: id,
      method: 'POST',
      path: '/mcp',
      status: 200,
      tool: 'search_restaurants',
      ms: expect.any(Number),
    }),
  ]);
  const other = await call(h, 'GET', '/api/nothing?email=a@example.com');
  expect(lines(h)[1]).toMatchObject({ request_id: other.headers.get('x-request-id'), status: 404 });
  expect(lines(h)[1]).not.toHaveProperty('tool');
  expect(h.logs.join('\n')).not.toMatch(new RegExp(`secret-dosa|forged|example\\.com|${token}`));
});
