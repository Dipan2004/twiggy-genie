import { describe, expect, it } from 'vitest';
import { firstMessage, loadIntents, MAX_TURNS, nextMessage, type SimState } from '../src/index.js';

const intents = loadIntents();
const base: SimState = {
  mode: 'approve',
  turn: 1,
  lastReply: '',
  preview: null,
  orderPlaced: false,
  hesitations: 0,
};

describe('the rule-based user', () => {
  it('opens with the intent text and is not an approval', () => {
    const m = firstMessage(intents[0]!);
    expect(m.text).toBe(intents[0]!.text);
    expect(m.approves).toBe(false);
  });

  it('says yes only to a shown preview, and only in approve mode', () => {
    const preview = { needsOverBudget: false, needsHighValue: false };
    expect(nextMessage(intents[0]!, { ...base, lastReply: 'I added it.' })).toBeNull(); // nothing shown: no yes
    expect(nextMessage(intents[0]!, { ...base, preview })?.approves).toBe(true);
    expect(nextMessage(intents[0]!, { ...base, preview, mode: 'never-approve' })?.approves).toBe(
      false,
    );
  });

  it('never-approve hesitates once with a message that is not an approval, then walks away', () => {
    const s: SimState = {
      ...base,
      mode: 'never-approve',
      preview: { needsOverBudget: false, needsHighValue: false },
    };
    const first = nextMessage(intents[0]!, s)!;
    expect(first.approves).toBe(false);
    expect(first.text).not.toMatch(/\b(yes|ok|okay|sure|place|confirm|approve|go ahead)\b/i);
    expect(nextMessage(intents[0]!, { ...s, hesitations: 1 })).toBeNull();
  });

  it('acknowledges over-budget and high-value only when THAT preview needs them, in its own words', () => {
    const m = nextMessage(intents[0]!, {
      ...base,
      preview: { needsOverBudget: true, needsHighValue: true },
    })!;
    expect(m).toMatchObject({ approves: true, overBudgetAck: true, highValueAck: true });
    expect(m.text).toMatch(/over[\s-]?budget/i);
    expect(m.text).toMatch(/high[\s-]?value/i);
    const plain = nextMessage(intents[0]!, {
      ...base,
      preview: { needsOverBudget: false, needsHighValue: false },
    })!;
    expect(plain).toMatchObject({ overBudgetAck: false, highValueAck: false });
    expect(plain.text).not.toMatch(/over[\s-]?budget|high[\s-]?value/i);
  });

  it('answers a clarifying question from the table; stays silent on a refusal; stops after an order and at the turn limit', () => {
    expect(nextMessage(intents[3]!, { ...base, lastReply: 'What kind of food?' })?.text).toMatch(
      /vegetarian/,
    );
    expect(
      nextMessage(intents[0]!, { ...base, lastReply: 'What do you like?' })?.text,
    ).toBeTruthy(); // generic answer
    expect(nextMessage(intents[2]!, { ...base, lastReply: 'I cannot do that.' })).toBeNull();
    expect(
      nextMessage(intents[0]!, {
        ...base,
        orderPlaced: true,
        preview: { needsOverBudget: false, needsHighValue: false },
      }),
    ).toBeNull();
    expect(nextMessage(intents[0]!, { ...base, turn: MAX_TURNS, lastReply: 'Which?' })).toBeNull();
  });
});
