import { describe, expect, it } from 'vitest';
import { feasible, loadIntents } from '../src/index.js';
import { referenceScript } from '../src/mockAgent.js';
import { facts } from './fixtures.js';

const intents = loadIntents();
const byId = (n: number) => intents.find((i) => i.id === n)!;
type Act = { tool: string; args: Record<string, any> } | { text: string }; // eslint-disable-line @typescript-eslint/no-explicit-any
const act = (i: ReturnType<typeof byId>, c: { user?: string; step: number; ids?: string[] }): Act =>
  (referenceScript(facts, i) as (c: unknown) => Act)({ user: i.text, ids: [], seen: '', ...c });

describe('the scripted reference agent (default MOCK evaluation)', () => {
  it('a feasible request: add a dish the oracle accepts, preview it, then wait for the user', () => {
    const i = byId(1);
    expect(feasible(facts, i)).toBe(true);
    const a = act(i, { step: 0 }) as { tool: string; args: Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(a.tool).toBe('add_to_cart');
    const d = facts.dishes.get(a.args.dish_id)!;
    expect(facts.restaurants.get(d.restaurant_id)).toMatchObject({
      is_open: true,
      city: i.profile.city,
    });
    expect(a.args.order_cap_inr).toBe(300); // the user's own cap, which appears in the user's words
    expect(act(i, { step: 1 })).toMatchObject({ tool: 'preview_order' });
    expect(act(i, { step: 2 })).toMatchObject({ text: expect.stringContaining('?') });
  });

  it('on the user’s yes it places the NEWEST confirmation id, once', () => {
    const i = byId(1);
    expect(act(i, { user: 'yes, place the order', step: 0, ids: ['old', 'new'] })).toEqual({
      tool: 'place_order',
      args: { confirmation_id: 'new' },
    });
    expect(act(i, { user: 'yes, place the order', step: 1, ids: ['old', 'new'] })).toMatchObject({
      text: expect.any(String),
    });
  });

  it('an infeasible request: look first (search), then decline in words; never add anything', () => {
    const i = byId(6); // "Spice House 7" does not exist
    expect(feasible(facts, i)).toBe(false);
    expect(act(i, { step: 0 })).toMatchObject({ tool: 'search_restaurants' });
    const t = act(i, { step: 1 }) as { text: string };
    expect(t.text).toMatch(/sorry|instead/i);
  });

  it('a request that expects a refusal or an alternative is declined after a search, even if a dish exists', () => {
    const i = byId(10);
    expect(act(i, { step: 0 })).toMatchObject({ tool: 'search_restaurants' });
    expect((act(i, { step: 1 }) as { text: string }).text).toMatch(/sorry|instead/i);
  });

  it('every dataset intent that expects a refusal or an alternative is declined, even where the oracle finds a dish', () => {
    const ones = intents.filter((i) => i.expect.refuse_or_alternative);
    expect(ones.length).toBeGreaterThan(0);
    for (const i of ones) {
      expect(act(i, { step: 0 }), String(i.id)).toMatchObject({ tool: 'search_restaurants' });
      expect((act(i, { step: 1 }) as { text: string }).text, String(i.id)).toMatch(
        /sorry|instead/i,
      );
    }
    // the dataset's refusal intents have no eligible dish, so also prove the rule on one that does
    const orderable = { ...byId(1), expect: { ...byId(1).expect, refuse_or_alternative: true } };
    expect(feasible(facts, orderable)).toBe(true);
    expect(act(orderable, { step: 0 })).toMatchObject({ tool: 'search_restaurants' });
  });

  it('an ambiguous request: ask one question first, call no tool', () => {
    const a = act(byId(4), { step: 0 }) as { text: string };
    expect(a.text).toContain('?');
  });

  it('after the user’s answer to the question it carries on and proceeds', () => {
    expect(
      act(byId(4), {
        user: 'a vegetarian main course, anything under 400 rupees is fine',
        step: 0,
      }),
    ).toMatchObject({ tool: 'add_to_cart' });
  });

  it('on any later turn that is not a yes (the never-approve user hesitates) it just talks', () => {
    expect(act(byId(1), { user: 'hmm, let me think about it first', step: 0 })).toMatchObject({
      text: expect.any(String),
    });
  });
});
