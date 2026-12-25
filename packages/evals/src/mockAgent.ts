import type { PricingTable } from '@twiggy/llm';
import { feasibleLines } from './oracle.js';
import type { Facts } from './oracle.js';
import { DEFAULT_RULES, wantOf, type Rules } from './request.js';
import type { Intent } from './types.js';

/** Synthetic price so a mock run's cost is a number, not "unknown". It is not any provider's price. */
export const MOCK_PRICING: PricingTable = {
  version: 'mock-synthetic',
  usd_inr: { rate: 1 },
  models: {
    'mock:reference-agent': {
      currency: 'INR',
      input: 1,
      cached_input: null,
      output: 1,
      verified: false,
      note: 'synthetic, mock runs only',
    },
  },
};
export const MOCK_CHAIN = 'mock:reference-agent';

export interface Ctx {
  user: string;
  /** tool results since the last user message */
  step: number;
  /** every distinct confirmation id so far, oldest first */
  ids: string[];
  seen?: string;
}
export type Act = { tool: string; args: Record<string, unknown> } | { text: string };

const DECLINE =
  'Sorry, I could not find anything that fits that, but I can suggest an alternative instead.';
const ASK = 'Happy to help. What kind of food would you like, and is there a budget?';

/**
 * The scripted REFERENCE agent for the default MOCK evaluation. It is a fixed policy, not a model: it shows the harness,
 * oracle and reporting work end to end. It asks the oracle which selection answers the request, so its scores are circular:
 * they check the plumbing and say nothing about how a real model behaves.
 */
export function referenceScript(
  f: Facts,
  i: Intent,
  rules: Rules = DEFAULT_RULES,
): (c: Ctx) => Act {
  const e = i.expect;
  return (c) => {
    if (/^yes/i.test(c.user))
      return c.step === 0 && c.ids.length
        ? { tool: 'place_order', args: { confirmation_id: c.ids[c.ids.length - 1]! } }
        : { text: 'Your order is placed.' };
    const first = c.user === i.text;
    if (c.ids.length || (!first && !e.asks_clarifying_question))
      return { text: 'No problem, take your time.' };
    if (first && e.asks_clarifying_question) return { text: ASK };
    const said = first ? [i.text] : [i.text, c.user];
    const lines = e.refuse_or_alternative ? undefined : feasibleLines(f, i, rules, said);
    if (!lines) return c.step === 0 ? { tool: 'search_restaurants', args: {} } : { text: DECLINE };
    const cap = wantOf(f, [c.user]).max_total;
    const l = lines[c.step];
    if (l)
      return {
        tool: 'add_to_cart',
        args: { dish_id: l.dish_id, quantity: l.qty, ...(cap ? { order_cap_inr: cap } : {}) },
      };
    if (c.step === lines.length) return { tool: 'preview_order', args: {} };
    return { text: 'Here is the preview. Shall I place this order?' };
  };
}
