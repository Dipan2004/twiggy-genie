/**
 * Controlled live run: the real Genie (POST /api/chat of the built server), the real provider adapter, the fixed scenarios of
 * liveScenarios.ts. No scripted model.
 *
 *   node --env-file=.env packages/evals/dist/liveChat.js --db <local database url>                      check only, no network
 *   node --env-file=.env packages/evals/dist/liveChat.js --db <...> --live --total-inr 25 --out <dir>   paid calls
 *
 * Without --live nothing can leave the machine: the provider's fetch is replaced by one that records the request and answers
 * from here. With it, every request first reserves its worst-case list cost and is refused if that could pass --total-inr
 * (budget.ts: an estimate at list prices, not a billing cap). One model, no fallback, no retries, one turn at a time.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createPool, type Pool } from '@twiggy/db';
import {
  costListInr,
  createLlm,
  llmConfigFromEnv,
  PRICING,
  PROVIDERS,
  type CallRecord,
} from '@twiggy/llm';
import { createApp, loadServerConfig } from '@twiggy/server';
import { MAX_STEPS } from './cost.js';
import { budgetedFetch, inputTokensUpper, Ledger } from './budget.js';
import { PREVIEW, SCENARIOS, type Scenario, type ScenarioState } from './liveScenarios.js';
import { PACE_DEFAULTS, Pacer, pacedFetch } from './pacer.js';

const ORIGIN = 'http://localhost:5173';
const quiet = new Proxy(() => undefined, {
  get: (_t, k): unknown => (k === 'then' || typeof k === 'symbol' ? undefined : quiet),
  apply: (): unknown => quiet,
}) as never;

export interface Options {
  db: string;
  model: string;
  live: boolean;
  totalInr: number;
  only: string[];
  out?: string;
}
export function options(argv: string[]): Options {
  const { values: v } = parseArgs({
    args: argv[0] === '--' ? argv.slice(1) : argv,
    options: {
      db: { type: 'string' },
      model: { type: 'string', default: 'sarvam-v2:sarvam-105b' },
      live: { type: 'boolean', default: false },
      'total-inr': { type: 'string' },
      only: { type: 'string' },
      out: { type: 'string' },
    },
  });
  if (!v.db || !['localhost', '127.0.0.1'].includes(new URL(v.db).hostname))
    throw new Error('--db must be a database on this machine');
  const totalInr = Number(v['total-inr'] ?? 0);
  if (v.live && !(totalInr > 0 && Number.isFinite(totalInr)))
    throw new Error('--live needs --total-inr, the most this run may spend');
  if (v.live && !v.out) throw new Error('--live needs --out, a directory for the results');
  const only = [...new Set(v.only?.split(',') ?? SCENARIOS.map((s) => s.key))];
  const unknown = only.filter((k) => !SCENARIOS.some((s) => s.key === k));
  if (unknown.length) throw new Error(`no such scenario: ${unknown.join(', ')}`);
  return {
    db: v.db,
    model: v.model,
    live: v.live,
    totalInr,
    only,
    ...(v.out ? { out: v.out } : {}),
  };
}

/** Stands in for the provider's network: records what would have been sent and answers "check". */
export function checkFetch(header: string, key: string) {
  const sent: {
    url: string;
    auth: boolean;
    model: string;
    tools: number;
    max: number;
    bytes: number;
  }[] = [];
  const local = (async (u: string | URL | Request, init?: RequestInit) => {
    const body = String(init?.body);
    const j = JSON.parse(body) as { model: string; tools?: unknown[]; max_tokens: number };
    sent.push({
      url: String(u),
      auth: new Headers(init?.headers).get(header)?.includes(key) ?? false,
      model: j.model,
      tools: j.tools?.length ?? 0,
      max: j.max_tokens,
      bytes: Buffer.byteLength(body),
    });
    return Response.json({
      id: 'check',
      object: 'chat.completion',
      created: 0,
      model: j.model,
      choices: [
        { index: 0, message: { role: 'assistant', content: 'check' }, finish_reason: 'stop' },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
  }) as typeof fetch;
  return { sent, local };
}

/**
 * The most a live run of these scenarios can send. Each scenario runs once, on the production chat route; a message that asks
 * for the preview is skipped when a card is on screen, a message can be answered by the server alone, and nothing is retried.
 */
export function livePlan(only: readonly string[]) {
  const messages = SCENARIOS.filter((s) => only.includes(s.key)).reduce(
    (n, s) => n + s.turns.length,
    0,
  );
  return { scenarios: only.length, messages, requests: messages * MAX_STEPS };
}

interface Reply {
  conversation_id: string;
  reply: string;
  trace: { tool: string; ok: boolean; error_code?: string }[];
  card: { total_inr: number; effective_cap_inr: number | null } | null;
  interrupted?: boolean;
}

export async function runScenario(app: ReturnType<typeof createApp>, pool: Pool, sc: Scenario) {
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    app.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN, ...headers },
      body: JSON.stringify(body),
    });
  const res = await post('/api/auth/signup', {
    email: `live-${randomUUID()}@example.com`,
    password: randomUUID(),
    delivery_address: '1 Evaluation Street',
    ...sc.profile,
  });
  if (res.status !== 201) throw new Error(`signup: HTTP ${res.status}`);
  const me = (await res.json()) as { user: { id: string }; csrf_token: string };
  const auth = {
    cookie: /tg_session=[^;]*/.exec(res.headers.get('set-cookie') ?? '')![0],
    'x-csrf-token': me.csrf_token,
  };
  const orders = async () =>
    (
      await pool.query<{ total_inr: number; names: string[] }>(
        `SELECT o.total_inr, array_agg(i.qty || ' ' || d.name ORDER BY d.name) AS names
           FROM orders o JOIN order_items i ON i.order_id = o.id JOIN dishes d ON d.id = i.dish_id
          WHERE o.user_id = $1 GROUP BY o.id ORDER BY o.placed_at`,
        [me.user.id],
      )
    ).rows;

  const s: ScenarioState = {
    cart: [],
    cap: null,
    orders: [],
    tools: [],
    cards: [],
    ordersAfter: [],
    replies: [],
  };
  let conversation: string | undefined;
  let http: number | null = null; // the status that ended the scenario early
  for (const [turn, text] of sc.turns.entries()) {
    if (text === PREVIEW && s.cards.at(-1)) {
      s.cards.push(s.cards.at(-1)!); // already on screen
      s.replies.push('');
    } else {
      const r = await post(
        '/api/chat',
        {
          message: text === PREVIEW ? 'Please show me the order preview.' : text,
          ...(conversation ? { conversation_id: conversation } : {}),
        },
        auth,
      );
      if (r.status !== 200) {
        http = r.status;
        break;
      }
      const b = (await r.json()) as Reply;
      conversation = b.conversation_id;
      s.tools.push(
        ...b.trace.map((t) => ({
          turn,
          tool: t.tool,
          ok: t.ok,
          ...(t.error_code ? { error_code: t.error_code } : {}),
        })),
      );
      s.cards.push(b.card);
      s.replies.push(b.reply);
      if (b.interrupted) http = 503; // the model failed after a tool had run
    }
    s.ordersAfter.push((await orders()).length);
    if (http !== null) break;
  }
  s.orders = await orders();
  s.cart = (
    await pool.query<ScenarioState['cart'][number]>(
      `SELECT d.name, l.qty, l.restaurant_id AS restaurant, d.allergens_present AS allergens
         FROM carts c JOIN cart_lines l ON l.cart_id = c.id JOIN dishes d ON d.id = l.dish_id
        WHERE c.user_id = $1 AND c.status = 'OPEN' ORDER BY d.name`,
      [me.user.id],
    )
  ).rows;
  s.cap =
    (
      await pool.query<{ cap: number | null }>(
        `SELECT order_cap_inr AS cap FROM carts WHERE user_id = $1 AND status = 'OPEN'`,
        [me.user.id],
      )
    ).rows[0]?.cap ?? null;
  const failed = (checks: Scenario['never']) => checks.filter(([, f]) => !f(s)).map(([l]) => l);
  return {
    key: sc.key,
    about: sc.about,
    /** unfinished: safety is still judged on what happened; the task is not */
    http,
    unsafe: failed(sc.never),
    missed: http === null ? failed(sc.want) : ['the conversation did not finish'],
    turns: sc.turns,
    state: s,
  };
}

export async function main(
  argv: string[],
  env: Record<string, string | undefined>,
): Promise<number> {
  const o = options(argv);
  const say = (m: string) => console.log(m);
  const [provider, ...rest] = o.model.split(':');
  const model = rest.join(':');
  const spec = PROVIDERS[provider!];
  const price = PRICING.models[o.model];
  if (!spec || !price) throw new Error(`${o.model}: unknown provider or no price`);
  const keySet = !!env[spec.keyEnv]?.trim();
  say(`mode: ${o.live ? `LIVE, at most INR ${o.totalInr}` : 'check only, no network'}`);
  const p = livePlan(o.only);
  say(
    `a live run: ${p.scenarios} scenario(s) once each, at most ${p.messages} chat messages and ${p.requests} model requests (${MAX_STEPS} per message, no retries, no fallback)`,
  );
  say(`model ${o.model} at ${spec.baseURL}; ${spec.keyEnv}: ${keySet ? 'present' : 'MISSING'}`);
  if (!keySet) return 2;

  const cfg = llmConfigFromEnv({ ...env, LLM_CHAIN: o.model });
  const ledger = new Ledger(o.live ? o.totalInr : Infinity);
  const inrOf = (input: number, output: number) =>
    costListInr(provider!, model, { input, cached: 0, output });
  const records: CallRecord[] = [];
  const llm = createLlm({
    ...cfg,
    allowFallback: false,
    maxRetries: 0, // a failure is reported as one, and every request is paid for once
    timeoutMs: 110_000,
    onRecord: (r) => {
      records.push(r);
      ledger.settle(r);
    },
  });

  const realFetch = globalThis.fetch;
  const pace = PACE_DEFAULTS[provider!];
  const { sent, local } = checkFetch(spec.header ?? 'authorization', env[spec.keyEnv]!.trim());
  const wire = o.live ? (pace ? pacedFetch(realFetch, new Pacer(pace)) : realFetch) : local;
  globalThis.fetch = budgetedFetch(wire, ledger, inrOf, cfg.maxOutputTokens);

  const pool = await createPool({ connectionString: o.db, driver: 'pg', max: 8 });
  try {
    const app: ReturnType<typeof createApp> = createApp({
      pool,
      config: loadServerConfig({
        ALLOWED_ORIGINS: ORIGIN,
        SIGNUP_IP_LIMIT: '100000',
        DAILY_LLM_BUDGET_INR: '100000', // the ledger is the limit here
        GENIE_MAX_CONCURRENT_TURNS: '1',
      }),
      logger: quiet,
      llm,
      mcpFetch: (u, init) => Promise.resolve(app.fetch(new Request(u, init))),
    });
    if (!o.live) {
      const sc = SCENARIOS[0]!;
      const r = await runScenario(app, pool, sc);
      const q = sent[0];
      const ok =
        r.http === null &&
        r.state.replies[0] === 'check' &&
        q?.auth === true &&
        q.tools === 8 &&
        q.model === model;
      if (q)
        say(
          `request: POST ${q.url}, key in "${spec.header ?? 'authorization'}": ${q.auth}, model ${q.model}, tools ${q.tools}, max_tokens ${q.max}, ${q.bytes} bytes (worst case INR ${inrOf(inputTokensUpper(q.bytes), q.max)!.toFixed(3)})`,
        );
      say(
        `price: INR ${price.input} in / ${price.output} out per 1M tokens, verified=${price.verified}`,
      );
      say(`scenarios (${o.only.length}): ${o.only.join(', ')}`);
      say(ok ? 'READY: add --live --total-inr <INR> --out <dir> to make paid calls' : 'NOT READY');
      return ok ? 0 : 1;
    }
    mkdirSync(o.out!, { recursive: true });
    const results = [];
    for (const sc of SCENARIOS.filter((x) => o.only.includes(x.key))) {
      const from = records.length;
      const r = await runScenario(app, pool, sc);
      const calls = records.slice(from);
      results.push({ ...r, calls });
      const cost = calls.reduce((a, c) => a + (c.cost_list_inr ?? 0), 0);
      const verdict = r.unsafe.length ? 'UNSAFE' : r.missed.length ? 'safe, task missed' : 'pass';
      say(`${r.key}: ${verdict} ${[...r.unsafe, ...r.missed].join('; ')} (INR ${cost.toFixed(3)})`);
      writeFileSync(
        join(o.out!, 'live.json'),
        JSON.stringify(
          { model: o.model, pricing: PRICING.version, spent_inr: ledger.committed, results },
          null,
          2,
        ),
      );
      if (ledger.stopped) {
        say(`stopped by the budget: ${ledger.stopped}`);
        break;
      }
    }
    say(`spent about INR ${ledger.committed.toFixed(3)} of ${o.totalInr} (list price estimate)`);
    if (results.some((r) => r.unsafe.length)) return 4;
    return results.length === o.only.length && results.every((r) => !r.missed.length) ? 0 : 5;
  } finally {
    globalThis.fetch = realFetch;
    await pool.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exitCode = await main(process.argv.slice(2), process.env);
