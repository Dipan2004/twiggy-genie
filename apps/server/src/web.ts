import { join } from 'node:path';
import { serveStatic } from '@hono/node-server/serve-static';
import type { Hono } from 'hono';

/** Never answered with the page: an unknown API path stays a JSON 404, and a missing asset is not HTML. */
const NOT_A_PAGE = /^\/(api|mcp|healthz|assets)(\/|$)|\.[^/]+$/;

/** Serves the built web app on `app`. Register after every API route. Any other GET path is the page itself. */
export function serveWeb(app: Hono, root: string): void {
  app.use(
    '*',
    serveStatic({
      root,
      // Vite puts a content hash in every /assets name; the page itself must be revalidated so a deploy is picked up.
      onFound: (_path, c) =>
        c.header(
          'cache-control',
          c.req.path.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
        ),
    }),
  );
  const page = serveStatic({
    path: join(root, 'index.html'),
    onFound: (_path, c) => c.header('cache-control', 'no-cache'),
  });
  app.get('*', (c, next) => (NOT_A_PAGE.test(c.req.path) ? next() : page(c, next)));
}
