/** T18: one process serves the web app, and the page never hides an API, /mcp or health route. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Pool } from '@twiggy/db';
import pino from 'pino';
import { afterAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { loadServerConfig } from '../src/config.ts';

const dir = mkdtempSync(join(tmpdir(), 'twiggy-web-'));
const root = join(dir, 'dist');
mkdirSync(join(root, 'assets'), { recursive: true });
writeFileSync(join(root, 'index.html'), '<!doctype html><div id="root"></div>');
writeFileSync(join(root, 'assets', 'index-abc123.js'), 'export {}');
writeFileSync(join(dir, 'secret.txt'), 'outside the web root');
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const pool = new Proxy({} as Pool, {
  get: () => {
    throw new Error('the database must not be touched');
  },
});
const app = createApp({
  pool,
  config: loadServerConfig({}),
  logger: pino({ level: 'silent' }),
  webRoot: root,
});

it('T15 security headers are on the page, the assets, the API, /mcp and errors', async () => {
  for (const path of ['/', '/assets/index-abc123.js', '/healthz', '/mcp', '/api/nothing']) {
    const { headers } = await app.request(path);
    expect(headers.get('content-security-policy'), path).toBe(
      "default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    );
    expect(headers.get('x-frame-options')).toBe('DENY');
    expect(headers.get('x-content-type-options')).toBe('nosniff');
    expect(headers.get('strict-transport-security')).toMatch(/max-age=\d{7,}/);
    expect(headers.get('referrer-policy')).toBe('no-referrer');
  }
});

describe('T18 web app hosting', () => {
  it.each(['/', '/index.html', '/orders', '/some/deep/path?x=1', '/apiary'])(
    'GET %s is the page, always revalidated',
    async (path) => {
      const r = await app.request(path);
      expect(r.status).toBe(200);
      expect(r.headers.get('content-type')).toMatch(/^text\/html/);
      expect(r.headers.get('cache-control')).toBe('no-cache');
      expect(await r.text()).toContain('id="root"');
    },
  );

  it('hashed assets are cached for good', async () => {
    const r = await app.request('/assets/index-abc123.js');
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toMatch(/javascript/);
    expect(r.headers.get('cache-control')).toContain('immutable');
  });

  it.each([
    '/api',
    '/api/nope',
    '/api/auth/nope',
    '/mcp/nope',
    '/healthz/x',
    '/assets/gone.js',
    '/favicon.ico',
  ])('GET %s stays a JSON 404', async (path) => {
    const r = await app.request(path);
    expect(r.status).toBe(404);
    expect(await r.json()).toMatchObject({ error: { code: 'NOT_FOUND' } });
  });

  it('the health check, /mcp and other methods are not taken over', async () => {
    expect(await (await app.request('/healthz')).json()).toEqual({ ok: true });
    expect((await app.request('/mcp')).status).toBe(405);
    expect((await app.request('/mcp', { method: 'POST', body: '{}' })).status).toBe(401);
    expect((await app.request('/orders', { method: 'POST' })).status).toBe(404);
  });

  it.each([
    '/..%2fsecret.txt',
    '/%2e%2e/secret.txt',
    '/..%5csecret.txt',
    '/assets/..%2f..%2fsecret.txt',
  ])('GET %s cannot leave the web root', async (path) => {
    expect(await (await app.request(path)).text()).not.toContain('outside');
  });

  it('uses the public URL Render provides unless APP_ORIGIN is set', () => {
    const render = { RENDER_EXTERNAL_URL: 'https://twiggy.onrender.com' };
    expect(loadServerConfig(render)).toMatchObject({
      allowedOrigins: ['https://twiggy.onrender.com'],
      secureCookies: true,
    });
    expect(loadServerConfig({ ...render, APP_ORIGIN: 'https://a.example' }).allowedOrigins).toEqual(
      ['https://a.example'],
    );
  });
});
