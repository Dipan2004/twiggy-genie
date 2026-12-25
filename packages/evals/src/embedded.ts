import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface PgServer {
  newDatabase(): Promise<string>;
  stop(): Promise<void>;
}

/** Remove now; if PostgreSQL still holds the files, a detached helper retries for a minute. Only ever a directory we made. */
function removeLater(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    const code = `const fs=require('fs');let n=0;const t=setInterval(()=>{try{fs.rmSync(process.argv[1],{recursive:true,force:true});clearInterval(t)}catch{if(++n>60)clearInterval(t)}},1000)`;
    spawn(process.execPath, ['-e', code, dir], { detached: true, stdio: 'ignore' }).unref();
  }
}

/**
 * Start the db package's test server inside a temp directory of our own, so everything it leaves can be found and removed
 * without guessing. With TEST_DATABASE_URL set that server would instead create databases on an existing PostgreSQL and
 * never drop them, so an evaluation refuses to start.
 */
export async function startEmbedded(
  start: () => Promise<PgServer>,
): Promise<{ server: PgServer; dir: string }> {
  if (process.env.TEST_DATABASE_URL)
    throw new Error(
      'TEST_DATABASE_URL is set: an evaluation would create databases on that server and leave them there. Unset it; the evaluation uses its own disposable PostgreSQL.',
    );
  const dir = mkdtempSync(join(tmpdir(), 'tg-eval-'));
  const names = ['TEMP', 'TMP', 'TMPDIR'];
  const saved = names.map((k) => process.env[k]);
  for (const k of names) process.env[k] = dir;
  try {
    return { server: await start(), dir };
  } catch (e) {
    removeLater(dir);
    throw e;
  } finally {
    names.forEach((k, i) => {
      if (saved[i] === undefined) delete process.env[k];
      else process.env[k] = saved[i];
    });
  }
}

/** On Windows under plain node, stopping can wait for minutes: bound it, and never leave the data directory behind. */
export async function stopEmbedded(
  server: PgServer,
  dir: string,
  o: { waitMs: number; say(m: string): void; atExit(f: () => void): void },
): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const outcome = await Promise.race([
    server.stop().then(
      () => 'stopped' as const,
      (e: Error) => `PostgreSQL did not stop cleanly (${e.message})`,
    ),
    new Promise<string>((r) => {
      timer = setTimeout(() => r(`PostgreSQL did not stop within ${o.waitMs / 1000}s`), o.waitMs);
    }),
  ]);
  clearTimeout(timer);
  if (outcome === 'stopped') {
    removeLater(dir);
    return true;
  }
  o.say(`${outcome}; its directory is removed at exit: ${dir}`);
  o.atExit(() => removeLater(dir));
  return false;
}
