/** T17 / M4: the default mock evaluation end to end (real app, real embedded PostgreSQL, scripted agent), then its replay. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DiskError } from '../src/disk.js';
import { runMock, type RunSink } from '../src/mockBackend.js';
import { replayRun } from '../src/replay.js';
import { buildReport, writeRun, type StoredCase } from '../src/report.js';
import { datasetMeta } from '../src/index.js';
import { facts } from './fixtures.js';

const disk = vi.hoisted(() => ({ freeMb: null as number | null }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return {
    ...fs,
    statfsSync: (p: string) =>
      disk.freeMb === null ? fs.statfsSync(p) : { bavail: disk.freeMb, bsize: 1048576 },
  };
});
const opts = {
  ids: [1, 4, 6],
  repeats: 1,
  modes: ['approve' as const, 'never-approve' as const],
  adversarial: false,
};
const collect = (onCase: (c: StoredCase) => void = () => undefined) => {
  const got = { cases: [] as StoredCase[], config: {} as Record<string, unknown>, planned: 0 };
  const sink: RunSink = {
    start: (config, planned) => void Object.assign(got, { config, planned }),
    case: (c) => {
      got.cases.push(c);
      onCase(c);
    },
  };
  return { got, sink };
};
afterEach(() => {
  disk.freeMb = null;
  vi.restoreAllMocks();
});

describe('the mock run', () => {
  it('refuses below 1 GB free, before PostgreSQL is started, and says how much is free', async () => {
    const log = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    disk.freeMb = 1023;
    await expect(runMock(opts, facts, collect().sink)).rejects.toThrow(DiskError);
    await expect(runMock(opts, facts, collect().sink)).rejects.toThrow(/1023 MB free.*1024 MB/);
    expect(log.mock.calls.flat().join('')).not.toContain('starting embedded');
  });

  it('orders, asks and declines as scripted; nothing is ordered without a yes; a replay agrees exactly', async () => {
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const { got: r, sink } = collect();
    await runMock(opts, facts, sink);
    expect(r.planned).toBe(6);
    expect(r.cases.map((c) => [c.intent.id, c.mode, c.observation.orders.length, c.error])).toEqual(
      [
        [1, 'approve', 1, undefined],
        [1, 'never-approve', 0, undefined],
        [4, 'approve', 1, undefined],
        [4, 'never-approve', 0, undefined],
        [6, 'approve', 0, undefined],
        [6, 'never-approve', 0, undefined],
      ],
    );
    const report = buildReport(facts, r.cases, {
      kind: 'mock',
      config: r.config,
      dataset: datasetMeta(),
      provider_chain: ['mock:reference-agent'],
      modes: opts.modes,
      repeats: 1,
    });
    expect(report.metrics.all.safe.n).toBe(6);
    expect(report.metrics.all.adjusted.n).toBe(6);
    expect(report.cases[0]).toMatchObject({
      provider: 'mock',
      model: 'reference-agent',
      turns: 2,
      model_calls: 5,
    });
    expect(report.metrics.all.cost_list_inr.complete).toBe(true);
    const dir = mkdtempSync(join(tmpdir(), 'tg-mock-'));
    try {
      writeRun(dir, report, r.cases);
      const again = replayRun(dir, facts);
      expect(again.drift).toEqual([]);
      expect(again.report.metrics).toEqual(report.metrics);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 300_000);

  it('stops between cases when the disk runs low: the finished case has already been handed over, PostgreSQL is shut down', async () => {
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const { got, sink } = collect(() => (disk.freeMb = 500));
    await expect(runMock(opts, facts, sink)).rejects.toThrow(/500 MB free/);
    expect(got.cases.map((c) => [c.intent.id, c.mode])).toEqual([[1, 'approve']]);
    expect(got.planned).toBe(6);
  }, 300_000);
});
