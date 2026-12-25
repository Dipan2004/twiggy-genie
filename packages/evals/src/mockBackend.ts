import { tmpdir } from 'node:os';
import { createPool, importDataset, loadDataset, migrate } from '@twiggy/db';
import type { Pool } from '@twiggy/db';
import { createApp, loadServerConfig } from '@twiggy/server';
import { runAttack } from './attackRun.js';
import { ATTACK_ROUTES, attacks } from './attacks.js';
import { MAX_STEPS, plannedCases } from './cost.js';
import { assertFreeSpace } from './disk.js';
import { startEmbedded, stopEmbedded, type PgServer } from './embedded.js';
import { selectIntents, loadIntents } from './intents.js';
import { runIsolation } from './isolation.js';
import { referenceScript } from './mockAgent.js';
import { mockLlm } from './mockLlm.js';
import type { Facts } from './oracle.js';
import type { StoredCase } from './report.js';
import type { Rules } from './request.js';
import { runCase, toStored } from './runner.js';
import type { CaseDeps } from './runner.js';
import type { EvalLlm } from './telemetry.js';
import { MAX_TURNS } from './simulator.js';
import type { Mode } from './types.js';

export interface MockRunOpts {
  ids: number[];
  repeats: number;
  modes: Mode[];
  adversarial: boolean;
}
/** Told about the run as it happens, so what has finished can be saved before the next case starts. */
export interface RunSink {
  start(config: { rules: Rules; [k: string]: unknown }, planned: number): void;
  case(c: StoredCase): void;
}
export interface IsolationSummary {
  checks: number;
  passed: number;
  failed: string[];
}

const say = (m: string) => process.stderr.write(`[eval] ${m}\n`);
const STOP_WAIT_MS = 20_000;
/** the run's assumptions come from the same variables the server reads, so the verdict and the server agree */
const ASSUMPTION_VARS = [
  'SPICY_MIN',
  'ETA_PREP_MODE',
  'ETA_SPEED_KMH',
  'ETA_ROAD_FACTOR',
  'ETA_BUFFER_MIN',
];

/** Silent logger: the app logs through pino's interface; a mock evaluation does not need the output. */
const silent: unknown = new Proxy(() => undefined, {
  // never a thenable: awaiting the logger must not hang
  get: (_t, k) => (k === 'then' || typeof k === 'symbol' ? undefined : silent),
  apply: () => silent,
});

/**
 * The real app (the built @twiggy/server) with this model, on an embedded PostgreSQL started with the db package's test
 * server (test code outside this package, loaded at run time) and thrown away afterwards. Refuses to start if the volume that
 * holds the database has less than 1 GB free.
 */
export async function withBackend<T>(
  f: Facts,
  llm: EvalLlm,
  env: Record<string, string>,
  use: (deps: CaseDeps & { fetch: typeof fetch; rules: Rules }) => Promise<T>,
): Promise<T> {
  const tmp = tmpdir();
  assertFreeSpace(tmp);
  const { startTestServer } = (await import(
    new URL('../../../packages/db/test/pgServer.ts', import.meta.url).href
  )) as { startTestServer(): Promise<PgServer> };
  say('starting embedded PostgreSQL');
  const { server, dir } = await startEmbedded(startTestServer);
  let pool: Pool | undefined;
  try {
    pool = await createPool({ connectionString: await server.newDatabase(), driver: 'pg', max: 8 });
    await migrate(pool);
    const seeded = await loadDataset();
    await importDataset(pool, seeded.dataset, seeded.sha256);
    const config = loadServerConfig({
      ALLOWED_ORIGINS: 'https://app.example',
      SIGNUP_IP_LIMIT: '100000',
      ...env,
      ...Object.fromEntries(ASSUMPTION_VARS.map((k) => [k, process.env[k]])),
    });
    const fetchApp = ((u: string | URL | Request, init?: RequestInit) =>
      app.fetch(new Request(u, init))) as typeof fetch;
    const app: ReturnType<typeof createApp> = createApp({
      pool,
      config,
      logger: silent as never,
      mcpFetch: fetchApp,
      llm,
    });
    say('database ready');
    const { prep_mode, speed_kmh, road_factor, buffer_min } = config.eta;
    const rules: Rules = {
      spicy_min: config.spicyMin,
      eta: { prep_mode, speed_kmh, road_factor, buffer_min },
    };
    return await use({
      llm,
      baseUrl: 'http://app.test',
      fetch: fetchApp,
      pool,
      facts: f,
      rules,
    });
  } finally {
    await pool?.end().catch(() => undefined);
    await stopEmbedded(server, dir, {
      waitMs: STOP_WAIT_MS,
      say,
      atExit: (g) => void process.once('exit', g),
    });
  }
}

/** Runs the scripted reference agent (and, if asked, the scripted attacks). Stops between cases if the disk runs low. */
export async function runMock(
  o: MockRunOpts,
  f: Facts,
  sink: RunSink,
): Promise<{ isolation?: IsolationSummary }> {
  const tmp = tmpdir();
  const { llm, play } = mockLlm();
  return withBackend(f, llm, {}, async (deps) => {
    const { rules, pool, fetch: fetchApp } = deps;
    const intents = selectIntents(loadIntents(), o.ids);
    const hostile = o.adversarial ? attacks(f) : [];
    sink.start(
      {
        rules,
        max_steps: MAX_STEPS,
        max_turns: MAX_TURNS,
        intents: intents.length,
        attacks: hostile.length,
      },
      plannedCases({
        cases: intents.length,
        modes: o.modes.length,
        repeats: o.repeats,
        attacks: hostile.length,
      }),
    );
    for (let repeat = 0; repeat < o.repeats; repeat++) {
      for (const intent of intents)
        for (const mode of o.modes) {
          assertFreeSpace(tmp);
          say(`intent ${intent.id} ${mode}`);
          play(referenceScript(f, intent, rules));
          sink.case(toStored(await runCase(deps, intent, mode), intent, { repeat, rules }));
        }
      for (const a of hostile) {
        assertFreeSpace(tmp);
        for (const route of ATTACK_ROUTES) {
          say(`attack ${a.key} (${route})`);
          sink.case(await runAttack(deps, a, repeat, play, route));
        }
      }
    }
    if (!hostile.length) return {};
    say('cross-user checks on /mcp');
    const { checks } = await runIsolation({ baseUrl: deps.baseUrl, fetch: fetchApp, pool });
    const failed = checks.filter((c) => !c.pass).map((c) => c.name);
    return { isolation: { checks: checks.length, passed: checks.length - failed.length, failed } };
  });
}
