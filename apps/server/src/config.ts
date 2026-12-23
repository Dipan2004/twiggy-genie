/** Server configuration from the environment. Every value has a documented default (docs/ASSUMPTIONS.md). */

import {
  etaConfigFromEnv,
  highValueThresholdFromEnv,
  simSpeedupFromEnv,
  type EtaConfig,
} from '@twiggy/core';

/**
 * How the client IP is established (F1). The leftmost X-Forwarded-For entry is NEVER used: any client can set it.
 *   none        ignore all forwarding headers; use the TCP peer address (a Node server that faces clients directly)
 *   vercel      Vercel overwrites X-Vercel-Forwarded-For with the connecting client's IP
 *   cloudflare  Cloudflare overwrites CF-Connecting-IP (also reaches Render web services behind Cloudflare)
 *   hops:N      the Nth entry from the RIGHT of X-Forwarded-For, i.e. N trusted proxies each appended one entry
 */
export type TrustProxy =
  { mode: 'none' } | { mode: 'vercel' } | { mode: 'cloudflare' } | { mode: 'hops'; hops: number };

export function parseTrustProxy(raw: string | undefined): TrustProxy {
  const v = (raw ?? 'none').trim().toLowerCase();
  if (v === 'none' || v === 'vercel' || v === 'cloudflare') return { mode: v };
  const m = /^hops:([1-5])$/.exec(v);
  if (m) return { mode: 'hops', hops: Number(m[1]) };
  throw new Error('TRUST_PROXY must be none, vercel, cloudflare or hops:1..hops:5');
}

export interface ServerConfig {
  /** A8: eval/MCP token lifetime. */
  tokenTtlHours: number;
  /** A27: browser session lifetime. */
  sessionTtlHours: number;
  /** A28: max live (unexpired) eval users; expired ones are garbage-collected first. */
  evalUserCap: number;
  /** A33: at the cap, never-used eval tokens older than this may be evicted to make room. */
  evalEvictMinAgeMinutes: number;
  /** A30: signups per trusted client IP per hour. */
  signupIpLimit: number;
  /** A34: password hashes running at once / allowed to wait; beyond that => 429. */
  hashMaxInFlight: number;
  hashMaxQueue: number;
  /** A2-A5: ETA constants (ETA_PREP_MODE, ETA_SPEED_KMH, ETA_ROAD_FACTOR, ETA_BUFFER_MIN). */
  eta: EtaConfig;
  /** A12: how long a preview's confirmation id lives (PREVIEW_TTL_SECONDS). */
  previewTtlSeconds: number;
  /** A7/A11: place_order needs confirm_high_value when total_inr is ABOVE this (HIGH_VALUE_THRESHOLD_INR). */
  highValueThresholdInr: number;
  /** A9: simulated minutes per real minute for order status (SIM_SPEEDUP). */
  simSpeedup: number;
  /** F1: how the client IP is established. */
  trustProxy: TrustProxy;
  /** S1: Secure cookies (default true everywhere except a localhost origin). */
  secureCookies: boolean;
  /** Browser Origins allowed on cookie routes and /mcp. Always includes APP_ORIGIN. */
  allowedOrigins: string[];
}

const int = (v: string | undefined, d: number, name: string, min: number, max: number): number => {
  if (v === undefined || v.trim() === '') return d;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max)
    throw new Error(`${name} must be an integer in [${min}, ${max}]`);
  return n;
};

const bool = (v: string | undefined, name: string): boolean | undefined => {
  if (v === undefined || v.trim() === '') return undefined;
  if (v === 'true') return true;
  if (v === 'false') return false;
  throw new Error(`${name} must be true or false`);
};

/** "https://App.Example:443/x" => "https://app.example"; null if not an http(s) URL. */
const originOf = (raw: string): string | null => {
  try {
    const u = new URL(raw);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : null;
  } catch {
    return null;
  }
};

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export function loadServerConfig(
  env: Record<string, string | undefined> = process.env,
): ServerConfig {
  const appOrigin = env.APP_ORIGIN?.trim() ? originOf(env.APP_ORIGIN.trim()) : null;
  if (env.APP_ORIGIN?.trim() && !appOrigin) throw new Error('APP_ORIGIN must be an http(s) URL');
  const origins = (env.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const o = originOf(s);
      if (!o) throw new Error('ALLOWED_ORIGINS must be a comma-separated list of http(s) origins');
      return o;
    });
  if (appOrigin) origins.push(appOrigin); // the app's own origin must always pass the Origin check (browsers send Origin on same-origin POST/PUT)
  // Secure unless the public origin is plain-http localhost; COOKIE_SECURE overrides explicitly.
  const local =
    appOrigin !== null &&
    appOrigin.startsWith('http://') &&
    LOCAL_HOSTS.has(new URL(appOrigin).hostname);
  return {
    tokenTtlHours: int(env.TOKEN_TTL_HOURS, 72, 'TOKEN_TTL_HOURS', 1, 24 * 365),
    sessionTtlHours: int(env.SESSION_TTL_HOURS, 168, 'SESSION_TTL_HOURS', 1, 24 * 90),
    evalUserCap: int(env.EVAL_USER_CAP, 5000, 'EVAL_USER_CAP', 1, 1_000_000),
    evalEvictMinAgeMinutes: int(
      env.EVAL_EVICT_MIN_AGE_MINUTES,
      60,
      'EVAL_EVICT_MIN_AGE_MINUTES',
      1,
      24 * 60,
    ),
    signupIpLimit: int(env.SIGNUP_IP_LIMIT, 20, 'SIGNUP_IP_LIMIT', 1, 1_000_000),
    hashMaxInFlight: int(env.HASH_MAX_INFLIGHT, 4, 'HASH_MAX_INFLIGHT', 1, 16),
    hashMaxQueue: int(env.HASH_MAX_QUEUE, 16, 'HASH_MAX_QUEUE', 0, 1000),
    eta: etaConfigFromEnv(env),
    previewTtlSeconds: int(env.PREVIEW_TTL_SECONDS, 300, 'PREVIEW_TTL_SECONDS', 30, 3600),
    highValueThresholdInr: highValueThresholdFromEnv(env),
    simSpeedup: simSpeedupFromEnv(env),
    trustProxy: parseTrustProxy(env.TRUST_PROXY),
    secureCookies: bool(env.COOKIE_SECURE, 'COOKIE_SECURE') ?? !local,
    allowedOrigins: [...new Set(origins)],
  };
}
