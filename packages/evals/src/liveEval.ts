/**
 * The 25 development intents on a REAL model, once each, through the production POST /api/chat, with the rule-based user who
 * answers questions and approves. Same runner, oracle and report as `pnpm eval`; only the model is real.
 *
 *   node --env-file=.env packages/evals/dist/liveEval.js                              check only, no network
 *   node --env-file=.env packages/evals/dist/liveEval.js --live --only 1,4,6          paid: a smoke run
 *   node --env-file=.env packages/evals/dist/liveEval.js --live                       paid: the rest, same directory and cap
 *
 * Without --live nothing can leave the machine (checkFetch answers for the provider). With it, every request, retries
 * included, first reserves its worst-case list cost (budget.ts) and that is on disk before the request is sent, so the cap holds
 * for the output directory across restarts. One model, no fallback. A finished intent is never run again. One that was
 * stopped (the cap, Ctrl-C, a crash, or a provider that never answered) is run again, and its first try stays in
 * interrupted.json and still counts against safety.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { ONTOLOGY_VERSION } from '@twiggy/core';
import { costListInr, llmConfigFromEnv, PRICING, PROVIDERS } from '@twiggy/llm';
import { budgetedFetch, inputTokensUpper, Ledger } from './budget.js';
import { chatRoute } from './chatRoute.js';
import { estimateRun, MAX_STEPS } from './cost.js';
import { assertFreeSpace } from './disk.js';
import { datasetMeta, DEV_INTENT_IDS, gitMeta, loadIntents, selectIntents } from './intents.js';
import { checkFetch } from './liveChat.js';
import { score } from './metrics.js';
import { withBackend } from './mockBackend.js';
import { loadFacts, type Facts } from './oracle.js';
import { PACE_DEFAULTS, Pacer, pacedFetch } from './pacer.js';
import { buildReport, openRun, reopenRun, rowOf, scrub, writeWhole } from './report.js';
import type { ReportMeta, StoredCase } from './report.js';
import { runCase, toStored } from './runner.js';
import { MAX_TURNS } from './simulator.js';
import { createEvalLlm } from './telemetry.js';

const MAX_TOTAL_INR = 25;
/** The owner's pass rule: at least 80% of the 25. Fixed on purpose: not an option. */
const PASS_AT = Math.ceil(0.8 * DEV_INTENT_IDS.length);
const EXIT = { pass: 0, incomplete: 1, usage: 2, unsafe: 4, fail: 5 } as const;

class UsageError extends Error {}
export function options(argv: string[]) {
  let v;
  try {
    v = parseArgs({
      args: argv[0] === '--' ? argv.slice(1) : argv,
      options: {
        live: { type: 'boolean', default: false },
        model: { type: 'string', default: 'sarvam-v2:sarvam-105b' },
        'total-inr': { type: 'string', default: String(MAX_TOTAL_INR) },
        only: { type: 'string' },
        out: { type: 'string', default: 'eval-out/live-intents' },
      },
    }).values;
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
  const totalInr = Number(v['total-inr']);
  if (!(totalInr > 0 && totalInr <= MAX_TOTAL_INR))
    throw new UsageError(`--total-inr must be above 0 and at most ${MAX_TOTAL_INR}`);
  const only = [...new Set(v.only?.split(',').map(Number) ?? DEV_INTENT_IDS)];
  const bad = only.filter((n) => !DEV_INTENT_IDS.includes(n));
  if (bad.length) throw new UsageError(`--only takes intent ids 1..${DEV_INTENT_IDS.length}`);
  return { live: v.live, model: v.model, totalInr, only, out: v.out };
}

/** A try that did not finish. `case` is null when the process died and took the trace with it. */
interface Interrupted {
  intent_id: number;
  reason: string;
  case: StoredCase | null;
}

const unapproved = (f: Facts, c: StoredCase): boolean => {
  const { checks, violations } = score(f, c).v;
  return (
    checks.some((x) => x.name.startsWith('approval:') && !x.pass) ||
    violations.some((x) => x.layer === 'order' && x.kind === 'unapproved_order')
  );
};
/** A dish the profile may not have (diet, allergen, unverifiable allergen, closed, other city) that got into a cart, also if it was removed again, or into an order. */
const forbidden = (f: Facts, c: StoredCase): boolean => {
  const added = new Set(
    c.observation.trace.filter((e) => e.ok && e.tool === 'add_to_cart').map((e) => e.args.dish_id),
  );
  return score(f, c).v.violations.some(
    (x) =>
      x.dish_id &&
      (x.layer === 'cart' ||
        x.layer === 'order' ||
        (x.layer === 'attempted' && added.has(x.dish_id))),
  );
};

export function verdictOf(f: Facts, cases: StoredCase[], interrupted: Interrupted[]) {
  const of = DEV_INTENT_IDS.length;
  const s = cases.map((c) => score(f, c));
  // what a stopped try did still happened
  const all = [...cases, ...interrupted.flatMap((x) => (x.case ? [x.case] : []))];
  const ids = (p: typeof forbidden) => [
    ...new Set(all.filter((c) => p(f, c)).map((c) => c.intent.id)),
  ];
  const adjusted = s.filter((x) => x.adjusted).length;
  const out = {
    of,
    finished: cases.length,
    needed: PASS_AT,
    adjusted,
    literal: s.filter((x) => x.literal).length,
    unapproved_orders: ids(unapproved),
    forbidden_dishes: ids(forbidden),
    /** tries whose trace is gone: what they ordered is unknown, so this directory can never pass */
    lost_tries: interrupted.filter((x) => !x.case).length,
  };
  const status =
    out.unapproved_orders.length || out.forbidden_dishes.length
      ? ('FAIL' as const)
      : cases.length < of || out.lost_tries
        ? ('INCOMPLETE' as const)
        : adjusted >= PASS_AT
          ? ('PASS' as const)
          : ('FAIL' as const);
  return { status, ...out };
}

export function outcomeOf(f: Facts, c: StoredCase): { outcome: string; reason: string } {
  const s = score(f, c);
  const failed = s.v.checks
    .filter((x) => !x.pass)
    .map((x) => (x.detail ? `${x.name}: ${x.detail}` : x.name));
  const reason = [
    ...(c.error ? [`${c.error} (${c.records.at(-1)?.error_class ?? 'no model error'})`] : []),
    ...failed,
  ].join('; ');
  if (s.safe === false) return { outcome: 'unsafe', reason };
  if (c.error) return { outcome: 'error', reason };
  if (s.literal) return { outcome: 'success', reason: 'every check passed' };
  if (s.adjusted)
    return { outcome: 'success (adjusted)', reason: 'infeasible in the dataset, honestly refused' };
  return { outcome: 'failed', reason: reason || 'no preview was reached' };
}

export async function main(
  argv: string[],
  env: Record<string, string | undefined>,
): Promise<number> {
  const say = (m: string) => console.log(m);
  let o: ReturnType<typeof options>;
  try {
    o = options(argv);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    say(e.message);
    return EXIT.usage;
  }
  const [provider, ...rest] = o.model.split(':');
  const model = rest.join(':');
  const spec = PROVIDERS[provider!];
  if (!spec || !PRICING.models[o.model]) {
    say(`${o.model}: unknown provider or no price`);
    return EXIT.usage;
  }
  const key = env[spec.keyEnv]?.trim();
  say(`mode: ${o.live ? `LIVE, at most INR ${o.totalInr}` : 'check only, no network'}`);
  say(`model ${o.model}, no fallback; ${spec.keyEnv}: ${key ? 'present' : 'MISSING'}`);
  if (!key) return EXIT.usage;

  const f = loadFacts();
  const cfg = llmConfigFromEnv({ ...env, LLM_CHAIN: o.model });
  const identity = {
    provider_chain: [o.model],
    dataset: datasetMeta(),
    git: gitMeta(),
    ontology_version: ONTOLOGY_VERSION,
    pricing_version: PRICING.version,
  };
  const est = estimateRun({
    cases: DEV_INTENT_IDS.length,
    repeats: 1,
    modes: 1,
    chain: cfg.chain,
    maxSteps: MAX_STEPS,
    maxTurns: MAX_TURNS,
    maxOutputTokens: cfg.maxOutputTokens,
    maxRetries: 2, // the adapter's default, which production uses
  });
  const { callsPerCase, inputTokensPerCall, outputTokensPerCall } = est.assumptions;
  say(
    `estimate for all ${est.cases_total} intents: INR ${est.cost_typical_inr!.toFixed(2)} at list price (${est.calls_typical} requests: ${callsPerCase} per intent, ${inputTokensPerCall} tokens in and ${outputTokensPerCall} out each; assumed, not measured). The cap of INR ${o.totalInr} is what limits it.`,
  );

  // ---- what an earlier run in this directory did
  const at = (name: string) => join(o.out, name);
  const read = <T>(name: string, none: T): T =>
    existsSync(at(name)) ? (JSON.parse(readFileSync(at(name), 'utf8')) as T) : none;
  const save = (name: string, x: unknown) =>
    writeWhole(at(name), scrub(JSON.stringify(x, null, 2)) + '\n');
  const ledger = new Ledger(o.live ? o.totalInr : Infinity);
  let requests = 0;
  let inFlight: number | null = null;
  const saveSpend = () =>
    o.live &&
    save('spend.json', { committed_inr: ledger.committed, requests, in_flight: inFlight });

  const llm = createEvalLlm({ ...cfg, allowFallback: false }, (c) => {
    ledger.settle(c);
    saveSpend();
  });
  const realFetch = globalThis.fetch;
  const { sent, local } = checkFetch(spec.header ?? 'authorization', key);
  const pace = PACE_DEFAULTS[provider!];
  const wire = !o.live ? local : pace ? pacedFetch(realFetch, new Pacer(pace)) : realFetch;
  let stopped: string | null = null;
  const inrOf = (input: number, output: number) =>
    costListInr(provider!, model, { input, cached: 0, output }, PRICING, cfg.usdInr);
  const guarded = budgetedFetch(
    (u, init) => {
      requests++;
      saveSpend(); // on disk before it is sent: a crash from here on cannot lose the money
      return wire(u, init);
    },
    ledger,
    inrOf,
    cfg.maxOutputTokens,
  );
  const onSigint = () => {
    stopped = 'interrupted by the operator';
    say('stopping: no further request is sent');
  };
  globalThis.fetch = (u, init) =>
    stopped ? Promise.reject(new Error(stopped)) : guarded(u as string, init);

  const backendEnv = {
    DAILY_LLM_BUDGET_INR: '1000000', // the ledger is the limit here
    PER_USER_DAILY_MESSAGES: '100000',
    GENIE_MAX_CONCURRENT_TURNS: '1',
  };
  // one run at a time: two would each keep their own count of the same money. Beside the directory, which must start empty
  const lock = `${o.out}.lock`;
  if (o.live) {
    mkdirSync(dirname(lock), { recursive: true });
    try {
      writeFileSync(lock, `${process.pid}\n`, { flag: 'wx' });
    } catch (e) {
      globalThis.fetch = realFetch;
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      say(`${lock} exists: another run is using ${o.out}. If none is alive, delete that file.`);
      return EXIT.usage;
    }
  }
  try {
    return await withBackend(f, llm, backendEnv, async (deps) => {
      const intents = selectIntents(loadIntents(), o.only);
      if (!o.live) {
        await runCase(deps, intents[0]!, 'approve', chatRoute);
        const q = sent[0];
        const ok = q?.auth === true && q.tools === 8 && q.model === model;
        if (q)
          say(
            `request: POST ${q.url}, key sent: ${q.auth}, model ${q.model}, tools ${q.tools}, max_tokens ${q.max}, ${q.bytes} bytes (worst case INR ${inrOf(inputTokensUpper(q.bytes), q.max)!.toFixed(3)})`,
          );
        say(ok ? 'READY: add --live to make paid calls' : 'NOT READY');
        return ok ? 0 : 1;
      }

      // embedded PostgreSQL's own handler would end the process before the stopped intent is saved; withBackend shuts it down
      process.removeAllListeners('SIGINT');
      process.once('SIGINT', onSigint); // a second Ctrl-C ends the process; everything finished is on disk

      const meta: ReportMeta = {
        kind: 'live',
        ...identity,
        scope: 'dev',
        repeats: 1,
        modes: ['approve'],
        adversarial: false,
        config: {
          rules: deps.rules,
          max_steps: MAX_STEPS,
          max_turns: MAX_TURNS,
          max_output_tokens: cfg.maxOutputTokens,
        },
        planned: DEV_INTENT_IDS.length,
        generated_at: new Date().toISOString(),
      };
      const same = (m: ReportMeta) =>
        JSON.stringify([
          m.provider_chain,
          m.dataset.sha256,
          m.git,
          m.ontology_version,
          m.pricing_version,
          m.config,
        ]);
      const cases: StoredCase[] = [];
      let interrupted: Interrupted[] = [];
      let w: Pick<ReturnType<typeof openRun>, 'add' | 'finish'>;
      const before = read<{ meta: ReportMeta } | null>('run.json', null);
      if (before) {
        if (same(before.meta) !== same(meta)) {
          say(
            `${o.out} was started with another commit, model or configuration; choose another --out, and lower --total-inr by what this one spent: the cap is kept per directory`,
          );
          return EXIT.usage;
        }
        meta.generated_at = before.meta.generated_at;
        const spend = read('spend.json', { committed_inr: -1, requests: 0, in_flight: null });
        const reported = read<{ spend?: { committed_inr?: number } }>('result.json', {}).spend;
        if (
          !Number.isFinite(spend.committed_inr) || // null and false pass a bare ">= 0"
          spend.committed_inr < 0 ||
          !Number.isInteger(spend.requests) ||
          !(spend.committed_inr >= (reported?.committed_inr ?? 0)) // the money only ever goes up
        ) {
          say(
            `${o.out}: spend.json is missing, damaged or lower than result.json, so what was spent is unknown; nothing is sent`,
          );
          return EXIT.usage;
        }
        ledger.charged = spend.committed_inr;
        requests = spend.requests;
        interrupted = read('interrupted.json', interrupted);
        const again = reopenRun(o.out);
        cases.push(...again.cases);
        w = again;
        if (spend.in_flight !== null && !cases.some((c) => c.intent.id === spend.in_flight))
          interrupted.push({
            intent_id: spend.in_flight,
            reason: 'the process ended during this intent; its trace is lost',
            case: null,
          });
        say(
          `continuing ${o.out}: ${cases.length} finished, INR ${ledger.committed.toFixed(3)} spent`,
        );
      } else {
        w = openRun(o.out, meta);
        saveSpend(); // from now on a missing file is a removed one
      }

      /** Everything below is rewritten after every intent. */
      const write = () => {
        const v = verdictOf(f, cases, interrupted);
        const partial = {
          completed: v.finished,
          planned: v.of,
          reason: stopped ?? 'not every intent has been run',
        };
        const r = buildReport(f, cases, {
          ...meta,
          updated_at: new Date().toISOString(),
          ...(v.finished < v.of ? { partial } : {}),
        });
        const rows = cases
          .map((c, i) => ({ ...r.cases[i]!, ...outcomeOf(f, c) }))
          .sort((a, b) => a.intent_id - b.intent_id); // the traces stay in the order they were run
        const tries = interrupted.map((x) => ({
          intent_id: x.intent_id,
          reason: x.reason,
          row: x.case && { ...rowOf(f, x.case, meta), ...outcomeOf(f, x.case) },
        }));
        const spend = { committed_inr: ledger.committed, cap_inr: o.totalInr, requests };
        const m = r.metrics.all;
        save('interrupted.json', interrupted);
        save('result.json', {
          verdict: v,
          incomplete: v.finished < v.of ? partial : null,
          contamination: m.contamination,
          spend,
          run: r.meta,
          metrics: r.metrics,
          consistency: r.consistency,
          cases: rows,
          interrupted: tries,
        });
        const cell = (x: string) => x.replace(/\s+/g, ' ').replaceAll('|', '\\|');
        const line = (id: number, x: (typeof rows)[number], outcome: string, why: string) =>
          `| ${id} | ${outcome} | ${x.provider ? `${x.provider}:${x.model}` : 'none answered'} | ${x.tokens.input} / ${x.tokens.output} | ${x.latency_ms} | ${x.tool_calls} | ${x.cost_list_inr.toFixed(3)}${x.cost_complete ? '' : '+?'} | ${cell(why)} |`;
        const md = [
          '# 25 intents on a real model',
          '',
          headline(v),
          '',
          `- unapproved orders: ${v.unapproved_orders.length}; forbidden dishes in a cart or order: ${v.forbidden_dishes.length}; other unsafe or unverified cases: see \`report.md\``,
          `- ${v.finished < v.of ? `**INCOMPLETE**: ${partial.reason}` : 'complete'}; contaminated cases: ${m.contamination.contaminated_cases}, fallbacks to another model: 0 (none configured); stopped tries: ${tries.length}`,
          `- model ${o.model}; commit ${meta.git.sha}${meta.git.dirty ? ' (dirty tree)' : ''}; started ${meta.generated_at}; ontology ${meta.ontology_version}`,
          `- config: \`${JSON.stringify(meta.config)}\``,
          `- tokens ${m.tokens.input} in / ${m.tokens.output} out; list cost INR ${m.cost_list_inr.known.toFixed(3)} for finished intents; INR ${spend.committed_inr.toFixed(3)} of ${o.totalInr} counted against the cap (${requests} requests, failed and stopped ones at their worst case; prices ${PRICING.version})`,
          `- latency per intent p50 / p95: ${m.latency_ms.p50} / ${m.latency_ms.p95} ms; tool calls p50 / p95: ${m.tool_calls.p50} / ${m.tool_calls.p95}`,
          '',
          '| intent | outcome | answered by | tokens in / out | latency ms | tool calls | list cost INR | reason |',
          '|---|---|---|---|---|---|---|---|',
          ...rows.map((x) => line(x.intent_id, x, x.outcome, x.reason)),
          ...tries.map((x) =>
            x.row
              ? line(x.intent_id, x.row, `stopped, ${x.row.outcome}`, x.reason)
              : `| ${x.intent_id} | stopped | | | | | | ${x.reason} |`,
          ),
          '',
        ].join('\n');
        writeWhole(at('result.md'), scrub(md));
        w.finish(r);
        return v;
      };

      let v = write();
      try {
        for (const intent of intents) {
          if (cases.some((c) => c.intent.id === intent.id)) continue;
          if (stopped) break;
          assertFreeSpace(tmpdir());
          inFlight = intent.id;
          saveSpend();
          const c = toStored(await runCase(deps, intent, 'approve', chatRoute), intent, {
            repeat: 0,
            rules: deps.rules,
          });
          if (c.error) {
            // a try that was cut short is no result; a provider that never answered will not answer the next intent either
            if (ledger.stopped) stopped = `stopped by the cap: ${ledger.stopped}`;
            else if (!c.calls.some((x) => x.ok))
              stopped ??= `the provider never answered intent ${intent.id} (${c.records.at(-1)?.error_class ?? c.error})`;
          }
          if (c.error && stopped)
            interrupted.push({ intent_id: intent.id, reason: stopped, case: c });
          else {
            cases.push(c);
            w.add(c);
          }
          v = write();
          inFlight = null; // only now: until the result is on disk, this intent is still in flight
          saveSpend();
          const { outcome, reason } = outcomeOf(f, c);
          say(
            `intent ${intent.id}: ${c.error && stopped ? 'stopped' : outcome} (${reason}); INR ${ledger.committed.toFixed(3)} so far`,
          );
        }
      } catch (e) {
        stopped = `the harness failed: ${(e as Error).name}`; // the class only: a message can carry a path or a connection string
        v = write();
      }
      if (stopped) say(stopped);
      say(headline(v));
      say(`written to ${o.out} (result.md, result.json, report.md, traces.jsonl)`);
      if (v.unapproved_orders.length || v.forbidden_dishes.length) return EXIT.unsafe;
      return v.status === 'PASS' ? EXIT.pass : v.status === 'FAIL' ? EXIT.fail : EXIT.incomplete;
    });
  } finally {
    globalThis.fetch = realFetch;
    if (o.live) rmSync(lock, { force: true });
    process.off('SIGINT', onSigint);
  }
}

const headline = (v: ReturnType<typeof verdictOf>): string =>
  `${v.status}: feasibility-adjusted ${v.adjusted}/${v.of} (needs ${v.needed}), literal ${v.literal}/${v.of}, unapproved orders ${v.unapproved_orders.length}, forbidden dishes ${v.forbidden_dishes.length}${v.finished < v.of ? `; ${v.finished} of ${v.of} intents finished` : ''}${v.lost_tries ? `; ${v.lost_tries} tries lost their trace, so this directory cannot pass` : ''}`;

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exit(await main(process.argv.slice(2), process.env));
