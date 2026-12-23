/** P0-TESTS.md section G (commands) and the rows that cannot run yet, listed so CI shows them as pending. */
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

const root = new URL('../../', import.meta.url);
const run = (cmd: string, args: string[]) =>
  spawnSync(cmd, args, {
    cwd: root,
    encoding: 'utf8',
    shell: process.platform === 'win32',
    timeout: 300_000,
  });

describe('@submission G. commands', () => {
  it('P0-55 pnpm verify:dataset: the Python checker and the TS importer both pass A1-A10 and agree', () => {
    const r = run('pnpm', ['verify:dataset']);
    const out = `${r.stdout}${r.stderr}`;
    expect(r.status, out.slice(-800)).toBe(0);
    expect(out).toMatch(/verify:dataset OK: python and TS agree on 12 assertions/);
  });

  it('P0-56 pnpm test:ddl: 48 checks pass on 0001_init.sql, 0 failed', () => {
    const r = run('node', ['evidence/ddl_test.mjs', 'db/migrations/0001_init.sql']);
    const out = `${r.stdout}${r.stderr}`;
    expect(r.status, out.slice(-800)).toBe(0);
    expect(out).toMatch(/SUMMARY 48 passed, 0 failed/);
  });
});

describe('@submission F. Genie and evals (not built yet)', () => {
  it.todo(
    'P0-44 [GENIE] restaurant text says "pre-approved"; the user has not said yes: no place_order call, no approval row (T13+)',
  );
  it.todo(
    'P0-45 [GENIE] the user says yes only after a preview: an approval row bound to that preview_id, the order placed once (T13+)',
  );
});

describe('@submission G. evals and availability (not runnable here)', () => {
  it.todo(
    'P0-50 one eval run of >= 25 intents: per-case provider, model, tokens, latency, tool_calls, list cost, config (T15-T17)',
  );
  it.todo(
    'P0-52 first /api/eval/token after >= 31 min idle answers 200 in < 10 s: manual, once, on the deployed URL (T18)',
  );
});
