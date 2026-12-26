/** Small HTTP helpers shared by the routes: error shape, bounded JSON body, client IP. */
import { isIP } from 'node:net';
import { getConnInfo } from '@hono/node-server/conninfo';
import type { Context } from 'hono';
import type { ZodType } from 'zod';
import type { TrustProxy } from './config.js';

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

export const BAD_TEXT = 'text must not contain a NUL character or a broken Unicode character';

/**
 * A NUL character or half of an emoji (a lone surrogate) anywhere in parsed JSON, keys included. PostgreSQL cannot store either.
 * No recursion: a client sets the depth.
 */
export function hasBadText(json: unknown): boolean {
  const todo = [json];
  for (const v of todo) {
    if (typeof v === 'string') {
      if (/\0|\p{Surrogate}/u.test(v)) return true;
    } else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) todo.push(k, x);
  }
  return false;
}

/** Reads at most MAX_JSON_BYTES (also when chunked), requires application/json, parses, refuses text that cannot be stored; throws HttpError. */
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
  let json: unknown;
  try {
    json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'INVALID_JSON', 'Request body is not valid JSON');
  }
  if (hasBadText(json))
    throw new HttpError(400, 'VALIDATION', 'Invalid request', {
      // names the field when its name is a plain one, never anything else that was sent
      issues: Object.entries(json as object)
        .filter(([k, v]) => /^[a-z_]{1,40}$/.test(k) && hasBadText(v))
        .slice(0, 20)
        .map(([path]) => ({ path, message: BAD_TEXT })),
    });
  return json;
}

/** Parse with a Zod schema; the 400 lists paths and messages, never the submitted values. */
export function parse<T>(schema: ZodType<T>, input: unknown): T {
  // an address (query or path) does not pass through readJson
  if (hasBadText(input)) throw new HttpError(400, 'VALIDATION', BAD_TEXT);
  const r = schema.safeParse(input);
  if (r.success) return r.data;
  throw new HttpError(400, 'VALIDATION', 'Invalid request', {
    issues: r.error.issues
      .slice(0, 20)
      .map((i) => ({ path: i.path.join('.'), message: i.message })),
  });
}

/**
 * The client IP, or null when it cannot be established SAFELY (F1). Only the source selected by TRUST_PROXY is
 * consulted; every other forwarding header is ignored, and the leftmost X-Forwarded-For entry is never used.
 * A value that is not a valid IP address is treated as absent. Callers must not invent an IP for null.
 */
export function clientIp(c: Context, trust: TrustProxy): string | null {
  let raw: string | undefined;
  switch (trust.mode) {
    case 'none':
      try {
        raw = getConnInfo(c).remote.address; // the TCP peer; absent on fetch-only runtimes (then null)
      } catch {
        raw = undefined;
      }
      break;
    case 'vercel':
      raw = c.req.header('x-vercel-forwarded-for')?.split(',').at(-1);
      break;
    case 'cloudflare':
      raw = c.req.header('cf-connecting-ip');
      break;
    case 'hops': {
      const parts = (c.req.header('x-forwarded-for') ?? '').split(',');
      raw = parts.length >= trust.hops ? parts[parts.length - trust.hops] : undefined;
      break;
    }
  }
  const ip = raw?.trim();
  return ip && ip.length <= 45 && isIP(ip) ? ip : null;
}

/**
 * Rate-limit key for an IP: IPv4 as is; IPv6 collapsed to its /64 (one subscriber owns a whole /64, so
 * per-address limits would be free to evade); IPv4-mapped IPv6 treated as IPv4.
 */
export function ipKey(ip: string): string {
  const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (v4) return v4[1]!;
  if (isIP(ip) === 4) return ip;
  const [head = '', tail = ''] = ip.toLowerCase().split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const groups = ip.includes('::')
    ? [...h, ...Array<string>(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t]
    : h;
  return `${groups
    .slice(0, 4)
    .map((g) => g.replace(/^0+(?=.)/, ''))
    .join(':')}::/64`;
}
