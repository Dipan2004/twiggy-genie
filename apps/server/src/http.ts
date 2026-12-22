/** Small HTTP helpers shared by the routes: error shape, bounded JSON body, client IP. */
import type { Context } from 'hono';
import type { ZodType } from 'zod';

export class HttpError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 413 | 415 | 429 | 503,
    readonly code: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
  }
}

export const errorBody = (code: string, message: string, extra: Record<string, unknown> = {}) => ({
  error: { code, message, ...extra },
});

export const MAX_JSON_BYTES = 16 * 1024;

/** Reads at most MAX_JSON_BYTES (also when chunked), requires application/json, parses; throws HttpError. */
export async function readJson(c: Context): Promise<unknown> {
  if (!(c.req.header('content-type') ?? '').toLowerCase().startsWith('application/json'))
    throw new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/json');
  const reader = c.req.raw.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_JSON_BYTES) {
      await reader.cancel();
      throw new HttpError(
        413,
        'BODY_TOO_LARGE',
        `Request body must not exceed ${MAX_JSON_BYTES} bytes`,
      );
    }
    chunks.push(value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'INVALID_JSON', 'Request body is not valid JSON');
  }
}

/** Parse with a Zod schema; the 400 lists paths and messages, never the submitted values. */
export function parse<T>(schema: ZodType<T>, input: unknown): T {
  const r = schema.safeParse(input);
  if (r.success) return r.data;
  throw new HttpError(400, 'VALIDATION', 'Invalid request', {
    issues: r.error.issues
      .slice(0, 20)
      .map((i) => ({ path: i.path.join('.'), message: i.message })),
  });
}

/** Best-effort client IP for rate-limit keys only (spoofable; per-account limits do not depend on it). */
export const clientIp = (c: Context): string =>
  (c.req.header('x-forwarded-for') ?? '').split(',')[0]?.trim().slice(0, 64) ||
  c.req.header('x-real-ip')?.slice(0, 64) ||
  'unknown';
