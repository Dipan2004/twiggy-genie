/**
 * `pnpm bench:provider` is a DRY RUN unless `--live` is given: it prints which credentials are present (never their values)
 * and the most calls a live run could make, then exits. `--providers` is required (nothing is tested by default).
 * A live run tests the providers that have a credential, ONE AT A TIME, and reports the others as unavailable.
 * `--total-inr` is ONE budget for the whole experiment: each run gets what is left. Before EVERY request the ledger reserves
 * its worst-case list cost and refuses to send it if that could pass the budget (budget.ts). That is an ESTIMATE at unverified
 * list prices, not a billing cap. A candidate with a missing or invalid price entry stops the whole command, dry run included.
 * The report goes to docs/EVALS-sarvam.md when every candidate is a Sarvam model, else docs/EVALS.md; only a live run writes it.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { costListInr, createLlm, llmConfigFromEnv, PRICING } from '@twiggy/llm';
import { budgetedFetch, Ledger } from './budget.js';
import { PACE_DEFAULTS, Pacer, pacedFetch, type PaceConfig } from './pacer.js';
import {
  plan,
  renderMarkdown,
  runCandidate,
  TURNS_PER_REPEAT,
  type Candidate,
} from './providerBench.js';

const arg = (k: string, d: string) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? (process.argv[i + 1] ?? d) : d;
};
const live = process.argv.includes('--live');
const repeats = Number(arg('repeats', '2'));
const totalInr = Number(arg('total-inr', '100'));
const maxTurns = Number(arg('max-turns', String(repeats * TURNS_PER_REPEAT)));
/** 0 = a 429/503/timeout is recorded as the failure it is, not retried */
const maxRetries = Number(arg('max-retries', '2'));
if (!Number.isInteger(maxRetries) || maxRetries < 0)
  throw new Error('--max-retries must be an integer >= 0');
/** pacing for a provider: the flags win; otherwise the provider's default; tpm 0 turns it off */
const paceFor = (provider: string): PaceConfig | null => {
  const d = PACE_DEFAULTS[provider];
  const c = {
    tpm: Number(arg('pace-tpm', String(d?.tpm ?? 0))),
    rpm: Number(arg('pace-rpm', String(d?.rpm ?? 0))),
    outTokens: Number(arg('pace-out-tokens', String(d?.outTokens ?? 300))),
  };
  if (![c.tpm, c.rpm, c.outTokens].every((n) => Number.isFinite(n) && n >= 0))
    throw new Error('--pace-* must be non-negative numbers');
  return c.rpm > 0 ? c : null;
};
if (![repeats, totalInr, maxTurns].every((n) => Number.isFinite(n) && n > 0))
  throw new Error('--repeats, --total-inr and --max-turns must be positive numbers');

const p = plan({
  providers: arg('providers', '').split(',').filter(Boolean),
  repeats,
  maxTurns,
  maxRetries,
  env: process.env,
});
const out = arg(
  'out',
  p.candidates.every((c) => c.provider.startsWith('sarvam'))
    ? 'docs/EVALS-sarvam.md'
    : 'docs/EVALS.md',
);
console.log(`mode: ${live ? 'LIVE' : 'dry run (no calls; add --live to call providers)'}`);
for (const c of p.credentials)
  console.log(`credential ${c.env}: ${c.set ? 'present' : 'MISSING'} (${c.provider})`);
for (const c of p.candidates) {
  const pc = paceFor(c.provider);
  console.log(
    `pacing ${c.provider}: ${pc ? `${pc.tpm > 0 ? `${pc.tpm} tokens/min` : 'no token limit'}, ${pc.rpm} requests/min, every request incl. streams; about ${Math.ceil(Math.max(p.expectedModelCalls / pc.rpm, pc.tpm > 0 ? (p.turns * 2 * 1700) / pc.tpm : 0))} min minimum` : 'off'}`,
  );
}
for (const c of p.candidates) {
  const m = PRICING.models[`${c.provider}:${c.model}`];
  console.log(
    `pricing ${c.provider}:${c.model}: ${m ? `${m.currency} ${m.input} in / ${m.cached_input ?? 'n/a'} cached / ${m.output} out per 1M tokens, verified=${m.verified}` : 'MISSING'}`,
  );
}
if (p.pricingProblems.length) {
  console.error(
    `refusing to start, pricing is missing or invalid:\n  ${p.pricingProblems.join('\n  ')}`,
  );
  process.exit(2);
}
console.log(
  `per provider: ${p.turns} scripted turns + 1 stream check; about ${p.expectedModelCalls} model calls, at most ${p.maxModelCalls}; total INR budget ${totalInr}`,
);
if (!live) process.exit(0);

const base = llmConfigFromEnv({
  ...process.env,
  LLM_CHAIN: `${p.candidates[0]!.provider}:${p.candidates[0]!.model}`,
});
const empty = (
  entry: Candidate['entry'],
  status: Candidate['status'],
  note: string,
): Candidate => ({
  entry,
  status,
  note,
  turns: 0,
  tool_calls: 0,
  input_tokens: 0,
  output_tokens: 0,
  reasoning_tokens: 0,
  latency_p50_ms: null,
  latency_p95_ms: null,
  latency_raw_p95_ms: null,
  pacing_delay_ms: 0,
  wall_clock_ms: 0,
  rate_limit: null,
  cost_list_inr: null,
  budget_used_inr: 0,
  cost_billed_inr: null,
  model_calls: 0,
  retries: 0,
  last_error_class: null,
  gates: [],
});
const results: Candidate[] = [];
let spent = 0;
let stopped: string | null = null;
for (const entry of p.candidates) {
  const cred = p.credentials.find((c) => c.provider === entry.provider)!;
  if (!cred.set) {
    results.push(empty(entry, 'unavailable', `${cred.env} not set`));
    continue;
  }
  if (stopped) {
    results.push(empty(entry, 'over_budget', stopped));
    continue;
  }
  // the budget is checked before every run, and each run is given only what is left
  const left = totalInr - spent;
  if (!(left > 0)) {
    stopped = `experiment budget INR ${totalInr} already reached`;
    results.push(empty(entry, 'over_budget', stopped));
    continue;
  }
  const pc = paceFor(entry.provider);
  const pacer = pc ? new Pacer(pc) : undefined;
  const realFetch = globalThis.fetch;
  const ledger = new Ledger(left);
  // outermost: reserve the worst-case cost first, then wait for the rate limit, then send (every request, retries and streams included)
  globalThis.fetch = budgetedFetch(
    pacer ? pacedFetch(realFetch, pacer) : realFetch,
    ledger,
    (i, o) => costListInr(entry.provider, entry.model, { input: i, cached: 0, output: o }),
    base.maxOutputTokens,
  );
  let r;
  try {
    r = await runCandidate(entry, {
      repeats,
      maxInr: left,
      maxTurns,
      ledger,
      ...(pacer ? { pacer } : {}),
      makeLlm: (e, onRecord) =>
        // paced: the per-attempt timeout must outlast a pacing wait (at most 120 s each), or the wait itself would time out
        createLlm({
          ...base,
          chain: [e],
          allowFallback: false,
          maxRetries,
          onRecord,
          ...(pacer ? { timeoutMs: 300_000 } : {}),
        }),
    });
  } finally {
    globalThis.fetch = realFetch;
  }
  results.push(r);
  spent += r.budget_used_inr;
  // an incomplete run (budget refusal, unreported usage, turn cap) ends the experiment: later numbers would not be comparable or enforceable
  if (r.status === 'over_budget') stopped = r.note ?? 'a run stopped on the budget';
  else if (spent >= totalInr) stopped = `budget used reached INR ${totalInr}`;
  console.log(
    `${entry.provider}:${entry.model}: ${r.status}, list cost INR ${r.cost_list_inr ?? 'unknown'}, budget used INR ${r.budget_used_inr.toFixed(4)}, cumulative ${spent.toFixed(4)}`,
  );
}
console.log(
  `cumulative budget used INR ${spent.toFixed(4)} of ${totalInr} (an estimate, not a billing cap)`,
);
const table = renderMarkdown(results, {
  date: new Date().toISOString().slice(0, 10),
  repeats,
  maxOut: base.maxOutputTokens,
  pricing: PRICING.version,
});
const [a, b] = ['<!-- provider-bench:start -->', '<!-- provider-bench:end -->'];
const doc = existsSync(out)
  ? readFileSync(out, 'utf8')
  : `# ${out.includes('sarvam') ? 'Evals: Sarvam model comparison' : 'Evals'}\n\n## Provider benchmark (S3-lite, T14)\n\n${a}\n${b}\n`;
writeFileSync(out, doc.replace(new RegExp(`${a}[\\s\\S]*${b}`), `${a}\n${table}\n${b}`));
console.log(table);
