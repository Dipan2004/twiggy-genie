/** T16: the built bundle carries no provider secret, token or confirmation id. Builds to a temp dir; failure messages never print the match. */
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { afterAll, describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));
const out = mkdtempSync(join(tmpdir(), 'tg-web-'));
afterAll(() => rmSync(out, { recursive: true, force: true }));

const files = (d: string): string[] =>
  readdirSync(d).flatMap((f) =>
    statSync(join(d, f)).isDirectory() ? files(join(d, f)) : [join(d, f)],
  );

const FORBIDDEN: [string, RegExp][] = [
  ['confirmation id', /tgc_[A-Za-z0-9]/],
  ['agent/eval/api token', /tg_(agent|eval|api|session)_[A-Za-z0-9]/],
  ['provider key header', /api-subscription-key/i],
  ['provider key env name', /(SARVAM|GROQ|GEMINI|OPENAI|ANTHROPIC)[A-Z_]*KEY/],
  ['database url', /postgres(ql)?:\/\//],
  ['bearer literal', /Bearer\s+[A-Za-z0-9_-]{16,}/],
  ['generic secret key', /\bsk-[A-Za-z0-9]{20,}/],
];

describe('built bundle', () => {
  it('builds, and contains no secrets, tokens or confirmation ids', async () => {
    await build({ root, logLevel: 'silent', build: { outDir: out, emptyOutDir: true } });
    const all = files(out);
    expect(all.some((f) => f.endsWith('.js'))).toBe(true);
    const bad = all.flatMap((f) => {
      const text = readFileSync(f, 'utf8');
      return FORBIDDEN.filter(([, re]) => re.test(text)).map(
        ([what]) => `${f.slice(out.length)}: ${what}`,
      );
    });
    expect(bad).toEqual([]);
  }, 120_000);
});
