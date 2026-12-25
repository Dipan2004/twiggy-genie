/**
 * The password-hashing worker (F1). `crypto.argon2` blocks the thread that calls it for about half of each hash, so it is
 * called here and not on the main thread. A reply never carries text: a failure is just `ok: false`.
 */
import { parentPort } from 'node:worker_threads';

export type HashJob =
  | { id: number; op: 'hash'; password: string }
  | { id: number; op: 'verify'; password: string; stored: string };
export type HashReply =
  { id: number; ok: true; value: string | boolean } | { id: number; ok: false };

// Tests run this file as .ts, where Node does not map './crypto.js' to crypto.ts. No other local import belongs here.
const file = import.meta.url.endsWith('.ts') ? './crypto.ts' : './crypto.js';
const { hashPassword, verifyPassword } = (await import(
  new URL(file, import.meta.url).href
)) as typeof import('./crypto.js');

parentPort!.on('message', async (job: HashJob) => {
  let reply: HashReply;
  try {
    const value =
      job.op === 'hash'
        ? await hashPassword(job.password)
        : await verifyPassword(job.password, job.stored);
    reply = { id: job.id, ok: true, value };
  } catch {
    reply = { id: job.id, ok: false };
  }
  parentPort!.postMessage(reply);
});
