import { describe, expect, it } from 'vitest';
import { assertFreeSpace, DiskError } from '../src/disk.js';

const statfs = (free: number) => (() => ({ bavail: free, bsize: 1024 * 1024 })) as never;

describe('disk guard (embedded Postgres needs room)', () => {
  it('passes and reports the free MB when there is enough', () => {
    expect(assertFreeSpace('C:/tmp', 600, statfs(1200))).toBe(1200);
  });
  it('refuses, naming the directory and both numbers, when there is not', () => {
    expect(() => assertFreeSpace('C:/tmp', 600, statfs(203))).toThrow(DiskError);
    expect(() => assertFreeSpace('C:/tmp', 600, statfs(203))).toThrow(
      /203 MB.*600 MB|600 MB.*203 MB/,
    );
  });
  it('exactly the minimum is enough; one MB less is not', () => {
    expect(() => assertFreeSpace('x', 600, statfs(600))).not.toThrow();
    expect(() => assertFreeSpace('x', 600, statfs(599))).toThrow(DiskError);
  });
  it('a failed free-space query is an error, not a pass', () => {
    const boom = (() => {
      throw new Error('EPERM');
    }) as never;
    expect(() => assertFreeSpace('x', 600, boom)).toThrow(DiskError);
  });
});
