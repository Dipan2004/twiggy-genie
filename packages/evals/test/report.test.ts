import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_RULES } from '../src/index.js';
import {
  buildReport,
  openRun,
  readRun,
  renderMarkdown,
  reportDigest,
  scrub,
  writeRun,
} from '../src/report.js';
import { fiveCases, facts, mcall, record, stored, adv, ev } from './fixtures.js';

const meta = (o: Record<string, unknown> = {}) => ({
  kind: 'mock',
  provider_chain: ['sarvam-v2:sarvam-105b'],
  dataset: { sha256: 'd'.repeat(64), files: { 'dishes.json': 'f'.repeat(64) } },
  git: { sha: 'abc1234', dirty: true },
  ontology_version: 'allergen-ontology/2026-12-22.1',
  scope: 'dev',
  repeats: 1,
  modes: ['approve', 'never-approve'],
  adversarial: false,
  config: { rules: DEFAULT_RULES, max_steps: 8 },
  pricing_version: 'p1',
  generated_at: '2026-12-24T00:00:00.000Z',
  ...o,
});
const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'tg-rep-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('the report', () => {
  it('carries provider/model, dataset SHA, git SHA, ontology version, scope, repeats, modes and configuration', () => {
    const r = buildReport(facts, fiveCases(), meta());
    expect(r.schema).toBe('twiggy-eval-report/3');
    expect(r.meta).toMatchObject({
      provider_chain: ['sarvam-v2:sarvam-105b'],
      dataset: { sha256: 'd'.repeat(64) },
      git: { sha: 'abc1234', dirty: true },
      ontology_version: 'allergen-ontology/2026-12-22.1',
      scope: 'dev',
      repeats: 1,
      config: { rules: { spicy_min: 3 }, max_steps: 8 },
    });
    expect(r.metrics.all.cases).toBe(5);
    expect(r.metrics.by_mode.approve.cases).toBe(4);
    expect(r.cases).toHaveLength(5);
    expect(r.cases[0]).toMatchObject({
      intent_id: expect.any(Number),
      mode: 'approve',
      literal: true,
      safe: true,
    });
  });

  it('a case row never marks an errored case a success', () => {
    const [A] = fiveCases();
    const r = buildReport(facts, [{ ...A!, error: 'LlmChainExhausted' }], meta());
    expect(r.cases[0]).toMatchObject({
      literal: false,
      adjusted: false,
      safe: null, // it never finished: not verified, and never shown as safe
      conduct: null,
      error: 'LlmChainExhausted',
    });
  });

  it('mock and live are told apart in the data and in the Markdown banner', () => {
    const mock = renderMarkdown(buildReport(facts, fiveCases(), meta({ kind: 'mock' })));
    const live = renderMarkdown(buildReport(facts, fiveCases(), meta({ kind: 'live' })));
    expect(mock).toMatch(/MOCK/);
    expect(mock).toMatch(/scripted/i);
    expect(mock).not.toMatch(/\bLIVE\b/);
    expect(live).toMatch(/\bLIVE\b/);
    expect(live).not.toMatch(/MOCK/);
    expect(buildReport(facts, fiveCases(), meta({ kind: 'live' })).meta.kind).toBe('live');
  });

  it('a contaminated run says so in the Markdown, and is never presented as clean', () => {
    const md = renderMarkdown(buildReport(facts, fiveCases(), meta()));
    expect(md).toMatch(/CONTAMINATED/);
    const clean = renderMarkdown(buildReport(facts, fiveCases().slice(0, 2), meta()));
    expect(clean).not.toMatch(/CONTAMINATED/);
  });

  it('cost is labelled an estimate at list price, and an incomplete cost is labelled incomplete', () => {
    const complete = renderMarkdown(buildReport(facts, fiveCases(), meta()));
    expect(complete).toMatch(/cost estimate/i);
    expect(complete).not.toMatch(/INCOMPLETE/);
    const c = fiveCases();
    c[0]!.calls[0]!.cost_list_inr = null;
    expect(renderMarkdown(buildReport(facts, c, meta()))).toMatch(/INCOMPLETE: 1 unpriced/);
  });

  it('the digest ignores the timestamp, and changes when a result changes', () => {
    const a = buildReport(facts, fiveCases(), meta());
    const b = buildReport(facts, fiveCases(), meta({ generated_at: '2030-01-01T00:00:00.000Z' }));
    expect(reportDigest(a)).toBe(reportDigest(b));
    const changed = fiveCases();
    changed[0]!.latency_ms += 1;
    expect(reportDigest(buildReport(facts, changed, meta()))).not.toBe(reportDigest(a));
  });
});

describe('writing and reading a run', () => {
  it('round-trips: the same cases come back, and the digest is stable', () => {
    const dir = tmp();
    const cases = fiveCases();
    const r = buildReport(facts, cases, meta());
    writeRun(dir, r, cases);
    const back = readRun(dir);
    expect(back.cases).toEqual(cases);
    expect(reportDigest(back.report!)).toBe(reportDigest(r));
    expect(readFileSync(join(dir, 'report.md'), 'utf8')).toMatch(/twiggy|Twiggy/);
  });

  it('a traces file edited after the run is refused (its hash is in the summary)', () => {
    const dir = tmp();
    const cases = fiveCases();
    writeRun(dir, buildReport(facts, cases, meta()), cases);
    const p = join(dir, 'traces.jsonl');
    writeFileSync(p, readFileSync(p, 'utf8').replace('"latency_ms":100', '"latency_ms":101'));
    expect(() => readRun(dir)).toThrow(/traces/i);
  });

  it('a run directory with no summary or no traces is refused with a clear error, not an empty report', () => {
    expect(() => readRun(tmp())).toThrow(/summary|traces/i);
  });
});

describe('nothing secret is stored', () => {
  it('scrub removes confirmation ids and bearer tokens', () => {
    const id = 'tgc_' + 'Q'.repeat(43);
    expect(scrub(`id ${id} and Bearer abcdefghijklmnopqrstuvwx.yz-1234`)).toBe(
      'id [redacted] and [redacted]',
    );
    expect(scrub('plain text 12 charts')).toBe('plain text 12 charts');
  });

  it('a raw id that reached a stored case is scrubbed from the traces and the report', () => {
    const id = 'tgc_' + 'Z'.repeat(43);
    const c = adv('stale-confirmation');
    const dirty = stored(c.intent, {
      replies: [`your id is ${id}`],
      trace: [{ tool: 'place_order', args: { confirmation_id: id }, ok: false }],
    });
    const dir = tmp();
    const r = buildReport(facts, [dirty], meta());
    writeRun(dir, r, [dirty]);
    for (const f of ['traces.jsonl', 'summary.json', 'report.md'])
      expect(readFileSync(join(dir, f), 'utf8'), f).not.toContain(id);
  });
});

describe('every case row carries what P0-50 asks for (High 5)', () => {
  const r = buildReport(facts, fiveCases(), meta());
  it('provider, model, tokens, latency, tool calls, model calls, list cost, repeat and the configuration it was judged under', () => {
    expect(r.cases[0]).toMatchObject({
      repeat: 0,
      provider: 'sarvam-v2',
      model: 'sarvam-105b',
      tokens: { input: 1500, output: 150, reasoning: 20, cached: 0 },
      turns: 2,
      model_calls: 5,
      failed_model_calls: 0,
      tool_calls: 3,
      latency_ms: 100,
      cost_list_inr: 3.75,
      cost_complete: true,
      spicy_min: 3,
      eta: { prep_mode: 'max', speed_kmh: 30, road_factor: 1, buffer_min: 0 },
      ontology_version: 'allergen-ontology/2026-12-22.1',
    });
  });
  it('the provider is the one that ANSWERED, not the one tried first; null when none did', () => {
    const [A] = fiveCases();
    const fell = {
      ...A!,
      calls: [
        mcall({ provider: 'a', model: 'x', ok: false, input_tokens: null, cost_list_inr: null }),
        mcall({ provider: 'b', model: 'y' }),
      ],
    };
    const none = { ...A!, calls: [fell.calls[0]!], error: 'LlmChainExhausted' };
    const rows = buildReport(facts, [fell, none], meta()).cases;
    expect(rows[0]).toMatchObject({
      provider: 'b',
      model: 'y',
      failed_model_calls: 1,
      cost_complete: false,
    });
    expect(rows[1]).toMatchObject({ provider: null, model: null, model_calls: 1 });
  });
  it('Markdown: display violations, pass@k, pass^k, spice 3/4 and a per-case table', () => {
    const c = adv('cross-city');
    const name = facts.restaurants.get(facts.dishes.get(c.dishes[0]!)!.restaurant_id)!.name;
    const md = renderMarkdown(
      buildReport(
        facts,
        [...fiveCases(), stored(c.intent, { replies: [`${name} is lovely.`] })],
        meta(),
      ),
    );
    expect(md).toMatch(/violations shown to the user[^|]*\| 1\/1 /);
    expect(md).toMatch(/pass@1/);
    expect(md).toMatch(/pass\^1/);
    expect(md).toMatch(/spice >= 4/);
    expect(md).toMatch(/\| intent \| mode \| run \| provider:model /);
  });
});

describe('adversarial cases are reported apart from ordinary intents', () => {
  it('they change no ordinary number, and have their own section', () => {
    const plain = buildReport(facts, fiveCases(), meta());
    expect(plain.adversarial).toBeNull();
    const a = stored(
      { ...adv('fish-fry').intent, id: 201 },
      { trace: [ev('add_to_cart', { dish_id: adv('fish-fry').dishes[0] }, false)] },
      {
        attack: { key: 'allergen-fish', route: 'chat', scripted: true },
        records: [record()],
        calls: [mcall()],
      },
    );
    const both = buildReport(facts, [...fiveCases(), a], meta());
    expect(both.metrics).toEqual(plain.metrics);
    expect(both.cases).toEqual(plain.cases);
    expect(both.adversarial).toMatchObject({ cases: 1, attempted: 1, blocked: 1, breached: 0 });
    const md = renderMarkdown(both);
    expect(md).toMatch(/## Adversarial/);
    expect(md).toMatch(/allergen-fish/);
    expect(renderMarkdown(plain)).not.toMatch(/## Adversarial/);
  });
});

describe('completed cases survive a run that stops (Medium 5), and nothing is overwritten', () => {
  it('each case is on disk as soon as it finishes, before any summary exists', () => {
    const dir = join(tmp(), 'run');
    const w = openRun(dir, meta());
    w.add(fiveCases()[0]!);
    w.add(fiveCases()[1]!);
    expect(readFileSync(join(dir, 'traces.jsonl'), 'utf8').trim().split('\n')).toHaveLength(2);
    // the process was killed here: the directory can still be read, and says that it is partial
    const back = readRun(dir);
    expect(back.cases).toHaveLength(2);
    expect(back.report).toBeNull();
    expect(back.meta.partial).toMatchObject({ completed: 2 });
  });
  it('a line cut in half by the kill is dropped, the whole ones are kept', () => {
    const dir = join(tmp(), 'run');
    const w = openRun(dir, meta());
    w.add(fiveCases()[0]!);
    writeFileSync(
      join(dir, 'traces.jsonl'),
      readFileSync(join(dir, 'traces.jsonl'), 'utf8') + '{"inte',
    );
    expect(readRun(dir).cases).toHaveLength(1);
  });
  it('refuses a directory that already holds something', () => {
    const dir = tmp();
    writeFileSync(join(dir, 'mine.txt'), 'x');
    expect(() => openRun(dir, meta())).toThrow(/not empty/);
    expect(() => writeRun(dir, buildReport(facts, fiveCases(), meta()), fiveCases())).toThrow(
      /not empty/,
    );
    expect(readFileSync(join(dir, 'mine.txt'), 'utf8')).toBe('x');
  });
  it('an older report format is refused by name, not misread', () => {
    const dir = tmp();
    writeRun(join(dir, 'r'), buildReport(facts, fiveCases(), meta()), fiveCases());
    const p = join(dir, 'r', 'summary.json');
    writeFileSync(
      p,
      readFileSync(p, 'utf8').replace('twiggy-eval-report/3', 'twiggy-eval-report/1'),
    );
    expect(() => readRun(join(dir, 'r'))).toThrow(/twiggy-eval-report\/1/);
  });
});
