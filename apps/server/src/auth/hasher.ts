/**
 * Bounded password hashing (P1). Argon2id costs ~80 ms and ~20 MiB per hash; unbounded concurrency lets a login
 * flood exhaust memory and the libuv thread pool. The gate runs at most `maxInFlight` hashes, queues at most
 * `maxQueue` more (FIFO) and rejects the rest immediately with HashBusy (the routes answer 429).
 * The hashes run on ONE worker thread (hashWorker.ts): node:crypto's asynchronous argon2 still blocks the thread that calls it
 * for about half of each hash. The worker starts with the first hash, and a new one starts after a crash; nothing is retried.
 */
import { Worker } from 'node:worker_threads';
import { DUMMY_HASH, needsRehash } from './crypto.js';
import type { HashJob, HashReply } from './hashWorker.js';

export class HashBusy extends Error {
  override name = 'HashBusy';
}

export interface Gate {
  /** `signal` gives up a place in the queue; a task that has started keeps its slot until it settles. */
  run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T>;
  readonly inFlight: number;
  readonly queued: number;
}

export interface GateOptions {
  /** Longest wait in the queue (default: no limit). */
  maxWaitMs?: number;
  /** The error of a refusal: the queue is full, or the wait was too long. */
  refusal?: (why: 'full' | 'timeout') => Error;
}

export function createGate(
  maxInFlight: number,
  maxQueue: number,
  { maxWaitMs, refusal = () => new HashBusy('password hashing is saturated') }: GateOptions = {},
): Gate {
  let running = 0;
  const waiting: (() => void)[] = [];
  const release = () => {
    const next = waiting.shift();
    if (next)
      next(); // hand the slot straight to the next waiter (running stays the same)
    else running--;
  };
  const wait = (signal?: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      const settle = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', gone);
      };
      const enter = () => (settle(), resolve());
      const leave = (e: unknown) => {
        settle();
        waiting.splice(waiting.indexOf(enter), 1);
        reject(e as Error);
      };
      const gone = () => leave(signal!.reason);
      const timer =
        maxWaitMs === undefined
          ? undefined
          : setTimeout(() => leave(refusal('timeout')), maxWaitMs);
      signal?.addEventListener('abort', gone);
      waiting.push(enter);
    });
  return {
    async run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
      signal?.throwIfAborted();
      if (running >= maxInFlight) {
        if (waiting.length >= maxQueue) throw refusal('full');
        await wait(signal);
      } else running++;
      try {
        signal?.throwIfAborted(); // it may have gone between getting the slot and this line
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
  /** Stops the worker. Hashes in flight or queued, and every later one, fail with HashFailed. */
  close(): Promise<void>;
}

/** No answer: the worker crashed, hung, could not derive the key, or is closed. Handled like HashBusy, never as a mismatch. */
export class HashFailed extends HashBusy {
  override name = 'HashFailed';
}

/** One hash may take this long, counted from when the worker gets it; then the worker is replaced. */
export const HASH_TIMEOUT_MS = 30_000;

export interface HasherOptions {
  logger?: { error(o: object, message: string): void };
  /** Tests only: a worker that fails on demand, and a shorter wait for it. */
  workerUrl?: URL;
  timeoutMs?: number;
}

interface Running {
  thread: Worker;
  /** Answers one job (null = no answer came). */
  jobs: Map<number, (reply: HashReply | null) => void>;
}
type JobBody = HashJob extends infer J ? (J extends HashJob ? Omit<J, 'id'> : never) : never;

const WORKER_URL = new URL(
  import.meta.url.endsWith('.ts') ? './hashWorker.ts' : './hashWorker.js',
  import.meta.url,
);

export function createHasher(
  maxInFlight: number,
  maxQueue: number,
  {
    logger = { error: (o, message) => console.error(message, o) },
    workerUrl = WORKER_URL,
    timeoutMs = HASH_TIMEOUT_MS,
  }: HasherOptions = {},
): Hasher {
  const gate = createGate(maxInFlight, maxQueue);
  let current: Running | null = null;
  let closed = false;
  let lastId = 0;

  /** Forgets this worker BEFORE failing its jobs: a failed job frees a gate slot, and the next hash must get a new worker. */
  const drop = async (w: Running): Promise<void> => {
    current = null;
    const jobs = [...w.jobs.values()];
    w.jobs.clear();
    const stopped = w.thread.terminate();
    for (const settle of jobs) settle(null);
    w.thread.ref(); // or an otherwise finished process would exit before this wait ends
    await stopped;
  };
  /** Logs a fixed text and the error's code only: its message could hold a password. */
  const fail = (w: Running, reason: string, e?: unknown): void => {
    if (current !== w) return; // a late event of a worker that is already replaced
    const code = (e as { code?: unknown } | undefined)?.code;
    logger.error(
      { reason, ...(typeof code === 'string' ? { code } : {}) },
      'password worker stopped',
    );
    void drop(w);
  };
  const start = (): Running => {
    // no environment (it holds keys) and no flags of the parent process
    const thread = new Worker(workerUrl, { env: {}, execArgv: [] });
    const w: Running = { thread, jobs: new Map() };
    thread.on('message', (r: HashReply) => w.jobs.get(r.id)?.(r));
    thread.on('error', (e) => fail(w, 'error', e));
    thread.on('messageerror', () => fail(w, 'messageerror'));
    thread.on('exit', () => fail(w, 'exit'));
    return w;
  };
  const run = (body: JobBody) =>
    gate.run(
      () =>
        new Promise<string | boolean>((resolve, reject) => {
          if (closed) return reject(new HashFailed('password hashing is closed'));
          let w: Running;
          const id = ++lastId;
          try {
            w = current ??= start();
            w.thread.postMessage({ ...body, id });
          } catch {
            return reject(new HashFailed('password hashing failed'));
          }
          w.thread.ref(); // an idle worker does not keep the process alive; one with a job does
          const timer = setTimeout(() => fail(w, 'timeout'), timeoutMs);
          w.jobs.set(id, (r) => {
            clearTimeout(timer);
            w.jobs.delete(id);
            if (w.jobs.size === 0) w.thread.unref();
            if (r?.ok) return resolve(r.value);
            if (r) logger.error({ reason: 'derivation' }, 'password hash failed');
            reject(new HashFailed('password hashing failed'));
          });
        }),
    );
  return {
    hash: async (password) => (await run({ op: 'hash', password })) as string,
    verify: async (password, stored) =>
      (await run({ op: 'verify', password, stored: stored ?? DUMMY_HASH })) === true,
    needsRehash,
    gate,
    close: async () => {
      closed = true;
      if (current) await drop(current);
    },
  };
}

/** At startup: the worker must load and say that a password does not match the dummy hash. Anything else stops the start. */
export async function assertHasherWorks(hasher: Hasher): Promise<void> {
  if (await hasher.verify('startup check', null))
    throw new Error('the password worker accepted a wrong password; refusing to start');
}
