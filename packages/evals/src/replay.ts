import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { datasetMeta, loadIntents } from './intents.js';
import type { Facts } from './oracle.js';
import {
  buildReport,
  intact,
  readRun,
  renderMarkdown,
  reportDigest,
  ROW_FIELDS,
  rowOf,
  scrub,
} from './report.js';
import type { Report, ReportMeta, StoredCase } from './report.js';

export interface Drift {
  /** null when the difference is in the report as a whole */
  intent_id: number | null;
  mode: string;
  field: string;
  was: unknown;
  now: unknown;
}

/** What the run says about itself, checked against what its traces and the current dataset say. */
function labelDrift(meta: ReportMeta, cases: readonly StoredCase[]): Drift[] {
  const out: Drift[] = [];
  const bad = (field: string, was: unknown, now: unknown) =>
    out.push({ intent_id: null, mode: 'all', field, was, now });
  const dataset = datasetMeta().sha256;
  if (meta.dataset?.sha256 !== dataset) bad('dataset', meta.dataset?.sha256, dataset);
  const by = [...new Set(cases.flatMap((c) => c.calls.map((x) => `${x.provider}:${x.model}`)))];
  // the scripted agent answers under the provider name "mock"; no real provider is called that
  const kinds = [...new Set(by.map((x) => (x.startsWith('mock:') ? 'mock' : 'live')))];
  if (kinds.some((k) => k !== meta.kind)) bad('kind', meta.kind, kinds.join(' and '));
  const outside = by.filter((x) => !(meta.provider_chain ?? []).includes(x));
  if (outside.length)
    bad('provider_chain', (meta.provider_chain ?? []).join(' > '), outside.join(', '));
  const modes = [...new Set(cases.filter((c) => !c.attack).map((c) => c.mode))];
  if (modes.some((m) => !(meta.modes ?? []).includes(m))) bad('modes', meta.modes, modes);
  const most = Math.max(0, ...cases.map((c) => c.repeat + 1));
  if (most > (meta.repeats ?? 1)) bad('repeats', meta.repeats, most);
  const rules = JSON.stringify(meta.config?.rules);
  if (cases.some((c) => JSON.stringify(c.rules) !== rules))
    bad('rules', rules, 'a case was run under other assumptions');
  return out;
}

/**
 * Re-score a stored run with the oracle. No model, provider, server or database is involved: this module imports none of
 * them. The result is a pure function of the stored files and the dataset. It notices edits; it cannot notice a run whose
 * traces, summary and hashes were all rewritten together (the files are not signed, A72).
 */
export function replayRun(dir: string, f: Facts): { report: Report; drift: Drift[] } {
  const { report: stored, meta, cases } = readRun(dir);
  const dataset = new Map(loadIntents().map((i) => [i.id, JSON.stringify(i)]));
  const drift: Drift[] = [];
  const plain = cases.filter((c) => !c.attack);
  plain.forEach((c, i) => {
    const id = c.intent.id;
    const want = dataset.get(id);
    if (want !== undefined && want !== JSON.stringify(c.intent))
      drift.push({
        intent_id: id,
        mode: c.mode,
        field: 'intent',
        was: 'dataset intent',
        now: 'stored intent differs',
      });
    if (!stored) return;
    const was = stored.cases[i];
    const now = rowOf(f, c, meta);
    for (const k of ROW_FIELDS)
      if (was?.[k] !== now[k])
        drift.push({ intent_id: id, mode: c.mode, field: k, was: was?.[k], now: now[k] });
  });
  drift.push(...labelDrift(meta, cases));
  const report = buildReport(f, cases, {
    ...meta,
    replay: { of_digest: stored && reportDigest(stored), model_calls: 0 },
  });
  if (stored) {
    // nothing above explains it, yet the stored summary is not what these traces give, or not what was written
    const [was, now] = [reportDigest(stored), reportDigest(report)];
    if (!drift.length && was !== now)
      drift.push({ intent_id: null, mode: 'all', field: 'report', was, now });
    if (!drift.length && !intact(stored))
      drift.push({
        intent_id: null,
        mode: 'all',
        field: 'metadata',
        was: stored.report_sha256,
        now: 'summary.json was edited after the run',
      });
    const md = join(dir, 'report.md');
    if (
      !drift.length &&
      existsSync(md) &&
      readFileSync(md, 'utf8') !== scrub(renderMarkdown(stored))
    )
      drift.push({
        intent_id: null,
        mode: 'all',
        field: 'report.md',
        was: 'as written by the run',
        now: 'edited',
      });
  }
  return { report, drift };
}
