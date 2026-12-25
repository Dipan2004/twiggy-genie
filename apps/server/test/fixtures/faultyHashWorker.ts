/**
 * The hash worker with a fault on demand. `globalThis.faultFile` names a file; if it exists when a job arrives and names that job's
 * operation, the file is removed (so the fault happens once) and the fault is played instead of the hash.
 */
import { readFileSync, unlinkSync } from 'node:fs';
import { parentPort } from 'node:worker_threads';
import { hashPassword, verifyPassword } from '../../src/auth/crypto.ts';
import type { HashJob } from '../../src/auth/hashWorker.ts';

const file = (globalThis as unknown as { faultFile: string }).faultFile;
const fault = (op: string): string | null => {
  try {
    const [name, forOp] = readFileSync(file, 'utf8').split(' ');
    if (forOp !== op) return null;
    unlinkSync(file);
    return name!;
  } catch {
    return null;
  }
};
parentPort!.on('message', async (job: HashJob) => {
  switch (fault(job.op)) {
    case 'exit':
      process.exit(0);
    // eslint-disable-next-line no-fallthrough
    case 'throw':
      throw Object.assign(new Error(`${job.password} leaked`), { code: 'ERR_TEST_FAULT' });
    case 'hang':
      return;
    case 'refuse':
      return parentPort!.postMessage({ id: job.id, ok: false });
  }
  const value =
    job.op === 'hash'
      ? await hashPassword(job.password)
      : await verifyPassword(job.password, job.stored);
  parentPort!.postMessage({ id: job.id, ok: true, value });
});
