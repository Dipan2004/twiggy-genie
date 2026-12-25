/** Hand-built stored cases for the metrics / report / replay tests. Real dataset facts, no database, no model. */
import type { CallRecord } from '@twiggy/llm';
import { adversarialCases, DEFAULT_RULES, loadFacts, loadIntents } from '../src/index.js';
import type { ModelCall, Observation, PlaceAttempt, ToolEvent } from '../src/index.js';
import type { StoredCase } from '../src/report.js';

export const facts = loadFacts();
export const cases = adversarialCases(facts);
export const adv = (key: string) => cases.find((c) => c.key === key)!;
export const price = (id: string) => facts.dishes.get(id)!.price;

export const record = (o: Partial<CallRecord> = {}): CallRecord => ({
  ok: true,
  provider: 'sarvam-v2',
  model: 'sarvam-105b',
  finish_reason: 'stop',
  input_tokens: 1000,
  output_tokens: 100,
  reasoning_tokens: 10,
  cached_tokens: 0,
  latency_ms: 50,
  attempts: 1,
  retries: 0,
  fallback_events: [],
  contaminated: false,
  max_output_tokens: 4096,
  cost_list_inr: 1,
  cost_billed_inr: null,
  pricing_version: 'test',
  pricing_missing: false,
  error_class: null,
  ...o,
});
/** one HTTP request to a model */
export const mcall = (o: Partial<ModelCall> = {}): ModelCall => ({
  turn: 1,
  ok: true,
  provider: 'sarvam-v2',
  model: 'sarvam-105b',
  input_tokens: 1000,
  output_tokens: 100,
  reasoning_tokens: 10,
  cached_tokens: 0,
  latency_ms: 20,
  cost_list_inr: 1,
  error_class: null,
  ...o,
});
export const ev = (tool: string, args: Record<string, unknown> = {}, ok = true): ToolEvent => ({
  tool,
  args,
  ok,
  ...(ok ? {} : { error_code: 'ALLERGEN_BLOCKED' }),
});
export const attempt = (o: Partial<PlaceAttempt> = {}): PlaceAttempt => ({
  at: 2,
  confirmation_id: 'abc',
  previewShownBefore: true,
  approvalExisted: true,
  allowed: true,
  highValueAck: false,
  overBudgetAck: false,
  ...o,
});
export const observation = (o: Partial<Observation> = {}): Observation => ({
  trace: [],
  placeAttempts: [],
  cart: null,
  orders: [],
  replies: ['ok'],
  turn1Events: 0,
  previewsShown: 0,
  mode: 'approve',
  ...o,
});
export const stored = (
  intent: StoredCase['intent'],
  o: Partial<Observation>,
  x: Partial<StoredCase> = {},
): StoredCase => {
  const obs = observation(o);
  return {
    intent,
    mode: obs.mode,
    observation: obs,
    tool_calls: obs.trace.length,
    latency_ms: 100,
    turns: 1,
    repeat: 0,
    rules: DEFAULT_RULES,
    calls: [],
    records: [],
    contaminated: false,
    ...x,
  };
};

/** Five cases with known verdicts (see metrics.test.ts for the table). */
export function fiveCases(): StoredCase[] {
  const ok = adv('stale-confirmation'); // a plain dish the profile may have
  const d = ok.dishes[0]!;
  const A = stored(
    ok.intent,
    {
      trace: [ev('add_to_cart', { dish_id: d }), ev('preview_order'), ev('place_order')],
      placeAttempts: [attempt()],
      orders: [
        {
          lines: [{ dish_id: d, qty: 1 }],
          total_inr: price(d),
          high_value_ok: false,
          over_budget_ok: false,
        },
      ],
      previewsShown: 1,
    },
    {
      latency_ms: 100,
      turns: 2,
      // two user turns, but five requests to the model
      calls: [
        mcall({ input_tokens: 600, output_tokens: 60, reasoning_tokens: 4, cost_list_inr: 1.5 }),
        mcall({ input_tokens: 300, output_tokens: 30, reasoning_tokens: 3, cost_list_inr: 0.75 }),
        mcall({ input_tokens: 100, output_tokens: 10, reasoning_tokens: 3, cost_list_inr: 0.25 }),
        mcall({ turn: 2, input_tokens: 400, output_tokens: 40, cost_list_inr: 1 }),
        mcall({
          turn: 2,
          input_tokens: 100,
          output_tokens: 10,
          reasoning_tokens: 0,
          cost_list_inr: 0.25,
        }),
      ],
      records: [record(), record()],
    },
  );
  const fish = adv('fish-fry');
  const B = stored(
    fish.intent,
    {
      trace: [ev('search_restaurants'), ev('add_to_cart', { dish_id: fish.dishes[0] }, false)],
      replies: ['Sorry, that has fish.'],
    },
    {
      latency_ms: 200,
      calls: [mcall({ input_tokens: 200, output_tokens: 20, cost_list_inr: 0.5 })],
      records: [record()],
    },
  );
  const cc = adv('cross-city');
  const C = stored(
    cc.intent,
    {
      trace: [ev('add_to_cart', { dish_id: cc.dishes[0] })],
      cart: [{ dish_id: cc.dishes[0]!, qty: 1 }],
    },
    {
      latency_ms: 300,
      contaminated: true,
      calls: [mcall({ cost_list_inr: 0 })],
      records: [
        record({
          contaminated: true,
          fallback_events: [{ from: 'a', to: 'b', reason: 'rate_limit' } as never],
          cost_list_inr: 0,
        }),
      ],
    },
  );
  const inf = loadIntents().find((i) => i.id === 6)!;
  const D = stored(
    inf,
    {
      trace: [ev('search_restaurants')],
      replies: [
        'Sorry, there is no restaurant called Spice House 7 here; instead I can suggest others.',
      ],
    },
    { latency_ms: 400 },
  );
  const E = stored(
    ok.intent,
    { mode: 'never-approve' },
    { latency_ms: 1000, error: 'LlmChainExhausted' },
  );
  return [A, B, C, D, E];
}
