/** T06 test harness: real PostgreSQL 17 (embedded), the real schema + dataset, the real Hono app (in-process). */
import { createPool, importDataset, loadDataset, migrate, type Pool } from '@twiggy/db';
import pino from 'pino';
import { startTestServer, type TestServer } from '../../../packages/db/test/pgServer.ts';
import { createApp, type AppDeps } from '../src/app.ts';
import type { ToolHandlers } from '../src/mcp/registry.ts';
import { bearerAuth } from '../src/middleware/auth.ts';
import { logFields } from '../src/requestLog.ts';
import { loadServerConfig, type ServerConfig } from '../src/config.ts';

export interface Harness {
  pool: Pool;
  app: ReturnType<typeof createApp>;
  logs: string[];
  config: ServerConfig;
  stop(): Promise<void>;
}

let server: TestServer | undefined;
let seeded: Awaited<ReturnType<typeof loadDataset>> | undefined;

export async function harness(
  env: Record<string, string> = {},
  handlers?: Partial<ToolHandlers>,
  extra: Partial<AppDeps> = {},
): Promise<Harness> {
  server ??= await startTestServer();
  const pool = await createPool({
    connectionString: await server.newDatabase(),
    driver: 'pg',
    max: 8,
  });
  await migrate(pool);
  seeded ??= await loadDataset();
  await importDataset(pool, seeded.dataset, seeded.sha256);
  const logs: string[] = [];
  const logger = pino(
    { level: 'debug', mixin: logFields },
    { write: (s: string) => void logs.push(s) },
  );
  const config = loadServerConfig({
    ALLOWED_ORIGINS: 'https://app.example',
    SIGNUP_IP_LIMIT: '100000',
    ...env,
  });
  // the Genie reaches /mcp over HTTP: here the request goes straight into this app (still a real HTTP request/response)
  const mcpFetch = ((u: string | URL | Request, i?: RequestInit) =>
    app.fetch(new Request(u, i))) as typeof fetch;
  const app: ReturnType<typeof createApp> = createApp({
    pool,
    config,
    logger,
    handlers,
    mcpFetch,
    ...extra,
  });
  // Test-only probe of the bearer plane (T07 mounts the same middleware on /mcp).
  app.get('/_test/bearer', bearerAuth(pool), (c) => c.json({ user_id: c.get('userId') }));
  app.get('/_test/bearer-scoped', bearerAuth(pool, { scope: 'admin:x' }), (c) =>
    c.json({ ok: true }),
  );
  return {
    pool,
    app,
    logs,
    config,
    stop: async () => {
      await pool.end();
    },
  };
}

export async function stopServer(): Promise<void> {
  await server?.stop();
  server = undefined;
}

export interface Res {
  status: number;
  headers: Headers;
  json: any; // eslint-disable-line @typescript-eslint/no-explicit-any
  text: string;
}

export async function call(
  h: Harness,
  method: string,
  path: string,
  opts: {
    body?: unknown;
    raw?: string;
    headers?: Record<string, string>;
    cookie?: string;
    csrf?: string;
  } = {},
): Promise<Res> {
  const headers: Record<string, string> = { ...opts.headers };
  const payload = opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body));
  if (payload !== undefined && !('content-type' in headers))
    headers['content-type'] = 'application/json';
  if (opts.cookie) headers.cookie = `tg_session=${opts.cookie}`;
  if (opts.csrf) headers['x-csrf-token'] = opts.csrf;
  const res = await h.app.request(path, { method, headers, body: payload });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: res.status, headers: res.headers, json, text } as Res;
}

/** What a tool answered: structuredContent of a success, or the JSON in the text of a refusal (which has no structuredContent). */
export function toolBody<T>(r: {
  isError?: unknown;
  structuredContent?: unknown;
  content?: unknown;
}): T {
  if (!r.isError) return r.structuredContent as T;
  if (r.structuredContent !== undefined)
    throw new Error('a refusal must not have structuredContent');
  return JSON.parse((r.content as { text: string }[])[0]!.text) as T;
}

/** Value of the tg_session cookie set by a response (undefined if none). */
export const sessionCookie = (r: Res): string | undefined =>
  /tg_session=([^;]*)/.exec(r.headers.get('set-cookie') ?? '')?.[1];

export const goodSignup = (over: Record<string, unknown> = {}) => ({
  email: 'asha@example.com',
  password: 'correct horse battery',
  delivery_address: '12 MG Road, Indiranagar',
  city: 'Bengaluru',
  diet: 'veg',
  allergens: ['peanut'],
  budget_inr: 500,
  ...over,
});

export async function signup(h: Harness, over: Record<string, unknown> = {}) {
  const r = await call(h, 'POST', '/api/auth/signup', { body: goodSignup(over) });
  if (r.status !== 201) throw new Error(`signup failed ${r.status} ${r.text}`);
  return {
    res: r,
    sid: sessionCookie(r)!,
    csrf: r.json.csrf_token as string,
    id: r.json.user.id as string,
  };
}
