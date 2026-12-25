import { statfsSync } from 'node:fs';

/** Hard minimum for starting embedded Postgres (owner decision: 1 GB). */
export const MIN_FREE_MB = 1024;
export class DiskError extends Error {}

type Statfs = (p: string) => { bavail: number; bsize: number };

/** Free MB on the volume holding `dir`; throws DiskError (naming both numbers) below `minMb`, or if it cannot be measured. */
export function assertFreeSpace(
  dir: string,
  minMb: number = MIN_FREE_MB,
  statfs: Statfs = statfsSync as Statfs,
): number {
  let free: number;
  try {
    const s = statfs(dir);
    free = Math.floor((s.bavail * s.bsize) / 1048576);
  } catch (e) {
    throw new DiskError(`cannot measure free space at ${dir}: ${(e as Error).message}`);
  }
  if (free < minMb)
    throw new DiskError(
      `refusing to start embedded Postgres: ${free} MB free at ${dir}, need at least ${minMb} MB`,
    );
  return free;
}
