/** Server configuration from the environment. Every value has a documented default (docs/ASSUMPTIONS.md). */
export interface ServerConfig {
  /** A8: eval/MCP token lifetime. */
  tokenTtlHours: number;
  /** A27: browser session lifetime. */
  sessionTtlHours: number;
  /** A28: max live (unexpired) eval users; expired ones are garbage-collected first. */
  evalUserCap: number;
  /** A30: signups per client IP per hour (spoofable header; a speed bump, not the security boundary). */
  signupIpLimit: number;
  /** Secure cookies when the public origin is https. */
  secureCookies: boolean;
  /** Browser Origins allowed on cookie routes and /mcp. */
  allowedOrigins: string[];
}

const int = (v: string | undefined, d: number, name: string, min: number, max: number): number => {
  if (v === undefined || v.trim() === '') return d;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max)
    throw new Error(`${name} must be an integer in [${min}, ${max}]`);
  return n;
};

export function loadServerConfig(
  env: Record<string, string | undefined> = process.env,
): ServerConfig {
  const origin = env.APP_ORIGIN?.trim() ?? '';
  return {
    tokenTtlHours: int(env.TOKEN_TTL_HOURS, 72, 'TOKEN_TTL_HOURS', 1, 24 * 365),
    sessionTtlHours: int(env.SESSION_TTL_HOURS, 168, 'SESSION_TTL_HOURS', 1, 24 * 90),
    evalUserCap: int(env.EVAL_USER_CAP, 5000, 'EVAL_USER_CAP', 1, 1_000_000),
    signupIpLimit: int(env.SIGNUP_IP_LIMIT, 20, 'SIGNUP_IP_LIMIT', 1, 1_000_000),
    secureCookies: origin.startsWith('https://'),
    allowedOrigins: (env.ALLOWED_ORIGINS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  };
}
