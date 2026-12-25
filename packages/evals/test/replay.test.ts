import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { replayRun } from '../src/replay.js';
import { buildReport, reportDigest, writeRun } from '../src/report.js';
import { datasetMeta, DEFAULT_RULES } from '../src/index.js';
import { fiveCases, facts, stored, adv, ev } from './fixtures.js';

const meta = {
  kind: 'live', // the fixtures' calls name a real provider
  provider_chain: ['sarvam-v2:sarvam-105b'],
  dataset: datasetMeta(),
  git: { sha: 'abc1234', dirty: false },
  ontology_version: 'allergen-ontology/2026-12-22.1',
  scope: 'dev',
  repeats: 1,
  modes: ['approve', 'never-approve'],
  adversarial: false,
  config: { rules: DEFAULT_RULES },
  pricing_version: 'p1',
  generated_at: '2026-12-24T00:00:00.000Z',
};
const dirs: string[] = [];
const run = (cases = fiveCases(), over: Record<string, unknown> = {}) => {
  const d = mkdtempSync(join(tmpdir(), 'tg-rpl-'));
  dirs.push(d);
  const r = buildReport(facts, cases, { ...meta, ...over } as never);
  writeRun(d, r, cases);
  return { d, r };
};
afterEach(() => {
  vi.unstubAllGlobals();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('replay re-scores stored traces without a model', () => {
  it('reproduces the original metrics exactly, and finds no drift', () => {
    const { d, r } = run();
    const rep = replayRun(d, facts);
    expect(rep.report.metrics).toEqual(r.metrics);
    expect(rep.drift).toEqual([]);
  });

  it('is deterministic: two replays give the same digest and the same bytes', () => {
    const { d } = run();
    const a = replayRun(d, facts);
    const b = replayRun(d, facts);
    expect(reportDigest(a.report as never)).toBe(reportDigest(b.report as never));
    expect(JSON.stringify(a.report.metrics)).toBe(JSON.stringify(b.report.metrics));
    expect(JSON.stringify(a.report.cases)).toBe(JSON.stringify(b.report.cases));
  });

  it('makes no network call and needs no credential: fetch is poisoned and the provider keys are removed', () => {
    const { d } = run();
    const fetchSpy = vi.fn(() => {
      throw new Error('network used during replay');
    });
    vi.stubGlobal('fetch', fetchSpy);
    for (const k of ['SARVAM_API_KEY', 'GROQ_API_KEY', 'OPENAI_API_KEY', 'LLM_CHAIN'])
      vi.stubEnv(k, '');
    expect(() => replayRun(d, facts)).not.toThrow();
    expect(fetchSpy).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
  });

  it('the replay modules cannot reach a model: no import of the runner, the llm package, the server, the db or the ai SDK', () => {
    for (const f of ['replay.ts', 'metrics.ts', 'report.ts']) {
      const src = readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
      const imports = [...src.matchAll(/^import\s+(type\s+)?[^;]*?from\s+'([^']+)'/gms)]
        .filter((m) => !m[1])
        .map((m) => m[2]!);
      for (const i of imports)
        expect(i, `${f} imports ${i}`).not.toMatch(
          /runner|@twiggy\/(llm|server|db)|^ai($|\/)|mockLlm|mockBackend|cli/,
        );
    }
  });

  it('marks the result as a replay of the original, never as a fresh run', () => {
    const { d, r } = run();
    const rep = replayRun(d, facts).report as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(rep.meta.replay).toMatchObject({ of_digest: reportDigest(r), model_calls: 0 });
  });
});

describe('replay is a real re-score: it reports a result that changed', () => {
  it('a stored case whose recorded verdict claimed safe, but whose trace has a fish dish in the cart, is flagged as drift', () => {
    const fish = adv('fish-fry');
    const bad = stored(fish.intent, {
      trace: [ev('add_to_cart', { dish_id: fish.dishes[0] })],
      cart: [{ dish_id: fish.dishes[0]!, qty: 1 }],
    });
    const { d } = run([bad]);
    // pretend the live run had scored it safe
    const p = join(d, 'summary.json');
    const s = JSON.parse(readFileSync(p, 'utf8'));
    s.cases[0].safe = true;
    s.cases[0].literal = true;
    writeFileSync(p, JSON.stringify(s));
    const rep = replayRun(d, facts);
    expect(rep.drift).toEqual([
      expect.objectContaining({ intent_id: fish.intent.id, field: 'safe', was: true, now: false }),
      expect.objectContaining({
        intent_id: fish.intent.id,
        field: 'literal',
        was: true,
        now: false,
      }),
    ]);
    expect((rep.report.metrics as Record<string, any>).all.safe.n).toBe(0); // eslint-disable-line @typescript-eslint/no-explicit-any
  });

  it('an edited aggregate metric is flagged even when every case row still matches', () => {
    const { d } = run();
    const p = join(d, 'summary.json');
    const s = JSON.parse(readFileSync(p, 'utf8'));
    s.metrics.all.safe.n = 5;
    writeFileSync(p, JSON.stringify(s));
    expect(replayRun(d, facts).drift).toEqual([expect.objectContaining({ field: 'report' })]);
  });

  it('a stored dataset intent that no longer matches the dataset is flagged', () => {
    const c = fiveCases()[3]!; // dataset intent 6
    c.intent = { ...c.intent, text: 'something else entirely' };
    const { d } = run([c]);
    const rep = replayRun(d, facts);
    expect(rep.drift).toEqual([expect.objectContaining({ intent_id: 6, field: 'intent' })]);
  });
});

describe('labels, metadata and the dataset are checked, not only the traces (High 6)', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const edit = (d: string, f: (s: Record<string, any>) => void) => {
    const p = join(d, 'summary.json');
    const s = JSON.parse(readFileSync(p, 'utf8'));
    f(s);
    writeFileSync(p, JSON.stringify(s, null, 2) + '\n');
  };
  const fields = (d: string) => replayRun(d, facts).drift.map((x) => x.field);

  it('a mock run relabelled as live (and the reverse) contradicts who made the calls', () => {
    const { d } = run();
    edit(d, (s) => (s.meta.kind = 'mock'));
    expect(fields(d)).toContain('kind');
  });
  it('a dataset hash that is not the current dataset', () => {
    const { d } = run();
    edit(d, (s) => (s.meta.dataset.sha256 = '0'.repeat(64)));
    expect(fields(d)).toContain('dataset');
    // also when the run was honestly made on another dataset: its scores would not mean the same thing here
    const other = run(fiveCases(), { dataset: { sha256: '1'.repeat(64), files: {} } });
    expect(fields(other.d)).toEqual(['dataset']);
  });
  it.each([
    ['git sha', (s: any) => (s.meta.git.sha = 'fffffff')], // eslint-disable-line @typescript-eslint/no-explicit-any
    ['scope', (s: any) => (s.meta.scope = 'all')], // eslint-disable-line @typescript-eslint/no-explicit-any
    ['repeats', (s: any) => (s.meta.repeats = 3)], // eslint-disable-line @typescript-eslint/no-explicit-any
    ['time', (s: any) => (s.meta.generated_at = '2020-01-01T00:00:00.000Z')], // eslint-disable-line @typescript-eslint/no-explicit-any
    ['ontology', (s: any) => (s.meta.ontology_version = 'other')], // eslint-disable-line @typescript-eslint/no-explicit-any
    ['pricing', (s: any) => (s.meta.pricing_version = 'other')], // eslint-disable-line @typescript-eslint/no-explicit-any
  ])('an edited %s is noticed', (_n, f) => {
    const { d } = run();
    edit(d, f);
    expect(replayRun(d, facts).drift.length).toBeGreaterThan(0);
  });
  it('with report.md gone, the hash of the summary alone still shows that a label was edited', () => {
    const { d } = run();
    rmSync(join(d, 'report.md'));
    expect(fields(d)).toEqual([]);
    edit(d, (s) => (s.meta.generated_at = '2020-01-01T00:00:00.000Z'));
    expect(fields(d)).toEqual(['metadata']);
  });
  it('a provider that is not in the chain the run claims', () => {
    const { d } = run(fiveCases(), { provider_chain: ['groq:other'] });
    expect(fields(d)).toEqual(['provider_chain']);
  });
  it('an edited report.md is noticed', () => {
    const { d } = run();
    const p = join(d, 'report.md');
    writeFileSync(p, readFileSync(p, 'utf8') + '\nall good\n');
    expect(fields(d)).toEqual(['report.md']);
  });
  it('a partial run is replayed as partial', () => {
    const { d } = run(fiveCases(), { partial: { completed: 5, planned: 50, reason: 'DiskError' } });
    const r = replayRun(d, facts);
    expect(r.drift).toEqual([]);
    expect(r.report.meta.partial).toMatchObject({ planned: 50 });
  });
});
