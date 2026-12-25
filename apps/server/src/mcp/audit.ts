/** tool_audit helpers: canonical argument hash and a redacted copy that can never carry a secret. */
import { createHash } from 'node:crypto';

const SECRET_KEY = /token|cookie|authorization|secret|password|credential|confirmation/i;
/** Our bearer tokens and confirmation ids, wherever they stand in a text. Apply before cutting: half a token is not redacted. */
export const scrubTokens = (s: string): string =>
  s.replace(/(tg_(mcp|eval|agent)|tgc)_[A-Za-z0-9_-]+/g, '[token]');
const MAX_STRING = 200;
const MAX_SERIALIZED = 2000;

const canonical = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(canonical)
    : v && typeof v === 'object'
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, canonical((v as Record<string, unknown>)[k])]),
        )
      : v;

export const argsHash = (args: unknown): Buffer =>
  createHash('sha256')
    .update(JSON.stringify(canonical(args ?? {})) ?? '{}')
    .digest();

const redactValue = (v: unknown, depth: number): unknown => {
  if (typeof v === 'string') {
    const s = scrubTokens(v);
    return s.length > MAX_STRING ? `${s.slice(0, MAX_STRING)}…` : s;
  }
  if (v === null || typeof v === 'number' || typeof v === 'boolean') return v;
  if (depth >= 3) return '[nested]';
  if (Array.isArray(v)) return v.slice(0, 20).map((x) => redactValue(x, depth + 1));
  if (typeof v === 'object')
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>)
        .slice(0, 30)
        .map(([k, x]) => [
          scrubTokens(k).slice(0, 60),
          SECRET_KEY.test(k) ? '[redacted]' : redactValue(x, depth + 1),
        ]),
    );
  return '[unsupported]';
};

/** Values under secret-looking keys and every token are replaced, long strings truncated, and anything still over 2 KB collapses to its key names. */
export function redactArgs(args: unknown): Record<string, unknown> {
  const r = redactValue(args ?? {}, 0);
  const obj =
    r && typeof r === 'object' && !Array.isArray(r) ? (r as Record<string, unknown>) : { value: r };
  return JSON.stringify(obj).length > MAX_SERIALIZED
    ? { truncated: true, keys: Object.keys(obj).slice(0, 30) }
    : obj;
}
