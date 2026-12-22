/**
 * Bounded password hashing (P1). Argon2id costs ~80 ms and ~20 MiB per hash; unbounded concurrency lets a login
 * flood exhaust memory and the libuv thread pool. The gate runs at most `maxInFlight` hashes, queues at most
 * `maxQueue` more (FIFO) and rejects the rest immediately with HashBusy (the routes answer 429).
 * Hashing itself is asynchronous (worker threads), so the event loop is never blocked.
 */
import { DUMMY_HASH, hashPassword, needsRehash, verifyPassword } from './crypto.js';

export class HashBusy extends Error {
  override name = 'HashBusy';
}

export interface Gate {
  run<T>(task: () => Promise<T>): Promise<T>;
  readonly inFlight: number;
  readonly queued: number;
}

export function createGate(maxInFlight: number, maxQueue: number): Gate {
  let running = 0;
  const waiting: (() => void)[] = [];
  const release = () => {
    const next = waiting.shift();
    if (next)
      next(); // hand the slot straight to the next waiter (running stays the same)
    else running--;
  };
  return {
    async run<T>(task: () => Promise<T>): Promise<T> {
      if (running >= maxInFlight) {
        if (waiting.length >= maxQueue) throw new HashBusy('password hashing is saturated');
        await new Promise<void>((resolve) => waiting.push(resolve));
      } else running++;
      try {
        return await task();
      } finally {
        release();
      }
    },
    get inFlight() {
      return running;
    },
    get queued() {
      return waiting.length;
    },
  };
}

export interface Hasher {
  hash(password: string): Promise<string>;
  /** Verifies against `stored`, or against the constant dummy hash when `stored` is null (unknown account). */
  verify(password: string, stored: string | null): Promise<boolean>;
  needsRehash(stored: string): boolean;
  readonly gate: Gate;
}

export function createHasher(maxInFlight: number, maxQueue: number): Hasher {
  const gate = createGate(maxInFlight, maxQueue);
  return {
    hash: (pw) => gate.run(() => hashPassword(pw)),
    verify: (pw, stored) => gate.run(() => verifyPassword(pw, stored ?? DUMMY_HASH)),
    needsRehash,
    gate,
  };
}
