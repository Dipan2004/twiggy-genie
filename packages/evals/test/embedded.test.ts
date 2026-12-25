/** T17 / M4 corrections: starting and stopping the disposable PostgreSQL without leaving anything behind. No PostgreSQL here. */
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { startEmbedded, stopEmbedded } from '../src/embedded.js';

const quiet = () => undefined;
const server = (stop: () => Promise<void>) => ({ newDatabase: async () => 'postgres://x', stop });

describe('shutdown', () => {
  it('a stop that never returns is given up on after the limit; the directory is removed at exit, and the user is told', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tg-eval-t-'));
    writeFileSync(join(dir, 'x'), 'x');
    const said: string[] = [];
    const atExit: (() => void)[] = [];
    const t0 = Date.now();
    const clean = await stopEmbedded(
      server(() => new Promise(() => undefined)),
      dir,
      {
        waitMs: 50,
        say: (m) => said.push(m),
        atExit: (f) => atExit.push(f),
      },
    );
    expect(clean).toBe(false);
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(said.join()).toContain(dir);
    expect(existsSync(dir)).toBe(true); // PostgreSQL may still hold it
    expect(atExit).toHaveLength(1);
    atExit[0]!();
    expect(existsSync(dir)).toBe(false);
  });
  it('a normal stop removes the directory at once and registers nothing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tg-eval-t-'));
    const atExit = vi.fn();
    expect(
      await stopEmbedded(
        server(async () => undefined),
        dir,
        { waitMs: 1000, say: quiet, atExit },
      ),
    ).toBe(true);
    expect(existsSync(dir)).toBe(false);
    expect(atExit).not.toHaveBeenCalled();
  });
  it('a stop that fails is reported and still cleaned up', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tg-eval-t-'));
    const said: string[] = [];
    const atExit: (() => void)[] = [];
    await stopEmbedded(
      server(() => Promise.reject(new Error('boom'))),
      dir,
      {
        waitMs: 1000,
        say: (m) => said.push(m),
        atExit: (f) => atExit.push(f),
      },
    );
    expect(said.join()).toMatch(/boom/);
    atExit[0]!();
    expect(existsSync(dir)).toBe(false);
  });
});

describe('startup', () => {
  it('a server that fails to start leaves no directory, and the temp variables are put back', async () => {
    const before = tmpdir();
    let made = '';
    await expect(
      startEmbedded(async () => {
        made = join(tmpdir(), 'tg-pg-half'); // what the test server does: a data directory under the OS temp dir
        mkdirSync(made);
        throw new Error('initdb failed');
      }),
    ).rejects.toThrow('initdb failed');
    expect(made).not.toBe('');
    expect(made.startsWith(join(before, 'tg-eval-'))).toBe(true); // inside our own directory, never a stranger's
    expect(existsSync(made)).toBe(false);
    expect(tmpdir()).toBe(before);
  });
  it('refuses when TEST_DATABASE_URL points at an existing server: the databases it would create are never dropped', async () => {
    vi.stubEnv('TEST_DATABASE_URL', 'postgres://user:SECRET@prod.example/db');
    const start = vi.fn();
    try {
      await expect(startEmbedded(start)).rejects.toThrow(/TEST_DATABASE_URL/);
      await expect(startEmbedded(start)).rejects.not.toThrow(/SECRET/);
      expect(start).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
