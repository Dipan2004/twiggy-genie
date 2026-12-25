/**
 * /api/auth/tokens: a signed-in person's own MCP tokens for clients such as Claude Code, Cursor or MCP Inspector (T11).
 * Cookie plane only, so a token can never mint, list or revoke tokens. The raw token is in the 201 body and nowhere else.
 */
import type { Pool } from '@twiggy/db';
import { Hono } from 'hono';
import { z } from 'zod';
import { allow, createMcpToken, listMcpTokens, revokeMcpToken } from '../auth/store.js';
import type { ServerConfig } from '../config.js';
import { HttpError, parse, readJson } from '../http.js';
import { cookieAuth, originCheck, type Env } from '../middleware/auth.js';

export const MCP_TOKEN_DAYS = 30;
export const MAX_ACTIVE_MCP_TOKENS = 5;
export const MCP_TOKENS_PER_HOUR = 10;

/** Control characters, line separators, and the marks that reorder text on screen. */
const UNPRINTABLE = /[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u;
const createSchema = z.strictObject({
  label: z
    .string()
    .transform((s) => s.trim())
    .pipe(
      z
        .string()
        .min(1, 'label must not be blank')
        .max(60, 'label must be at most 60 characters')
        .refine((s) => !UNPRINTABLE.test(s), 'label must not contain control characters'),
    )
    .optional(),
});

export function tokenRoutes(pool: Pool, config: ServerConfig): Hono<Env> {
  const app = new Hono<Env>();
  app.use('*', originCheck(config));

  app.get('/', cookieAuth(pool, { csrf: false }), async (c) =>
    c.json({ tokens: await listMcpTokens(pool, c.get('userId')) }),
  );

  app.post('/', cookieAuth(pool, { csrf: true }), async (c) => {
    const userId = c.get('userId');
    const { label } = parse(createSchema, await readJson(c));
    if (!(await allow(pool, `mcp-token:user:${userId}`, MCP_TOKENS_PER_HOUR, 3600)))
      throw new HttpError(
        429,
        'RATE_LIMITED',
        'Too many tokens created; try again later',
        {},
        { 'retry-after': '3600' },
      );
    const created = await createMcpToken(
      pool,
      userId,
      label ?? null,
      MCP_TOKEN_DAYS,
      MAX_ACTIVE_MCP_TOKENS,
    );
    if (!created)
      throw new HttpError(
        409,
        'TOKEN_LIMIT',
        `You already have ${MAX_ACTIVE_MCP_TOKENS} active tokens; revoke one first`,
      );
    return c.json(created, 201);
  });

  // someone else's token, an unknown id, one already revoked and a malformed id all look the same
  app.delete('/:id', cookieAuth(pool, { csrf: true }), async (c) => {
    const id = z.uuid().safeParse(c.req.param('id'));
    if (!id.success || !(await revokeMcpToken(pool, c.get('userId'), id.data)))
      throw new HttpError(404, 'NOT_FOUND', 'No such token');
    return c.json({ ok: true });
  });

  return app;
}
