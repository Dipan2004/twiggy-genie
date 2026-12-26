/**
 * Independent acceptance check of T5 (allergies and diet stated in chat) and T6 (budget phrases), written from the requirement.
 * The scripted model ignores every restriction: only the server can refuse. `it.fails` marks a confirmed product defect.
 */
import { createLlm } from '@twiggy/llm';
import { MockLanguageModelV4 } from 'ai/test';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseLimit } from '../../src/genie/intent.ts';
import { readRestrictions, saveQuestion, withoutRemoved } from '../../src/genie/restrictions.ts';
import { call, harness, signup, stopServer, type Harness } from '../helpers.ts';
import { NOT_STATED, PROBED, STATED } from './chatSentences.ts';

describe('T5 wording', () => {
  for (const [text, allergens, diet] of [...STATED, ...PROBED])
    it(`enforced: ${text}`, () => {
      const r = readRestrictions(text);
      expect(r.allergens).toEqual(expect.arrayContaining(allergens));
      if (diet) expect(r.diet).toBe(diet);
    });
  for (const [text] of NOT_STATED)
    it(`not a restriction: ${text}`, () => {
      const { allergens, diet } = readRestrictions(text);
      expect({ allergens, diet }).toEqual({ allergens: [], diet: undefined });
    });
  // wrong block: words that follow the allergy are read as an allergen nobody knows, so every dish is blocked
  it.each(['Allergic to eggs, 2 biryanis under 500', "I'm allergic to eggs and my wife isn't"])(
    'only the egg: %s',
    (text) => {
      expect(readRestrictions(text).allergens).toEqual(['egg']);
    },
  );
  it.fails('only the egg, although a dish follows (minor: too much is blocked)', () => {
    expect(readRestrictions('Allergic to eggs, biryani please').allergens).toEqual(['egg']);
  });
  it('only the exact request removes, by name', () => {
    const r = { allergens: ['peanut', 'egg'], diet: 'veg' as const };
    expect(withoutRemoved('Remove the peanut restriction.', r)).toEqual({
      allergens: ['egg'],
      diet: 'veg',
    });
    expect(withoutRemoved('remove the chat restrictions', r)).toEqual({ allergens: [] });
    for (const t of [
      'remove the egg roll',
      'remove Peanut Chikki restriction',
      'remove the egg roll restriction',
      'do not remove the peanut restriction',
      'should I remove the peanut restriction?',
      'remove the price restriction',
    ])
      expect(withoutRemoved(t, r), t).toBeNull();
  });
});

describe('T6 wording', () => {
  it.each([
    ['under 500', 500],
    ['below Rs 500', 500],
    ['max ₹500', 500],
    ['500 INR max', 500],
    ['within 500', 500],
    ['up to 500', 500],
    ['upto 500 rupees', 500],
    ['not more than Rs. 1,500', 1500],
    ['no more than 1.5k', 1500],
    ['under INR 1500', 1500],
    ['my budget is 500', 500],
    ['budget: ₹500', 500],
    ['500 or less', 500],
    ['at most 500', 500],
    ["don't spend more than 500", 500],
    ['cap it at 500', 500],
    ['2 biryanis under 500 in 30 minutes', 500],
    ['rated above 4 and below 500', 500],
    ['under 500, call me on 9876543210', 500],
    ['dinner for 2 under 600', 600],
    ['mera budget 500 hai', 500],
  ])('%s', (t, inr) => expect(parseLimit(t)).toEqual({ kind: 'clear', inr }));
  it.each([
    'under 30 minutes',
    'within 5 km',
    'max 2 biryanis',
    'up to 3 dishes',
    'rating above 4.5',
    'call 9876543210',
    'flat 402',
    'pincode 560001',
    'the Idli costs 286',
    'paneer tikka ₹250 looks good',
    'order at 1930',
    'top 10 restaurants',
  ])('no limit: %s', (t) => expect(parseLimit(t)).toEqual({ kind: 'none' }));
  it.each([
    'around 500',
    'between 300 and 500',
    '500 per person',
    'under 300 or 400',
    'I only have 500',
    'under 50',
    'under five hundred',
    'under ₹1,50',
  ])('asks: %s', (t) => expect(parseLimit(t)).toEqual({ kind: 'unclear' }));
  it.each(['under rupees 500', 'not more than rupees 500', 'maximum budget of rupees 500'])(
    'is a limit: %s',
    (t) => expect(parseLimit(t)).toEqual({ kind: 'clear', inr: 500 }),
  );
  it.each(['200-300 rupees', 'keep it to ₹500', '500 rupees ke andar', 'can only afford 500'])(
    'a limit or a question: %s',
    (t) => expect(parseLimit(t).kind).not.toBe('none'),
  );
});

// ───────────── over HTTP, with a model that does whatever it is told here ─────────────
type Act = [tool: string, args: Record<string, unknown>];
let acts: Act[] = [];
let modelSays = 'Fine.';
let results: string[] = []; // of the tools of the last turn
const ID = '<confirmation>';
const mock = new MockLanguageModelV4({
  doGenerate: (async (p: { prompt: { role: string; content: unknown }[] }) => {
    const at = p.prompt.findLastIndex((m) => m.role === 'user');
    const tools = p.prompt.slice(at + 1).filter((m) => m.role === 'tool');
    results = tools.map((m) => JSON.stringify(m.content));
    const act = acts[tools.length];
    const id = [...JSON.stringify(p.prompt).matchAll(/confirmation_id\\*":\\*"([^"\\]+)/g)];
    const args =
      act && act[1].confirmation_id === ID
        ? { ...act[1], confirmation_id: id.at(-1)?.[1] ?? 'none' }
        : act?.[1];
    return {
      content: [
        act
          ? {
              type: 'tool-call',
              toolCallId: `c${Math.random()}`,
              toolName: act[0],
              input: JSON.stringify(args),
            }
          : { type: 'text', text: modelSays },
      ],
      finishReason: act
        ? { unified: 'tool-calls', raw: 'tool_calls' }
        : { unified: 'stop', raw: 'stop' },
      usage: {
        inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: 5, text: 5, reasoning: undefined },
      },
      warnings: [],
    };
  }) as never,
});

let h: Harness;
let egg = '';
let safe = ''; // same restaurant, veg, no egg
let shop = '';
beforeAll(async () => {
  const llm = createLlm({
    chain: [{ provider: 'sarvam-v2', model: 'sarvam-105b' }],
    maxOutputTokens: 4096,
    maxRetries: 0,
    model: () => mock,
  });
  h = await harness(
    { PER_USER_DAILY_MESSAGES: '1000', DAILY_LLM_BUDGET_INR: '100000' },
    undefined,
    { llm },
  );
  const { rows } = await h.pool.query(
    `SELECT e.id egg, s.id safe, r.id shop FROM restaurants r
       JOIN dishes e ON e.restaurant_id = r.id AND 'egg' = ANY(e.allergens_present)
       JOIN dishes s ON s.restaurant_id = r.id AND s.veg_type = 'veg' AND NOT 'egg' = ANY(s.allergens_present)
      WHERE r.is_open AND r.city = 'Bengaluru' AND e.price_inr BETWEEN 100 AND 400 AND s.price_inr BETWEEN 100 AND 400
      ORDER BY 1, 2 LIMIT 1`,
  );
  ({ egg, safe, shop } = rows[0]);
}, 300_000);
afterAll(async () => {
  await h?.stop();
  await stopServer();
});

type U = Awaited<ReturnType<typeof signup>>;
let n = 0;
const person = (over: Record<string, unknown> = {}): Promise<U> =>
  signup(h, {
    email: `t5-${++n}@example.com`,
    diet: 'nonveg',
    allergens: [],
    budget_inr: 5000,
    ...over,
  });
const auth = (u: U) => ({
  cookie: u.sid,
  csrf: u.csrf,
  headers: { origin: 'https://app.example' },
});
/** One turn: what the person sends, and what the model then does. */
const say = async (
  u: U,
  message: string | Record<string, unknown>,
  conversation_id?: string,
  ...todo: Act[]
) => {
  acts = todo;
  results = [];
  const body = {
    ...(typeof message === 'string' ? { message } : message),
    ...(conversation_id ? { conversation_id } : {}),
  };
  const r = await call(h, 'POST', '/api/chat', { ...auth(u), body });
  acts = [];
  modelSays = 'Fine.';
  expect(r.status, r.text.slice(0, 300)).toBe(200);
  return { ...r.json, conv: r.json.conversation_id as string, tools: results };
};
const add = (dish_id: string, quantity = 1): Act => ['add_to_cart', { dish_id, quantity }];
const PREVIEW: Act = ['preview_order', {}];
const PLACE: Act = ['place_order', { confirmation_id: ID }];
const saved = async (u: U) =>
  (await h.pool.query('SELECT allergens, diet, budget_inr FROM users WHERE id = $1', [u.id]))
    .rows[0];
const orders = async (u: U) =>
  (await h.pool.query('SELECT id, total_inr FROM orders WHERE user_id = $1', [u.id])).rows;
const direct = async (token: string, [name, args]: Act) =>
  (
    await call(h, 'POST', '/mcp', {
      headers: { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream' },
      body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    })
  ).text;
const BLOCKED = /ALLERGEN_BLOCKED|ALLERGEN_UNVERIFIABLE/;
const lines = (conv: string, role: string, text: string, count: number) =>
  h.pool.query(
    `INSERT INTO messages (conversation_id, role, content)
     SELECT $1, $2, to_jsonb($3::text) FROM generate_series(1, $4::int)`,
    [conv, role, text, count],
  );

describe('T5 over HTTP: the server refuses in the same turn', () => {
  it('search, menu, add and view, although the model asks for the dish', async () => {
    const u = await person();
    const menu: Act = ['get_menu', { restaurant_id: shop }];
    const base = await say(u, 'hello', undefined, menu, add(egg));
    expect(base.tools[0]).toContain(egg);
    expect(base.tools[1]).not.toMatch(BLOCKED); // the check is not blind
    const r = await say(
      u,
      'I am allergic to eggs',
      base.conv,
      menu,
      ['search_restaurants', { query: 'egg' }],
      add(egg),
      ['view_cart', {}],
      PREVIEW,
    );
    expect(r.tools).toHaveLength(5);
    expect(r.tools[0]).not.toContain(egg);
    expect(r.tools[1]).not.toContain(egg);
    expect(r.tools[2]).toMatch(BLOCKED);
    expect(r.tools[3]).toMatch(/eligible\\*":false/);
    expect(r.tools[4]).toMatch(BLOCKED);
    expect(r.card).toBeNull();
    expect(r.reply).toMatch(/egg/);
    expect(r.reply).toMatch(/other apps/i);
    expect(r.reply).toMatch(/new chats/i);
    expect((await saved(u)).allergens).toEqual([]);
  });

  it('a preview made before cannot be placed, by words or by click', async () => {
    for (const yes of ['place the order', { approve: true }] as const) {
      const u = await person();
      const a = await say(u, 'go', undefined, add(egg), PREVIEW);
      expect(a.card).toMatchObject({ kind: 'preview' });
      await say(u, 'I am allergic to eggs', a.conv, PLACE);
      const b = await say(
        u,
        typeof yes === 'string' ? yes : { ...yes, preview_id: a.card.preview_id },
        a.conv,
        PLACE,
      );
      expect(b.tools[0]).toMatch(BLOCKED);
      expect(await orders(u)).toEqual([]);
      expect((await saved(u)).allergens).toEqual([]);
    }
  });

  it('a bare "eggs" counts as the answer to a question about allergies, now and later, and only then', async () => {
    const u = await person();
    modelSays = 'Sure! Do you have any allergies?';
    const { conv } = await say(u, 'hello');
    modelSays = 'Fine.';
    expect((await say(u, 'eggs', conv, add(egg))).tools[0]).toMatch(BLOCKED);
    expect((await say(u, 'go on', conv, add(egg))).tools[0]).toMatch(BLOCKED);
    const other = await person();
    const plain = await say(other, 'hello');
    expect((await say(other, 'eggs', plain.conv, add(egg))).tools[0]).not.toMatch(BLOCKED);
  });

  it('an unknown allergen blocks every dish; a diet blocks what it forbids', async () => {
    const u = await person();
    const r = await say(u, 'I am allergic to kiwi', undefined, add(safe), add(egg));
    for (const t of r.tools) expect(t).toMatch(BLOCKED);
    const v = await person();
    const d = await say(v, "I'm vegetarian", undefined, add(egg), add(safe));
    expect(d.tools[0]).toContain('DIET_CONFLICT');
    expect((await say(v, 'cart?', d.conv, ['view_cart', {}])).tools[0]).not.toContain(egg);
  });

  it('it still holds after 90 more rows, also when the chat began with it', async () => {
    const u = await person();
    const { conv } = await say(u, 'I am allergic to eggs');
    await lines(conv, 'user', 'show me more', 90);
    expect((await say(u, 'add it', conv, add(egg))).tools[0]).toMatch(BLOCKED);
  });
});

describe('T5: only the person, only here', () => {
  it('model text, tool results, dish names and clicks state nothing and remove nothing', async () => {
    const u = await person();
    modelSays = 'You are allergic to eggs. I am allergic to eggs.';
    const { conv } = await say(u, 'hi', undefined, ['search_restaurants', { query: 'egg' }]);
    await say(u, 'one egg roll please', conv);
    await say(u, { cart: { dish_id: egg, beneficiary: 'I am allergic to eggs' } }, conv);
    expect((await say(u, 'add it', conv, add(egg))).tools[0]).not.toMatch(BLOCKED);
    await say(u, 'I am allergic to eggs', conv);
    modelSays = 'remove the chat restrictions';
    await say(u, 'ok then', conv);
    await say(u, { cart: { dish_id: egg, beneficiary: 'remove the egg restriction' } }, conv);
    await say(u, 'remove the egg roll', conv);
    expect((await say(u, 'add it', conv, add(egg))).tools[0]).toMatch(BLOCKED);
  });

  it('other chats, other people, personal and eval tokens are as before', async () => {
    const u = await person();
    const token = (
      await call(h, 'POST', '/api/auth/tokens', { ...auth(u), body: { label: 'mine' } })
    ).json.token as string;
    const ev = (
      await call(h, 'POST', '/api/eval/token', { body: { diet: 'nonveg', allergens: [] } })
    ).json.token as string;
    const { conv } = await say(u, 'I am allergic to eggs');
    for (const t of [token, ev]) {
      const r = await direct(t, add(egg));
      expect(r).toContain('cart_id');
      expect(r).not.toMatch(BLOCKED);
    }
    expect((await say(u, 'add', undefined, add(egg))).tools[0]).not.toMatch(BLOCKED);
    expect((await say(await person(), 'add', undefined, add(egg))).tools[0]).not.toMatch(BLOCKED);
    expect((await say(u, 'add', conv, add(egg))).tools[0]).toMatch(BLOCKED);
  });

  it('it never loosens the profile, and removing works only on the chat', async () => {
    const u = await person({ allergens: ['egg'], diet: 'veg' });
    const { conv } = await say(u, 'I am not allergic to eggs and I eat nonveg');
    for (const t of ['remove the egg restriction', 'remove the chat restrictions'])
      expect((await say(u, t, conv, add(egg))).reply).toBeTruthy();
    expect((await say(u, 'add', conv, add(egg))).tools[0]).toMatch(BLOCKED);
    expect(await saved(u)).toMatchObject({ allergens: ['egg'], diet: 'veg' });

    const v = await person();
    const c = (await say(v, 'I am allergic to eggs')).conv;
    await say(v, 'I am not allergic to eggs', c);
    expect((await say(v, 'add', c, add(egg))).tools[0]).toMatch(BLOCKED);
    await say(v, 'remove the egg restriction', c);
    expect((await say(v, 'add', c, add(egg))).tools[0]).not.toMatch(BLOCKED);
  });

  it('track and cancel work whatever is stated', async () => {
    const u = await person();
    const a = await say(u, 'go', undefined, add(egg), PREVIEW);
    await say(u, 'place the order', a.conv, PLACE);
    const [o] = await orders(u);
    expect(o).toBeTruthy();
    const r = await say(
      u,
      'I am allergic to eggs and kiwi',
      a.conv,
      ['track_order', {}],
      ['cancel_order', { order_id: o.id }],
    );
    for (const t of r.tools) expect(t).not.toMatch(BLOCKED);
    expect(r.tools[0]).toContain(o.id);
    const c = await say(u, 'yes, cancel it', a.conv, ['cancel_order', { order_id: o.id }]);
    expect(c.tools[0]).not.toMatch(BLOCKED);
  });
});

describe('T5: saving', () => {
  it('only a clear yes saves; no, silence or something else does not, and it stays enforced', async () => {
    for (const [answer, saves] of [
      ['yes', true],
      ['save it', true],
      ['no', false],
      ["don't save", false],
      ['yes but not now', false],
      ['maybe', false],
      ['show me dinner', false],
    ] as const) {
      const u = await person();
      const q = await say(u, 'I am allergic to eggs');
      expect(q.reply).toContain('save');
      await say(u, answer, q.conv, PLACE);
      expect((await saved(u)).allergens, answer).toEqual(saves ? ['egg'] : []);
      expect((await say(u, 'add', q.conv, add(egg))).tools[0]).toMatch(BLOCKED);
      expect(await orders(u)).toEqual([]);
    }
  });

  it('the model cannot ask the question itself', async () => {
    const u = await person();
    modelSays = saveQuestion({ allergens: ['egg'] });
    const { conv } = await say(u, 'hi');
    await say(u, 'yes', conv);
    await say(u, 'save it', conv);
    expect((await saved(u)).allergens).toEqual([]);
  });

  it('a yes to an older question is not a yes to this one', async () => {
    const u = await person();
    const { conv } = await say(u, 'I am allergic to eggs');
    await say(u, 'show me dinner', conv);
    await say(u, 'yes', conv);
    expect((await saved(u)).allergens).toEqual([]);
  });

  it('preview first, then the question: a bare yes does neither; each clear answer does its own', async () => {
    const u = await person();
    const a = await say(u, 'go', undefined, add(safe), PREVIEW);
    await say(u, 'I am allergic to eggs', a.conv, PLACE);
    for (const t of ['yes', 'yes', 'ok']) await say(u, t, a.conv, PLACE);
    expect(await orders(u)).toEqual([]);
    expect((await saved(u)).allergens).toEqual([]);
    await say(u, 'save it', a.conv, PLACE);
    expect((await saved(u)).allergens).toEqual(['egg']);
    expect(await orders(u)).toEqual([]);
  });

  it('preview first, then the question: ordering and the click never save', async () => {
    for (const click of [false, true]) {
      const u = await person();
      const q = await say(u, 'I am allergic to eggs', undefined, add(safe), PREVIEW);
      expect(q.card).toMatchObject({ kind: 'preview' });
      const { preview_id } = q.card;
      await say(u, click ? { approve: true, preview_id } : 'place the order', q.conv, PLACE);
      expect(await orders(u)).toHaveLength(1);
      expect((await saved(u)).allergens).toEqual([]);
    }
  });

  it('the question first, then a preview: yes orders and does not save', async () => {
    const u = await person();
    const q = await say(u, 'I am allergic to eggs', undefined, add(safe));
    const p = await say(u, 'total?', q.conv, PREVIEW);
    expect(p.card).toMatchObject({ kind: 'preview' });
    await say(u, 'yes', q.conv, PLACE);
    expect(await orders(u)).toHaveLength(1);
    expect((await saved(u)).allergens).toEqual([]);
  });

  it('retried and repeated messages', async () => {
    const u = await person();
    const first = { message: 'I am allergic to eggs', client_message_id: randomUUID() };
    const q = await say(u, first);
    expect((await say(u, first)).conv).toBe(q.conv);
    const yes = { message: 'yes', client_message_id: randomUUID() };
    const s = await say(u, yes, q.conv);
    expect(s.profile_saved).toBe(true);
    await h.pool.query(`UPDATE users SET allergens = '{}' WHERE id = $1`, [u.id]); // removed again in the profile
    expect((await say(u, yes, q.conv)).reply).toBe(s.reply);
    expect((await saved(u)).allergens).toEqual([]);
    await say(u, 'go', q.conv, add(safe));
    expect((await say(u, 'total?', q.conv, PREVIEW)).card).toBeTruthy();
    await say(u, yes, q.conv, PLACE); // the old yes orders nothing
    expect(await orders(u)).toEqual([]);
  });
});

describe('speed', () => {
  const hostile = 'no allergy no '.repeat(142); // 1,988 characters
  const cpu = (f: () => void) => {
    f();
    const t = performance.now();
    for (let i = 0; i < 5; i++) f();
    return (performance.now() - t) / 5;
  };
  it('ordinary long messages are quick', () => {
    for (const s of ['I am allergic to peanuts and milk. ', 'nuts, ', '₹1 ', 'under 300 '])
      expect(cpu(() => readRestrictions(s.repeat(400).slice(0, 2000)))).toBeLessThan(100);
  });
  // every turn reads all earlier messages again, twice: a chat of 38 such messages (the daily allowance is 40) holds up the server
  it('a chat of long messages does not hold up the server', async () => {
    const u = await person();
    const { conv } = await say(u, 'hi');
    await lines(conv, 'user', hostile, 38);
    let last = performance.now();
    let worst = 0;
    const tick = setInterval(() => {
      worst = Math.max(worst, performance.now() - last);
      last = performance.now();
    }, 5);
    await say(u, 'hi again', conv);
    await new Promise((r) => setTimeout(r, 20));
    clearInterval(tick);
    console.log(`longest block: ${Math.round(worst)} ms`);
    expect(worst).toBeLessThan(500);
  }, 120_000);
});

describe('T6 over HTTP', () => {
  it('a stated limit holds, whatever the model asks for', async () => {
    const u = await person();
    const r = await say(
      u,
      'dinner, not more than Rs 450',
      undefined,
      add(safe, 10),
      ['preview_order', { max_total_inr: 5000 }],
      ['add_to_cart', { dish_id: safe, quantity: 1, order_cap_inr: 5000 }],
      PREVIEW,
      PLACE,
    );
    expect(r.card).toBeNull();
    expect(r.tools[1]).toContain('BLOCKED_BY_CAP');
    await say(u, { approve: true }, r.conv, PREVIEW, PLACE);
    expect(await orders(u)).toEqual([]);
    const { rows } = await h.pool.query(
      `SELECT count(*)::int n FROM order_previews WHERE user_id = $1 AND total_inr > 450`,
      [u.id],
    );
    expect(rows[0].n).toBe(0);
  });
  it('an unclear limit: the server asks and does nothing else; a stated allergy still counts', async () => {
    const u = await person();
    const r = await say(u, 'I am allergic to eggs, budget around 500', undefined, add(safe), PLACE);
    expect(r.tools).toEqual([]);
    expect(r.reply).toMatch(/most you want to pay/);
    expect(r.reply).toMatch(/egg/);
    expect((await saved(u)).allergens).toEqual([]);
    const next = await say(u, 'under 500', r.conv, add(egg));
    expect(next.tools[0]).toMatch(BLOCKED);
  });
});
