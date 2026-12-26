/** The built server, started the way the host starts it. Needs `pnpm build`; uses no database. */
import { spawn } from 'node:child_process';
import { createServer, type AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const main = fileURLToPath(new URL('../dist/main.js', import.meta.url));
const freePort = () =>
  new Promise<number>((done, fail) => {
    const s = createServer().once('error', fail);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => done(port));
    });
  });

it('answers on 127.0.0.1 at PORT, listening on 0.0.0.0', async () => {
  const port = await freePort();
  const p = spawn(process.execPath, [main], {
    env: {
      SystemRoot: process.env.SystemRoot, // Windows needs it; nothing else is passed on, no key above all
      PORT: String(port),
      DATABASE_URL: 'postgres://nobody@127.0.0.1:1/none',
      APP_ORIGIN: 'https://app.example',
    },
  });
  let log = '';
  p.stdout.on('data', (d) => (log += d));
  p.stderr.on('data', (d) => (log += d));
  try {
    await expect.poll(() => log, { timeout: 30_000 }).toContain('"listening"');
    expect(log).toContain(`"address":"0.0.0.0","port":${port}`);
    const r = await fetch(`http://127.0.0.1:${port}/healthz`);
    expect([r.status, await r.json()]).toEqual([200, { ok: true }]);
  } finally {
    const gone = new Promise((done) => p.once('exit', done));
    if (p.exitCode === null && p.kill()) await gone;
  }
}, 40_000);
