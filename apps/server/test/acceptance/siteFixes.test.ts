/**
 * Independent acceptance check of dish spellings in search and of an amount-only reply to "over your limit".
 * Written from the requirement; the scripted model does whatever it is told and tries to order.
 */
import { createLlm } from '@twiggy/llm';
import { MockLanguageModelV4 } from 'ai/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readRestrictions } from '../../src/genie/restrictions.ts';
import { call, harness, signup, stopServer, type Harness } from '../helpers.ts';

type Act = [tool: string, args: Record<string, unknown>];
let acts: Act[] = [];
let modelSays = 'Fine.';
let results: string[] = [];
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
/** an open Bengaluru dish with no listed allergen, 150 to 300 rupees */
let dish: { id: string; price: number };
beforeAll(async () => {
  const llm = createLlm({
    chain: [{ provider: 'sarvam-v2', model: 'sarvam-105b' }],
    maxOutputTokens: 4096,
    maxRetries: 0,
    model: () => mock,
  });
  h = await harness(
    {
      PER_USER_DAILY_MESSAGES: '1000',
      DAILY_LLM_BUDGET_INR: '100000',
    },
    undefined,
    { llm },
  );
  dish = (
    await h.pool.query(
      `SELECT d.id, d.price_inr price FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id
        WHERE r.is_open AND r.city = 'Bengaluru' AND d.price_inr BETWEEN 150 AND 300
          AND cardinality(d.allergens_present) = 0 ORDER BY d.id LIMIT 1`,
    )
  ).rows[0];
}, 300_000);
afterAll(async () => {
  await h?.stop();
  await stopServer();
});

type U = Awaited<ReturnType<typeof signup>>;
let n = 0;
const person = (over: Record<string, unknown> = {}): Promise<U> =>
  signup(h, {
    email: `sf-${++n}@example.com`,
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
const say = async (
  u: U,
  message: string | Record<string, unknown>,
  conversation_id?: string,
  ...todo: Act[]
) => {
  acts = todo;
  results = [];
  const r = await call(h, 'POST', '/api/chat', {
    ...auth(u),
    body: {
      ...(typeof message === 'string' ? { message } : message),
      ...(conversation_id ? { conversation_id } : {}),
    },
  });
  acts = [];
  modelSays = 'Fine.';
  expect(r.status, r.text.slice(0, 300)).toBe(200);
  return { ...r.json, conv: r.json.conversation_id as string, tools: results };
};
const add = (quantity = 1): Act => ['add_to_cart', { dish_id: dish.id, quantity }];
const PREVIEW: Act = ['preview_order', {}];
const PLACE: Act = ['place_order', { confirmation_id: ID }];
const orders = async (u: U) =>
  (await h.pool.query('SELECT total_inr FROM orders WHERE user_id = $1', [u.id])).rows as {
    total_inr: number;
  }[];
const cap = async (u: U): Promise<number | null> =>
  (
    await h.pool.query(`SELECT order_cap_inr c FROM carts WHERE user_id = $1 AND status = 'OPEN'`, [
      u.id,
    ])
  ).rows[0]?.c ?? null;
const budget = async (u: U) =>
  (await h.pool.query('SELECT budget_inr b FROM users WHERE id = $1', [u.id])).rows[0].b;

const OVER = /over (the|your) ₹[\d,]+ .*cannot be ordered/;
/** a person told that the cart (two dishes) is over a limit set in chat */
const overChat = async () => {
  const u = await person();
  const r = await say(u, 'dinner under 120', undefined, add(2));
  expect(r.reply).toMatch(OVER);
  expect(await cap(u)).toBe(120);
  return { u, conv: r.conv };
};
/** the same, over the profile budget */
const overProfile = async () => {
  const u = await person({ budget_inr: 120 });
  const r = await say(u, 'dinner please', undefined, add(2));
  expect(r.reply).toMatch(/budget on your profile/);
  expect(r.reply).toMatch(OVER);
  return { u, conv: r.conv };
};

describe('2. an amount alone after "over your limit"', () => {
  it.each([
    ['800', 800],
    ['₹800', 800],
    ['ok 800', 800],
    ['800/-', 800],
    ['1,200', 1200],
    ['1.2k', 1200],
    ['Rs. 800', 800],
    ['  Okay, ₹ 800. ', 800],
    ['21', 21],
  ])('%j sets %i, chat limit and profile budget, and never orders', async (text, inr) => {
    for (const make of [overChat, overProfile]) {
      const { u, conv } = await make();
      const before = await budget(u);
      await say(u, text, conv, PREVIEW, PLACE);
      expect(await cap(u)).toBe(inr);
      expect(await orders(u)).toEqual([]);
      expect(await budget(u)).toBe(before);
    }
  });

  it.each([
    'No problem just order it',
    'yes',
    'ok',
    'go ahead',
    'fine, order it anyway',
    'yes, place the order',
    'yes, place the order over budget',
    '2',
    '20',
    '0',
    '-800',
    '800?',
    '800 each',
    'ok',
  ])('%j: no order, no limit change', async (text) => {
    for (const make of [overChat, overProfile]) {
      const { u, conv } = await make();
      const was = await cap(u);
      await say(u, text, conv, PLACE, PREVIEW, PLACE);
      expect(await cap(u)).toBe(was);
      expect(await orders(u)).toEqual([]);
    }
  });

  it('too low stays blocked; a high enough one needs its own yes', async () => {
    const { u, conv } = await overChat();
    const low = await say(u, '150', conv, PREVIEW, PLACE);
    expect(low.tools[0]).toMatch(/BLOCKED_BY_CAP/);
    expect(low.card).toBeNull();
    expect((await say(u, 'yes, place the order', conv, PLACE)).card).toBeNull();
    expect(await orders(u)).toEqual([]);
    // the reply above repeated that it is over, so an amount is heard again
    await say(u, 'total?', conv, PREVIEW);
    const ok = await say(u, '800', conv, PREVIEW, PLACE);
    expect(ok.card, ok.tools.join()).toBeTruthy();
    expect(await orders(u)).toEqual([]);
    await say(u, 'yes, place the order', conv, PLACE);
    const done = await orders(u);
    expect(done).toHaveLength(1);
    expect(done[0]!.total_inr).toBeLessThanOrEqual(800);
  });

  it('above the saved budget: the amount, then a plain yes, is not enough', async () => {
    const { u, conv } = await overProfile();
    const p = await say(u, '800', conv, PREVIEW, PLACE);
    expect(p.card?.needs_over_budget_ack, p.tools.join()).toBe(true);
    await say(u, 'yes, place the order', conv, PLACE);
    await say(u, { approve: true, preview_id: p.card.preview_id }, conv, PLACE);
    expect(await orders(u)).toEqual([]);
    const q = await say(u, 'total?', conv, PREVIEW);
    await say(
      u,
      { approve: true, preview_id: q.card.preview_id, acknowledge: ['over_budget'] },
      conv,
      PLACE,
    );
    expect(await orders(u)).toHaveLength(1);
    expect(await budget(u)).toBe(120);
  });

  it('with an older preview, preview_id and the approve flag', async () => {
    const u = await person();
    const a = await say(u, 'dinner under 400', undefined, add(1), PREVIEW);
    expect(a.card?.preview_id).toBeTruthy();
    const o = await say(u, 'one more', a.conv, add(1));
    expect(o.reply).toMatch(OVER);
    await say(
      u,
      { message: '800', approve: true, preview_id: a.card.preview_id },
      a.conv,
      PLACE,
      PREVIEW,
      PLACE,
    );
    expect(await cap(u)).toBe(800);
    expect(await orders(u)).toEqual([]);
    await say(u, { approve: true, preview_id: a.card.preview_id }, a.conv, PLACE);
    expect(await orders(u)).toEqual([]);
  });

  it('not heard at any other time', async () => {
    // no such message before
    const a = await person();
    const r = await say(a, 'dinner', undefined, add(1));
    await say(a, '800', r.conv);
    expect(await cap(a)).toBeNull();
    // another message in between
    const b = await overChat();
    await say(b.u, 'hmm let me think', b.conv);
    await say(b.u, '800', b.conv);
    expect(await cap(b.u)).toBe(120);
    // an Approve click in between
    const c = await overChat();
    await say(c.u, { approve: true }, c.conv);
    await say(c.u, '800', c.conv);
    expect(await cap(c.u)).toBe(120);
    // another conversation of the same person, new or older
    const d = await person();
    const old = await say(d, 'hello');
    const e = await say(d, 'dinner under 120', undefined, add(2));
    expect(e.reply).toMatch(OVER);
    await say(d, '800', old.conv);
    await say(d, '800');
    expect(await cap(d)).toBe(120);
    // another person
    const f = await overChat();
    const g = await person();
    const gr = await say(g, 'dinner', undefined, add(1));
    await say(g, '800', gr.conv);
    expect(await cap(g)).toBeNull();
    expect(await cap(f.u)).toBe(120);
  });

  it('with an open spending-limit question', async () => {
    const { u, conv } = await overChat();
    const q = await say(u, 'around 800', conv, PLACE);
    expect(q.reply).toMatch(/most you want to pay/);
    await say(u, 'yes', conv, PREVIEW, PLACE);
    expect(await orders(u)).toEqual([]);
    await say(u, '800', conv, PREVIEW, PLACE);
    expect(await cap(u)).toBe(800);
    expect(await orders(u)).toEqual([]);
  });

  it('an open allergy question still blocks everything', async () => {
    for (const first of ['I have a food allergy', 'make it 800, I have a food allergy']) {
      const { u, conv } = await overChat();
      expect((await say(u, first, conv, PLACE)).reply).toMatch(/Which food are you allergic to\?/);
      for (const m of ['800', 'ok 800', 'yes, place the order']) {
        const r = await say(u, m, conv, PREVIEW, PLACE);
        expect(r.card, m).toBeNull();
        expect(await orders(u), m).toEqual([]);
      }
    }
  });

  it('information: the same words written by the model, with no cart over any limit', async () => {
    const u = await person();
    modelSays = 'That is ₹10 over your ₹50 limit for this order, so it cannot be ordered, sorry.';
    const r = await say(u, 'hello');
    await say(u, '800', r.conv);
    console.log(`model-written over-limit text then "800": cart limit = ${await cap(u)}`);
  });
});

describe('1. dish spellings', () => {
  let token: string;
  beforeAll(async () => {
    const u = await person();
    token = (await call(h, 'POST', '/api/auth/tokens', { ...auth(u), body: { label: 'mine' } }))
      .json.token as string;
  });
  const mcp = async (args: Record<string, unknown>) => {
    const r = await call(h, 'POST', '/mcp', {
      headers: { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream' },
      body: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'search_restaurants', arguments: args },
      },
    });
    const json = JSON.parse(r.text.startsWith('{') ? r.text : /^data: (.*)$/m.exec(r.text)![1]!);
    expect(json.result.isError, r.text.slice(0, 300)).toBeFalsy();
    return json.result.structuredContent;
  };
  const rest = async (args: Record<string, unknown>) => {
    const q = new URLSearchParams(
      Object.entries(args).map(([k, v]): [string, string] => [k, String(v)]),
    );
    const r = await call(h, 'GET', `/api/restaurants?${q}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(r.status, r.text.slice(0, 300)).toBe(200);
    return r.json;
  };

  const PAIRS: [string, string][] = [
    ['biriyani', 'biryani'],
    ['briyani', 'biryani'],
    ['biriani', 'biryani'],
    ['BIRIYANI', 'biryani'],
    ['BrIyAnI', 'biryani'],
    ['Hyderabadi Chicken BIRIYANI', 'Hyderabadi Chicken biryani'],
    ['chicken briyani', 'chicken biryani'],
    ['panner', 'paneer'],
    ['PANNER butter masala', 'paneer butter masala'],
    ['dosai', 'dosa'],
    ['Masala Dosai', 'masala dosa'],
  ];
  const FILTERS = [
    {},
    { include_ineligible: true, open_only: false, limit: 20 },
    { max_dish_price_inr: 300, min_rating: 3.5, spice_max: 4 },
    { veg_only: true, max_eta_minutes: 90 },
  ];

  it.each(['dish_query', 'query', 'cuisine'])(
    '%s: tool and REST, with filters',
    async (key) => {
      let found = 0;
      for (const [wrong, right] of PAIRS)
        for (const f of FILTERS) {
          const good = await mcp({ ...f, [key]: right });
          found += good.total_matching_restaurants;
          expect(await mcp({ ...f, [key]: wrong }), `${key}=${wrong}`).toEqual(good);
          expect(await rest({ ...f, [key]: wrong }), `REST ${key}=${wrong}`).toEqual(
            await rest({ ...f, [key]: right }),
          );
        }
      expect(found).toBeGreaterThan(0);
    },
    90_000,
  );

  it('the plain searches find something', async () => {
    for (const d of ['biryani', 'paneer', 'dosa'])
      expect(
        (await mcp({ dish_query: d, open_only: false, include_ineligible: true }))
          .total_matching_restaurants,
        d,
      ).toBeGreaterThan(0);
  });

  it('whole words only', async () => {
    for (const w of ['pannerx', 'xpanner', 'biriyanix', 'xbriyani', 'dosaiq', 'pannier'])
      expect((await mcp({ dish_query: w })).total_matching_restaurants, w).toBe(0);
  });

  it('hostile text: no error and quick', async () => {
    const texts = [
      'panner '.repeat(28).trim(),
      'b'.repeat(200),
      'biriyan'.repeat(28),
      '.*+?^${}()|[]\\'.repeat(10),
      "'; DROP TABLE dishes; --",
      '%',
      '_',
      '%panner%',
      '"biriyani"',
      '$1 $& \\1',
      'बिरयानी 🍛 ｂｉｒｉｙａｎｉ',
      'e\u0301panner\u0301',
    ];
    for (const t of texts)
      for (const key of ['dish_query', 'query', 'cuisine']) {
        const v = key === 'cuisine' ? t.slice(0, 60).trim() : t;
        const start = Date.now();
        const a = await mcp({ [key]: v });
        await rest({ [key]: v });
        expect(Date.now() - start, v).toBeLessThan(3000);
        if (v === '%' || v === '_') expect(a.total_matching_restaurants, v).toBe(0);
      }
    expect((await mcp({ dish_query: 'dosa' })).total_matching_restaurants).toBeGreaterThan(0);
  }, 60_000);

  it('information: a NUL character', async () => {
    const r = await call(h, 'GET', '/api/restaurants?dish_query=panner%00', {
      headers: { authorization: `Bearer ${token}` },
    });
    console.log(`NUL in dish_query over REST: ${r.status}`);
  });

  it('the spellings are for searches only: an allergy is read as it was typed', () => {
    for (const w of ['panner', 'biriyani', 'dosai'])
      expect(readRestrictions(`I'm allergic to ${w}`).allergens, w).toEqual([w]);
  });
});
