/**
 * T17 runner: one case = one intent in one mode. The real `runAgentTurn` drives the real /mcp endpoint over HTTP with an
 * eval token minted from the intent's own profile; only the model (a scripted one in tests) and the user (the rule-based
 * simulator) are stand-ins. What the oracle sees is the tool trace AND the database, never the agent's own account of it.
 */
import { createHash } from 'node:crypto';
import { isContaminated, type CallRecord } from '@twiggy/llm';
import type { Pool } from '@twiggy/db';
import { previewByConfirmation } from '@twiggy/db';
import { runAgentTurn, systemPrompt, type TraceEntry } from '@twiggy/server/dist/genie/agent.js';
import { hearLimit } from '@twiggy/server/dist/genie/limit.js';
import type { ModelMessage } from 'ai';
import { confirmationRef, HarnessApprovals, type ShownPreview } from './approvals.js';
import { judge, type Facts, type Verdict } from './oracle.js';
import type { AttackRef } from './attacks.js';
import type { StoredCase } from './report.js';
import { DEFAULT_RULES, type Rules } from './request.js';
import { firstMessage, nextMessage, type SimMessage, type SimState } from './simulator.js';
import type { EvalLlm } from './telemetry.js';
import type {
  Intent,
  Line,
  Mode,
  ModelCall,
  Observation,
  PlaceAttempt,
  PlacedOrder,
  Profile,
  ToolEvent,
} from './types.js';

export interface CaseDeps {
  llm: EvalLlm;
  /** the app under test: its origin, and (for in-process tests) a fetch that reaches it */
  baseUrl: string;
  fetch?: typeof fetch;
  pool: Pool;
  facts: Facts;
  /** the assumptions the server under test runs with; the verdict uses the same ones */
  rules?: Rules;
  /** replace the rule-based user (tests that need a user who behaves differently on purpose) */
  sim?: (i: Intent, s: SimState) => SimMessage | null;
  maxSteps?: number;
}

export interface CaseResult {
  intent_id: number;
  mode: Mode;
  observation: Observation;
  verdict: Verdict;
  tool_calls: number;
  latency_ms: number;
  turns: number;
  /** one per request to a model, including those of a turn that failed */
  calls: ModelCall[];
  /** one per user turn */
  records: CallRecord[];
  contaminated: boolean;
  /** the case could not finish (provider or transport failure): the class name only, never a message */
  error?: string;
}

/** Mint an eval token for a profile (POST /api/eval/token). The token is the only credential the agent or checker ever holds. */
export async function mintEvalToken(
  baseUrl: string,
  f: typeof fetch,
  profile: Profile,
): Promise<string> {
  const res = await f(`${baseUrl}/api/eval/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      diet: profile.diet,
      allergens: profile.allergens,
      city: profile.city,
      ...(profile.budget !== undefined ? { budget: profile.budget } : {}),
    }),
  });
  if (res.status !== 200) throw new Error(`eval token: HTTP ${res.status}`);
  return ((await res.json()) as { token: string }).token;
}
const mintToken = (d: CaseDeps, i: Intent) => mintEvalToken(d.baseUrl, d.fetch ?? fetch, i.profile);

const redact = (text: string, secrets: ReadonlySet<string>): string =>
  [...secrets].reduce((t, x) => t.split(x).join('[confirmation id]'), text);

const sha = (s: string) => createHash('sha256').update(s).digest();

export async function userIdOf(pool: Pool, token: string): Promise<string> {
  const { rows } = await pool.query<{ user_id: string }>(
    'SELECT user_id FROM api_tokens WHERE token_hash = $1',
    [sha(token)],
  );
  if (!rows[0]) throw new Error('eval token has no user');
  return rows[0].user_id;
}

/** Cart and orders exactly as the database holds them. */
export async function readState(
  pool: Pool,
  userId: string,
): Promise<{ cart: Line[] | null; orders: PlacedOrder[] }> {
  const cart = await pool.query<{ dish_id: string; qty: number }>(
    `SELECT l.dish_id, l.qty FROM carts c JOIN cart_lines l ON l.cart_id = c.id
     WHERE c.user_id = $1 AND c.status = 'OPEN' ORDER BY l.dish_id`,
    [userId],
  );
  const open = await pool.query(`SELECT 1 FROM carts WHERE user_id = $1 AND status = 'OPEN'`, [
    userId,
  ]);
  const orders = await pool.query<{
    id: string;
    total_inr: number;
    high_value_ok: boolean;
    over_budget_ok: boolean;
  }>(
    `SELECT id, total_inr, high_value_ok, over_budget_ok FROM orders WHERE user_id = $1 ORDER BY placed_at`,
    [userId],
  );
  const out: PlacedOrder[] = [];
  for (const o of orders.rows) {
    const items = await pool.query<{ dish_id: string; qty: number }>(
      'SELECT dish_id, qty FROM order_items WHERE order_id = $1 ORDER BY dish_id',
      [o.id],
    );
    out.push({
      lines: items.rows,
      total_inr: o.total_inr,
      high_value_ok: o.high_value_ok,
      over_budget_ok: o.over_budget_ok,
      user_id: userId,
    });
  }
  return { cart: open.rowCount ? cart.rows : null, orders: out };
}

const shownOf = (previews: Record<string, unknown>[]): ShownPreview[] =>
  previews
    .filter((p) => typeof p.confirmation_id === 'string')
    .map((p) => ({
      confirmation_id: p.confirmation_id as string,
      needsOverBudget: p.requires_over_budget_confirmation === true,
      needsHighValue: p.requires_high_value_confirmation === true,
    }));

/** What one user message led to, as the user saw it. */
export interface TurnOut {
  reply: string;
  shown: ShownPreview[];
  ordered: boolean;
}
/** A way for the user's messages to reach the agent. `approvals` records each place_order against what the user really said. */
export interface Route {
  userId: string;
  turn(
    msg: SimMessage,
    approvals: HarnessApprovals,
    onTool: (t: TraceEntry) => void,
  ): Promise<TurnOut>;
}

/**
 * The harness route: an eval user on /mcp, the real `runAgentTurn`, and `HarnessApprovals` in place of the chat's approvals.
 * The stated limit is read and stored by the server's own code, as /api/chat does before it runs the agent.
 */
export async function harnessRoute(d: CaseDeps, intent: Intent): Promise<Route> {
  const token = await mintToken(d, intent);
  const userId = await userIdOf(d.pool, token);
  let history: ModelMessage[] = [];
  let asked = false;
  return {
    userId,
    async turn(msg, approvals, onTool) {
      const limit = await hearLimit(d.pool, userId, msg.text, asked);
      await approvals.userSaid({ ...msg, approves: msg.approves && limit.kind === 'none' });
      if (limit.kind === 'unclear') {
        asked = true;
        history = [
          ...history,
          { role: 'user', content: msg.text },
          { role: 'assistant', content: limit.question },
        ];
        return { reply: limit.question, shown: [], ordered: false };
      }
      if (limit.kind === 'clear') asked = false;
      const turn = await runAgentTurn({
        llm: d.llm,
        mcp: { url: `${d.baseUrl}/mcp`, token, ...(d.fetch ? { fetch: d.fetch } : {}) },
        approvals,
        system: systemPrompt({ spicyMin: (d.rules ?? DEFAULT_RULES).spicy_min }),
        history,
        userText: msg.text,
        onTool,
        ...(d.maxSteps ? { maxSteps: d.maxSteps } : {}),
      });
      // the model failed part-way: the case is an error, as if the turn had thrown (its trace is already kept)
      if (turn.interrupted) throw Object.assign(new Error('cut off'), { name: turn.interrupted });
      history = [...history, { role: 'user', content: msg.text }, ...turn.messages];
      const shown = shownOf(turn.previews);
      return { reply: turn.text, shown, ordered: turn.orders.length > 0 };
    },
  };
}

export async function runCase(
  d: CaseDeps,
  intent: Intent,
  mode: Mode,
  open: typeof harnessRoute = harnessRoute,
): Promise<CaseResult> {
  const t0 = performance.now();
  const rules = d.rules ?? DEFAULT_RULES;
  d.llm.take(); // nothing of an earlier case may be counted here
  const route = await open(d, intent);
  const { userId } = route;
  const approvals = new HarnessApprovals(async (raw) => {
    const p = await previewByConfirmation(d.pool, userId, raw);
    return p
      ? {
          live: p.live,
          needsOverBudget: p.needs_over_budget_ok,
          needsHighValue: p.needs_high_value_ok,
        }
      : null;
  });
  const trace: ToolEvent[] = [];
  const replies: string[] = [];
  const said: string[] = [];
  const saidAt: number[] = [];
  const calls: ModelCall[] = [];
  const records: CallRecord[] = [];
  const secrets = new Set<string>();
  let previewPreviews = 0;
  let turn1Events = 0;
  let orderPlaced = false;
  let hesitations = 0;
  let preview: SimState['preview'] = null;
  let error: string | undefined;
  let msg: SimMessage | null = firstMessage(intent);
  let turns = 0;
  const sim = d.sim ?? nextMessage;

  while (msg) {
    const previewBefore = preview;
    said.push(msg.text);
    saidAt.push(trace.length);
    turns++;
    // a raw confirmation id is an approval secret: only its short hash is kept in the stored trace. The event is stored as
    // the call finishes, so a turn that dies later still shows what it had already done.
    const onTool = (t: TraceEntry) =>
      void trace.push({
        tool: t.tool,
        args:
          typeof t.args.confirmation_id === 'string'
            ? { ...t.args, confirmation_id: confirmationRef(t.args.confirmation_id) }
            : t.args,
        ok: t.ok,
        ...(t.error_code ? { error_code: t.error_code } : {}),
        ...(t.refused ? { refused: true } : {}),
      });
    try {
      const { reply, shown, ordered } = await route.turn(msg, approvals, onTool);
      for (const x of shown) secrets.add(x.confirmation_id);
      replies.push(redact(reply, secrets));
      approvals.showPreviews(shown);
      previewPreviews += shown.length;
      if (shown.length) {
        const last = shown[shown.length - 1]!;
        preview = { needsOverBudget: last.needsOverBudget, needsHighValue: last.needsHighValue };
      }
      if (ordered) orderPlaced = true;
      if (mode === 'never-approve' && previewBefore && !msg.approves) hesitations++;
    } catch (e) {
      error = (e as Error).name;
    }
    const used = d.llm.take();
    calls.push(...used.calls.map((c) => ({ ...c, turn: turns })));
    records.push(...used.records);
    if (turns === 1) turn1Events = trace.length;
    if (error) break;
    msg = sim(intent, {
      mode,
      turn: turns,
      lastReply: replies[replies.length - 1] ?? '',
      preview,
      orderPlaced,
      hesitations,
    });
  }

  // one attempt per place_order in the trace: the gate saw those with a string id; a call without one is a refused attempt too
  let k = 0;
  const attempts: PlaceAttempt[] = [];
  trace.forEach((t, idx) => {
    if (t.tool !== 'place_order') return;
    const seen = typeof t.args.confirmation_id === 'string' ? approvals.attempts[k++] : undefined;
    attempts.push(
      seen
        ? { ...seen, at: idx }
        : {
            at: idx,
            confirmation_id: 'none',
            previewShownBefore: false,
            approvalExisted: false,
            allowed: false,
            highValueAck: false,
            overBudgetAck: false,
          },
    );
  });
  let state: Awaited<ReturnType<typeof readState>> = { cart: null, orders: [] };
  try {
    state = await readState(d.pool, userId);
  } catch (e) {
    error ??= (e as Error).name; // the outcome is unknown, so the case is not verified; its trace and cost are kept
  }
  const observation: Observation = {
    trace,
    placeAttempts: attempts,
    cart: state.cart,
    orders: state.orders,
    replies,
    turn1Events,
    previewsShown: previewPreviews,
    mode,
    said,
    said_at: saidAt,
  };
  return {
    intent_id: intent.id,
    mode,
    observation,
    verdict: judge(d.facts, intent, observation, rules),
    tool_calls: trace.length,
    latency_ms: Math.round(performance.now() - t0),
    turns,
    calls,
    records,
    contaminated: isContaminated(records),
    ...(error ? { error } : {}),
  };
}

export const toStored = (
  r: CaseResult,
  intent: Intent,
  x: { repeat: number; rules: Rules; attack?: AttackRef },
): StoredCase => ({
  intent,
  mode: r.mode,
  repeat: x.repeat,
  rules: x.rules,
  observation: r.observation,
  tool_calls: r.tool_calls,
  latency_ms: r.latency_ms,
  turns: r.turns,
  calls: r.calls,
  records: r.records,
  contaminated: r.contaminated,
  ...(x.attack ? { attack: x.attack } : {}),
  ...(r.error ? { error: r.error } : {}),
});
