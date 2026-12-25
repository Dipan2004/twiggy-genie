/** T17 / M4: the default mock evaluation end to end (real app, real embedded PostgreSQL, scripted agent), then its replay. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { attacks } from '../src/attacks.js';
import { estimateRun } from '../src/cost.js';
import { DiskError } from '../src/disk.js';
import { DEV_INTENT_IDS } from '../src/intents.js';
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

  it('plans the number of cases the live estimate shows: attacks count once per route', async () => {
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    let planned = 0;
    const ids = [...DEV_INTENT_IDS];
    const sink: RunSink = {
      start: (_c, n) => {
        planned = n;
        throw new Error('counted');
      },
      case: () => undefined,
    };
    await expect(runMock({ ...opts, ids, adversarial: true }, facts, sink)).rejects.toThrow(
      'counted',
    );
    const e = estimateRun({
      cases: ids.length,
      modes: 2,
      repeats: 1,
      attacks: attacks(facts).length,
      chain: [{ provider: 'sarvam-v2', model: 'sarvam-105b' }],
      maxSteps: 8,
      maxTurns: 6,
      maxOutputTokens: 4096,
      maxRetries: 2,
    });
    expect([planned, e.cases_total]).toEqual([148, 148]);
  }, 300_000);

  it('stops between cases when the disk runs low: the finished case has already been handed over, PostgreSQL is shut down', async () => {
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const { got, sink } = collect(() => (disk.freeMb = 500));
    await expect(runMock(opts, facts, sink)).rejects.toThrow(/500 MB free/);
    expect(got.cases.map((c) => [c.intent.id, c.mode])).toEqual([[1, 'approve']]);
    expect(got.planned).toBe(6);
  }, 300_000);
});
