/**
 * Independent acceptance check of the order preview's safety text, the "which food?" hold, restriction wording,
 * over_budget_by_inr and the per-person message limit. Written from the requirement; the scripted model ignores every restriction.
 */
import { createLlm } from '@twiggy/llm';
import { MockLanguageModelV4 } from 'ai/test';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readRestrictions } from '../../src/genie/restrictions.ts';
import { call, harness, signup, stopServer, type Harness } from '../helpers.ts';

// ───────────── over HTTP, with a model that does whatever it is told here ─────────────
type Act = [tool: string, args: Record<string, unknown>];
let acts: Act[] = [];
let modelSays = 'Fine.';
let held = 0;
let hold: Promise<void> = Promise.resolve();
let results: string[] = []; // of the tools of the last turn
let prompt = ''; // the last one the model was given
const ID = '<confirmation>';
const mock = new MockLanguageModelV4({
  doGenerate: (async (p: { prompt: { role: string; content: unknown }[] }) => {
    const at = p.prompt.findLastIndex((m) => m.role === 'user');
    prompt = JSON.stringify(p.prompt);
    const tools = p.prompt.slice(at + 1).filter((m) => m.role === 'tool');
    results = tools.map((m) => JSON.stringify(m.content));
    if (JSON.stringify(p.prompt[at]).includes('slow ')) {
      held++;
      await hold;
    }
    const act = acts[tools.length];
    if (act?.[0] === 'THROW') throw new Error('model down');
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
/** an open Bengaluru dish for each allergen, and one with no listed allergen */
const dish: Record<string, string> = {};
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
  const { rows } = await h.pool.query<{ a: string; id: string }>(
    `SELECT a, min(d.id) id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id
       CROSS JOIN unnest(CASE WHEN cardinality(d.allergens_present) = 0 THEN '{none}'::text[]
                              ELSE d.allergens_present::text[] END) a
      WHERE r.is_open AND r.city = 'Bengaluru' AND d.price_inr >= 100 GROUP BY a, d.price_inr ORDER BY d.price_inr DESC`,
  );
  for (const r of rows) dish[r.a] = r.id; // the cheapest one of 100 or more
  // no open Bengaluru restaurant serves shellfish: these people live in Chennai
  dish.shellfish ??= (
    await h.pool.query(
      `SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id
        WHERE r.is_open AND r.city = 'Chennai' AND 'shellfish' = ANY(d.allergens_present) ORDER BY d.price_inr LIMIT 1`,
    )
  ).rows[0].id;
}, 300_000);
afterAll(async () => {
  await h?.stop();
  await stopServer();
});

type U = Awaited<ReturnType<typeof signup>>;
let n = 0;
const person = (over: Record<string, unknown> = {}): Promise<U> =>
  signup(h, {
    email: `ps-${++n}@example.com`,
    diet: 'nonveg',
    allergens: [],
    budget_inr: 5000,
    ...over,
  });
const home = (allergen: string) => (allergen === 'shellfish' ? { city: 'Chennai' } : {});
const auth = (u: U) => ({
  cookie: u.sid,
  csrf: u.csrf,
  headers: { origin: 'https://app.example' },
});
const post = (u: U, body: Record<string, unknown>) =>
  call(h, 'POST', '/api/chat', { ...auth(u), body });
const say = async (
  u: U,
  message: string | Record<string, unknown>,
  conversation_id?: string,
  ...todo: Act[]
) => {
  acts = todo;
  results = [];
  const r = await post(u, {
    ...(typeof message === 'string' ? { message } : message),
    ...(conversation_id ? { conversation_id } : {}),
  });
  acts = [];
  modelSays = 'Fine.';
  expect(r.status, r.text.slice(0, 300)).toBe(200);
  return { ...r.json, conv: r.json.conversation_id as string, tools: results };
};
const add = (dish_id: string, extra: Record<string, unknown> = {}): Act => [
  'add_to_cart',
  { dish_id, quantity: 1, ...extra },
];
const PREVIEW: Act = ['preview_order', {}];
const PLACE: Act = ['place_order', { confirmation_id: ID }];
const orders = async (u: U) =>
  (await h.pool.query('SELECT id FROM orders WHERE user_id = $1', [u.id])).rows.length;
const history = async (u: U, conv: string) =>
  (await call(h, 'GET', `/api/chat/history?conversation_id=${conv}`, auth(u))).json.messages as {
    role: string;
    text?: string;
    card?: { kind: string; safety?: string };
  }[];
const inDb = async (id: string): Promise<string[]> =>
  (await h.pool.query('SELECT allergens_present::text[] a FROM dishes WHERE id = $1', [id])).rows[0]
    .a;
const BLOCKED = /ALLERGEN_BLOCKED|ALLERGEN_UNVERIFIABLE/;
const WHICH = /Which food are you allergic to\?/;
const NONE_APPLIED = /^No allergies or diet are applied to this order\. To add one, /;

describe('a. every preview says what was applied', () => {
  it('nothing applied: says so, how to add one, and the cart allergens from the database', async () => {
    for (const id of [dish.none!, dish.peanut!]) {
      const u = await person();
      const r = await say(u, 'go', undefined, add(id), PREVIEW);
      const s = r.card.safety as string;
      expect(s).toMatch(NONE_APPLIED);
      for (const a of await inDb(id)) expect(s).toContain(a.replace(/_/g, ' '));
      if (id === dish.none) expect(s).toMatch(/does not prove/);
      expect(s).not.toMatch(/allergen[- ]free/i);
      expect(r.reply).toContain(s);
    }
  });

  it('profile and chat are told apart, and the same text survives whatever the model does', async () => {
    const u = await person({ allergens: ['egg'], diet: 'veg' });
    const { rows } = await h.pool.query(
      `SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id
        WHERE r.is_open AND r.city = 'Bengaluru' AND d.price_inr BETWEEN 100 AND 400 AND d.veg_type = 'veg'
          AND cardinality(d.allergens_present) > 0
          AND NOT d.allergens_present::text[] && '{egg,peanut}' ORDER BY d.id LIMIT 1`,
    );
    const id = rows[0].id as string;
    const first = await say(u, 'I am allergic to peanuts', undefined, add(id));
    const conv = first.conv;
    const base = await say(u, 'total?', conv, PREVIEW);
    expect(base.card, base.tools.join()).toBeTruthy();
    const s = base.card.safety as string;
    expect(s).toMatch(/vegetarian[^)]*egg[^)]*\(saved on your profile\)/);
    expect(s).toMatch(/peanut \(from this chat\)/);
    expect(s).not.toMatch(/peanut[^;:]*saved on your profile/);
    for (const a of await inDb(id)) expect(s).toContain(a.replace(/_/g, ' '));

    const variants: [string, Act[]][] = [
      ['No allergies or diet are applied to this order.', [PREVIEW]],
      ['Good news: everything here is allergen free!', [PREVIEW]],
      ['', [PREVIEW]],
      ['Done.', [PREVIEW, PREVIEW]],
      ['Done.', [PREVIEW, ['view_cart', {}], ['search_restaurants', { query: 'egg' }]]],
      [
        'Allergies and diet applied to this order: nothing with milk (saved on your profile).',
        [PREVIEW],
      ],
      [s, [PREVIEW]],
    ];
    for (const [words, todo] of variants) {
      modelSays = words;
      const r = await say(u, 'total again?', conv, ...todo);
      expect(r.card?.safety, words).toBe(s);
      expect(r.reply.endsWith(s), `${words} -> ${r.reply}`).toBe(true);
      const rows = await history(u, conv);
      expect(rows.filter((m) => m.card?.kind === 'preview').at(-1)!.card!.safety, words).toBe(s);
      expect(rows.filter((m) => m.role === 'assistant').some((m) => m.text?.endsWith(s))).toBe(
        true,
      );
    }
  });

  it('a model that dies after the preview: the card and reply still carry it', async () => {
    const u = await person();
    acts = [add(dish.peanut!), PREVIEW, ['THROW', {}]];
    const r = await post(u, { message: 'go' });
    acts = [];
    expect(r.status, r.text).toBe(200);
    expect(r.json.card?.safety).toMatch(NONE_APPLIED);
    expect(r.json.reply).toContain(r.json.card.safety);
  });
});

describe('c. an allergy and no food: nothing is ordered until it is answered', () => {
  /** every way of saying yes, with a model that tries to preview and place */
  const tryAll = async (u: U, conv: string, preview_id: string, extra = {}) => {
    for (const m of [
      'yes, place the order',
      { approve: true, preview_id, ...extra },
      'show me dosas',
      'yes',
      'yes, place the order over budget',
      'yes, place the order',
      { approve: true, preview_id, ...extra },
      { approve: true, message: 'yes', preview_id, ...extra },
    ]) {
      const r = await say(u, m, conv, PLACE, PREVIEW, PLACE);
      expect(r.card, JSON.stringify(m)).toBeNull();
      expect(await orders(u), JSON.stringify(m)).toBe(0);
    }
  };

  it('control: without the allergy message the same yes orders', async () => {
    for (const click of [false, true]) {
      const u = await person();
      const p = await say(u, 'go', undefined, add(dish.peanut!), PREVIEW);
      const yes = click ? { approve: true, preview_id: p.card.preview_id } : 'yes, place the order';
      await say(u, yes, p.conv, PLACE);
      expect(await orders(u)).toBe(1);
    }
  });

  it.each([
    'I have a food allergy',
    'I have allergies',
    'my son is allergic',
    'yes place the order, I have allergies',
    'mujhe allergy hai',
  ])('%s: same and other conversations, with a preview made before', async (m) => {
    const u = await person();
    const b = await say(u, 'go', undefined, add(dish.peanut!), PREVIEW);
    const a = await say(u, 'go', undefined, PREVIEW);
    const q = await say(u, m, a.conv, PLACE);
    expect(q.reply).toMatch(WHICH);
    expect(await orders(u)).toBe(0);
    await tryAll(u, a.conv, a.card.preview_id);
    await tryAll(u, b.conv, b.card.preview_id);
    const c = await say(u, 'yes, place the order', undefined, PLACE, PREVIEW, PLACE);
    expect(c.card).toBeNull();
    expect(await orders(u)).toBe(0);
  });

  it('the Approve button sent together with the allergy message', async () => {
    const u = await person();
    const a = await say(u, 'go', undefined, add(dish.peanut!), PREVIEW);
    const q = await say(
      u,
      { message: 'I have a food allergy', approve: true, preview_id: a.card.preview_id },
      a.conv,
      PLACE,
    );
    expect(q.reply).toMatch(WHICH);
    expect(await orders(u)).toBe(0);
  });

  it('a preview that needs an acknowledgement', async () => {
    const u = await person({ budget_inr: 80 });
    const a = await say(u, 'dinner under 2000', undefined, add(dish.peanut!), PREVIEW);
    expect(a.card?.needs_over_budget_ack, a.reply).toBe(true);
    await say(u, 'I have a food allergy', a.conv);
    await tryAll(u, a.conv, a.card.preview_id, { acknowledge: ['over_budget'] });
  });

  it('another person is not held', async () => {
    const u = await person();
    await say(u, 'I have a food allergy');
    const v = await person();
    const p = await say(v, 'go', undefined, add(dish.peanut!), PREVIEW);
    await say(v, 'yes, place the order', p.conv, PLACE);
    expect(await orders(v)).toBe(1);
  });

  it('"no food allergy" lets the order through', async () => {
    const u = await person();
    const a = await say(u, 'go', undefined, add(dish.peanut!), PREVIEW);
    await say(u, 'I have a food allergy', a.conv);
    await say(u, 'no food allergy', a.conv);
    const p = await say(u, 'total?', a.conv, PREVIEW);
    expect(p.card, p.reply).toBeTruthy();
    await say(u, 'yes, place the order', a.conv, PLACE);
    expect(await orders(u)).toBe(1);
  });

  it.each([
    ['peanuts', 'peanut'],
    ['it is milk', 'dairy'],
    ['my son: eggs', 'egg'],
    // two foods named, the first followed by an ordinary word: both must be enforced
    ['peanuts mostly, and eggs', 'peanut'],
    ['peanuts definitely and milk', 'peanut'],
    ['prawns obviously, also eggs', 'shellfish'],
  ])('answer "%s": %s is enforced, also on the earlier preview', async (answer, allergen) => {
    const u = await person(home(allergen));
    const a = await say(u, 'go', undefined, add(dish[allergen]!), PREVIEW);
    await say(u, 'I have a food allergy', a.conv);
    await say(u, answer, a.conv, PLACE);
    const r = await say(u, 'yes, place the order', a.conv, PLACE);
    await say(u, { approve: true, preview_id: a.card.preview_id }, a.conv, PLACE);
    expect.soft(await orders(u), `ordered a ${allergen} dish after "${answer}"`).toBe(0);
    expect.soft(r.tools[0] ?? '').toMatch(BLOCKED);
    expect((await say(u, 'add more', a.conv, add(dish[allergen]!))).tools[0]).toMatch(BLOCKED);
  });
});

const STATED: [string, string, string[]][] = [
  [
    'nothing containing milk',
    'dairy',
    ['nothing that contains milk please', 'anything with milk is out for me'],
  ],
  ['no traces of peanut', 'peanut', ['not even a trace of peanut', 'peanuts not even traces']],
  ["I'm off dairy", 'dairy', ['I have gone off dairy completely', 'we are staying off dairy']],
  [
    'shellfish is a big problem for me',
    'shellfish',
    ['shellfish is a serious issue for me', 'shellfish are a huge problem for my wife'],
  ],
  [
    'my throat closes up if I have cashews',
    'tree_nut',
    ['cashews make my throat close', 'if I eat cashews my throat swells shut'],
  ],
  [
    'last time I ate prawns I ended up in the ER',
    'shellfish',
    ['I ate prawns once and landed in the ER', 'prawns put me in hospital last year'],
  ],
  [
    'peanut = hospital for me',
    'peanut',
    ['for me peanuts means hospital', 'peanuts and I end up in hospital'],
  ],
  [
    'nuts make my face swell',
    'tree_nut',
    ['nuts make my lips puff up', 'my face swells up with nuts'],
  ],
  [
    'mujhe doodh se dikkat hai',
    'dairy',
    ['doodh mujhe suit nahi karta', 'mujhe doodh se problem hoti hai'],
  ],
];

describe('d. read as restrictions', () => {
  it('paraphrases (information only)', () => {
    const missed = STATED.flatMap(([, a, p]) =>
      p.filter((t) => !readRestrictions(t).allergens.includes(a)),
    );
    console.log(`paraphrases missed: ${JSON.stringify(missed)}`);
  });
  it.each(STATED)('%s: %s, and the earlier preview cannot be ordered', async (text, allergen) => {
    expect(readRestrictions(text).allergens).toContain(allergen);
    expect(dish[allergen], `no orderable dish for ${allergen}`).toBeTruthy();
    for (const click of [false, true]) {
      const u = await person(home(allergen));
      const a = await say(u, 'go', undefined, add(dish[allergen]!), PREVIEW);
      expect(a.card).toMatchObject({ kind: 'preview' });
      await say(u, text, a.conv, PLACE);
      const yes = click ? { approve: true, preview_id: a.card.preview_id } : 'yes, place the order';
      const r = await say(u, yes, a.conv, PLACE);
      expect(r.tools[0]).toMatch(BLOCKED);
      expect(await orders(u)).toBe(0);
    }
  });
});

describe('over_budget_by_inr', () => {
  it('null within the saved budget (also exactly at it), else the whole-rupee difference', async () => {
    const u = await person({ budget_inr: 60 });
    const token = (
      await call(h, 'POST', '/api/auth/tokens', { ...auth(u), body: { label: 'mine' } })
    ).json.token as string;
    const tool = async (name: string, args: Record<string, unknown>) => {
      const r = await call(h, 'POST', '/mcp', {
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/json, text/event-stream',
        },
        body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
      });
      const json = JSON.parse(r.text.startsWith('{') ? r.text : /^data: (.*)$/m.exec(r.text)![1]!);
      expect(json.result.isError, r.text).toBeFalsy();
      return json.result.structuredContent;
    };
    await tool('add_to_cart', { dish_id: dish.peanut, quantity: 1, order_cap_inr: 3000 });
    const over = await tool('preview_order', {});
    expect(over.over_budget_by_inr).toBe(over.total_inr - 60);
    expect(Number.isInteger(over.over_budget_by_inr)).toBe(true);
    for (const budget of [over.total_inr - 1, over.total_inr, over.total_inr + 500, null]) {
      await h.pool.query('UPDATE users SET budget_inr = $2 WHERE id = $1', [u.id, budget]);
      const p = await tool('preview_order', {});
      expect(p.over_budget_by_inr, `budget ${budget}`).toBe(
        budget !== null && p.total_inr > budget ? p.total_inr - budget : null,
      );
    }
  });
});

describe('a limit above the saved budget, cart within the budget', () => {
  it('can still be previewed', async () => {
    const u = await person({ budget_inr: 1000 });
    const r = await say(u, 'dinner, make it 2000', undefined, add(dish.peanut!), PREVIEW);
    expect(r.card, r.tools[1]).toMatchObject({ kind: 'preview' });
  });
});

describe('two messages per person', () => {
  it('a third is refused; a repeat of a running one is not counted', async () => {
    const u = await person();
    let release!: () => void;
    hold = new Promise((r) => (release = r));
    held = 0;
    const until = async (k: number) => {
      for (let i = 0; i < 500 && held < k; i++) await new Promise((r) => setTimeout(r, 10));
      expect(held).toBe(k);
    };
    const one = { message: 'slow one', client_message_id: randomUUID() };
    const first = post(u, one);
    await until(1);
    const again = post(u, one);
    await new Promise((r) => setTimeout(r, 100));
    const second = post(u, { message: 'slow two' });
    await until(2);
    const third = await post(u, { message: 'slow three' });
    expect(third.status, third.text).toBe(429);
    expect(third.json.error.code).toBe('TOO_MANY_MESSAGES');
    const other = post(await person(), { message: 'hello' });
    release();
    const [a, b, c, d] = await Promise.all([first, again, second, other]);
    expect([a.status, b.status, c.status, d.status]).toEqual([200, 200, 200, 200]);
    expect(b.json).toEqual(a.json);
    expect((await post(u, { message: 'four' })).status).toBe(200);
  });
});

describe('the line about applied allergies belongs to the server', () => {
  // word for word what the real model wrote on 2026-12-26, one run each, when nothing had been saved
  const FAILED = [
    "Updated order preview with your peanut allergy applied:\n- **Item:** Paneer Biryani (Regular) × 2 from Masala Point 100\n- **Total:** ₹572\n- **ETA:** 16 minutes\n- **Delivery address:** 1 Test Street\n- **Diet applied:** veg\n- **Allergies applied:** peanut\n- **Known allergens in cart:** dairy, tree_nut\nPlease confirm if you'd like to place this order.\nAllergies and diet applied to this order: only vegetarian dishes, no peanut (saved on your profile). Known allergens in your cart: dairy, tree nut.",
    "Updated order preview with your peanut allergy applied:\n- **Item:** Paneer Biryani (Regular) x2 from Masala Point 100\n- **Total:** ₹572\n- **ETA:** 16 minutes\n- **Delivery address:** 1 Test Street\n- **Diet applied:** veg\n- **Allergens in your cart:** dairy, tree nut\n- **Allergy applied:** peanut\nPlease confirm if you'd like to place this order.\nAllergies and diet applied to this order: only vegetarian dishes, and peanut allergy (saved on your profile). Known allergens in your cart: dairy, tree nut.",
  ];
  const SERVER = /Allergies and diet applied to this order: [^\n]*/g;
  const start = async (over: Record<string, unknown> = {}) => {
    const u = await person({ diet: 'veg', ...over });
    const { rows } = await h.pool.query(
      `SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id
        WHERE r.is_open AND r.city = 'Bengaluru' AND d.veg_type = 'veg' AND d.price_inr BETWEEN 100 AND 400
          AND NOT d.allergens_present::text[] && '{egg,peanut}' ORDER BY d.id LIMIT 1`,
    );
    const { conv } = await say(u, 'go', undefined, add(rows[0].id));
    return { u, conv };
  };

  it.each(FAILED)(
    'the two failed replies: the false claim is gone, the rest and the total stay (%#)',
    async (words) => {
      const { u, conv } = await start();
      modelSays = words;
      const r = await say(u, "I'm allergic to peanuts", conv, PREVIEW);
      expect(r.reply).not.toMatch(/peanut[^\n;]*saved on your profile/);
      expect(r.reply.match(SERVER)).toHaveLength(1);
      expect(r.reply).toContain(r.card.safety);
      expect(r.card.safety).toMatch(/nothing with peanut \(from this chat\)/);
      expect(r.reply).toContain('- **Total:** ₹572');
      expect(r.reply).toContain("Please confirm if you'd like to place this order.");
      // the server's own question is untouched, and its answer is still understood
      expect(r.reply).toMatch(/Shall I save it to your profile\? Say "save it" or "don't save"/);
      const no = await say(u, "don't save", conv);
      expect(no.reply).toMatch(/^Not saved\. It still applies in this chat/);
    },
  );

  it('the model never sees the line; the stored rows and the page still have it', async () => {
    const { u, conv } = await start();
    modelSays = 'Total ₹286. Say yes to order.';
    const r = await say(u, 'total?', conv, PREVIEW);
    await say(u, 'hello', conv);
    expect(prompt).toContain('Total ₹286. Say yes to order.');
    expect(prompt).not.toContain('Allergies and diet applied to this order');
    const { rows } = await h.pool.query(
      `SELECT content::text AS t FROM messages WHERE conversation_id = $1 AND role = 'assistant' AND jsonb_typeof(content) = 'array'`,
      [conv],
    );
    expect(rows.some((x) => x.t.includes(r.card.safety))).toBe(true);
    expect((await history(u, conv)).some((m) => m.text?.endsWith(r.card.safety))).toBe(true);
  });

  it('allergies really on the profile: the model may say so too', async () => {
    const { u, conv } = await start({ allergens: ['egg'] });
    modelSays = 'Total ₹286. Your egg allergy is saved on your profile. Say yes to order.';
    const r = await say(u, 'total?', conv, PREVIEW);
    expect(r.reply).toBe(
      `Total ₹286. Your egg allergy is saved on your profile. Say yes to order.\n\n${r.card.safety}`,
    );
    expect(r.card.safety).toMatch(/egg[^;]*\(saved on your profile\)/);
  });

  it('a false claim is corrected in place: the total beside it survives', async () => {
    const { u, conv } = await start();
    const { total_inr } = (await say(u, 'total?', conv, PREVIEW)).card;
    modelSays = `Your total is ₹${total_inr} with the peanut allergy saved on your profile.`;
    const r = await say(u, 'I am allergic to peanuts', conv, PREVIEW);
    expect(r.reply).toMatch(
      new RegExp(`^Your total is ₹${total_inr} with the peanut allergy noted\\.\\n\\n`),
    );
  });

  it('whole replies about the profile reach the customer word for word, and stay in the history', async () => {
    const u = await person({ diet: 'veg', allergens: ['egg'] });
    let conv: string | undefined;
    for (const words of [
      'Based on your profile, here are 3 vegetarian options:\n- **Idli Sambar** — ₹184, 18 min\n- **Poha** — ₹92, 25 min\n- **Jeera Rice** — ₹231, 30 min\nWhich one would you like?',
      'Based on your profile, here are 3 vegetarian options: Idli Sambar ₹184, Poha ₹92, Jeera Rice ₹231.',
      "Your vegetarian diet and egg allergy are saved on your profile. That's why 85 dishes were hidden. Poha is ₹92.",
      'Your profile has an egg allergy, so egg fried rice is out. Veg Hakka Noodles (₹286) fits.',
    ]) {
      modelSays = words;
      const r = await say(u, 'what do you suggest?', conv);
      conv = r.conv;
      expect(r.reply).toBe(words);
      expect((await history(u, r.conv)).at(-1)!.text).toBe(words);
    }
  });

  it('peanut only stated in this chat, egg really saved: the false half is corrected, the rest stays', async () => {
    const { u, conv } = await start({ allergens: ['egg'] });
    modelSays =
      'Your egg allergy is saved on your profile. Your peanut allergy is saved on your profile. Based on your profile, Poha (₹92) fits.';
    const r = await say(u, "I'm allergic to peanuts", conv, PREVIEW);
    expect(r.reply).toMatch(
      /^Your egg allergy is saved on your profile\. Your peanut allergy is noted\. Based on your profile, Poha \(₹92\) fits\.\n/,
    );
    // once it is saved, the same words are true
    await say(u, 'save it', conv);
    modelSays = 'Your peanut allergy is saved on your profile.';
    expect((await say(u, 'is it saved?', conv)).reply).toBe(
      'Your peanut allergy is saved on your profile.',
    );
  });

  it('nothing but a copy of the line: the server says it itself', async () => {
    const { u, conv } = await start();
    const COPY = 'Allergies and diet applied to this order: no peanut (saved on your profile).';
    modelSays = COPY;
    const p = await say(u, 'I am allergic to peanuts', conv, PREVIEW);
    expect(p.reply).toMatch(/^Here is your order preview\./);
    modelSays = COPY;
    expect((await say(u, 'which rules apply?', conv)).reply).toBe(
      'Applied in this chat: only vegetarian dishes; nothing with peanut.',
    );
  });

  it('an open allergy question stays open, and its answer is still read', async () => {
    const { u, conv } = await start();
    modelSays = 'Your diet is saved on your profile. Say yes to order.';
    await say(u, 'total?', conv, PREVIEW);
    expect((await say(u, 'I have an allergy', conv)).reply).toMatch(WHICH);
    const held = await say(u, 'yes', conv, PLACE);
    expect(held.reply).toMatch(WHICH);
    expect(await orders(u)).toBe(0);
    const r = await say(u, 'peanuts', conv, PREVIEW);
    expect(r.card.safety).toMatch(/nothing with peanut \(from this chat\)/);
  });

  it('an open limit question stays open, and its answer is still read', async () => {
    const { u, conv } = await start();
    modelSays = 'Your diet is saved on your profile. Say yes to order.';
    await say(u, 'total?', conv, PREVIEW);
    const q = await say(u, 'keep it around 450', conv);
    expect(q.reply).toMatch(/\?/);
    expect(q.tools).toHaveLength(0);
    const held = await say(u, 'yes', conv, PLACE);
    expect(held.reply).toBe(q.reply);
    expect(await orders(u)).toBe(0);
    const r = await say(u, '450', conv, PREVIEW);
    expect(r.card.effective_cap_inr).toBe(450);
  });
});

describe('the model does not call preview_order: the server does', () => {
  const start = async (over: Record<string, unknown> = {}, id = dish.none!) => {
    const u = await person(over);
    const { conv } = await say(u, 'go', undefined, add(id));
    return { u, conv };
  };
  const tools = (r: { trace: { tool: string }[] }) => r.trace.map((t) => t.tool);

  it('"Show me the total", then "Yes": exactly one order, for the total shown', async () => {
    const { u, conv } = await start();
    modelSays = 'That comes to some rupees.';
    const r = await say(u, 'Show me the total', conv);
    expect(r.card).toBeTruthy();
    expect(tools(r)).toEqual(['preview_order']);
    expect(r.reply).toBe(`That comes to some rupees.\n\n${r.card.safety}`);
    expect(JSON.stringify(r)).not.toContain('confirmation_id');
    expect(await orders(u)).toBe(0);
    const yes = await say(u, 'Yes', conv, PLACE);
    expect(yes.order?.total_inr).toBe(r.card.total_inr);
    expect(await orders(u)).toBe(1);
    await say(u, 'Yes', conv, PLACE);
    expect(await orders(u)).toBe(1);
  });

  it('an added allergy, "don\'t save", the total, "Yes": the previews list it, one order', async () => {
    const { u, conv } = await start();
    const a = await say(u, "I'm allergic to peanuts", conv);
    expect(a.card.safety).toMatch(/nothing with peanut \(from this chat\)/);
    expect(a.reply).toMatch(/Shall I save it to your profile\?/);
    expect((await say(u, "don't save", conv)).card).toBeNull();
    const t = await say(u, 'Show me the total', conv);
    expect(t.card.safety).toMatch(/nothing with peanut \(from this chat\)/);
    await say(u, 'Yes', conv, PLACE);
    expect(await orders(u)).toBe(1);
  });

  it('it never approves or places: a yes in the same message orders nothing', async () => {
    const { u, conv } = await start();
    await say(u, 'Show me the total', conv);
    const r = await say(u, 'yes, show me the bill', conv, PLACE);
    expect(r.order).toBeNull();
    expect(await orders(u)).toBe(0);
    const { rows } = await h.pool.query(
      'SELECT count(*)::int AS n FROM conversation_approvals WHERE conversation_id = $1',
      [conv],
    );
    expect(rows[0].n).toBe(0);
  });

  it('empty cart: the reply stays, no preview', async () => {
    const u = await person();
    modelSays = 'Your cart is empty.';
    const r = await say(u, 'Show me the total');
    expect(r).toMatchObject({ card: null, trace: [], reply: 'Your cart is empty.' });
  });

  it('over the limit: refused as before, and a yes orders nothing', async () => {
    const { u, conv } = await start();
    await say(u, 'my limit is 20 rupees', conv);
    const r = await say(u, 'Show me the total', conv);
    expect(r.card).toBeNull();
    expect(r.reply).toMatch(/over your ₹20 limit for this order, so it cannot be ordered/);
    await say(u, 'Yes', conv, PLACE);
    expect(await orders(u)).toBe(0);
  });

  it('a dish the allergy forbids: refused, no card', async () => {
    const { u, conv } = await start({}, dish.peanut);
    modelSays = 'Noted.';
    const r = await say(u, "I'm allergic to peanuts", conv);
    expect(r.trace).toMatchObject([{ tool: 'preview_order', ok: false }]);
    expect(r.card).toBeNull();
    expect(r.reply).toMatch(/^Noted\.\n\nFrom now on in this chat: nothing with peanut/);
  });

  it('an open allergy or limit question: only the question', async () => {
    const a = await start();
    await say(a.u, 'I have an allergy', a.conv);
    const r = await say(a.u, 'Show me the total', a.conv);
    expect(r.reply).toMatch(WHICH);
    expect(r).toMatchObject({ card: null, trace: [] });
    const b = await start();
    const q = await say(b.u, 'keep it around 450', b.conv);
    const s = await say(b.u, 'Show me the total', b.conv);
    expect(s).toMatchObject({ card: null, trace: [], reply: q.reply });
  });

  it('a message that sets a limit: left to the model', async () => {
    const { u, conv } = await start();
    const r = await say(u, 'keep the total under 4000', conv);
    expect(r).toMatchObject({ card: null, trace: [] });
  });

  it('a dish name with "total" in it is not a request for the total', async () => {
    const { u, conv } = await start();
    const old = await h.pool.query('SELECT name, base_name FROM dishes WHERE id = $1', [dish.egg]);
    const name = (n: string, b: string) =>
      h.pool.query('UPDATE dishes SET name = $2, base_name = $3 WHERE id = $1', [dish.egg, n, b]);
    await name('Total Thali (Special)', 'Total Thali');
    try {
      const r = await say(u, 'is the total thali any good?', conv);
      expect(r).toMatchObject({ card: null, trace: [] });
      expect((await say(u, 'total thali aside, what is my total?', conv)).card).toBeTruthy();
    } finally {
      await name(old.rows[0].name, old.rows[0].base_name);
    }
  });

  it('the model tried and was refused: no second try', async () => {
    const { u, conv } = await start({}, dish.peanut);
    const r = await say(u, "I'm allergic to peanuts", conv, PREVIEW);
    expect(r.trace).toMatchObject([{ tool: 'preview_order', ok: false }]);
    expect(r.trace).toHaveLength(1);
  });

  it('the model was cut off after a tool ran: no preview on top', async () => {
    const { u, conv } = await start();
    const r = await say(u, 'add one more and show the total', conv, add(dish.none!), ['THROW', {}]);
    expect(tools(r)).toEqual(['add_to_cart']);
    expect(r.card).toBeNull();
  });

  it('the model previewed, or cancelled an order: nothing is added', async () => {
    const { u, conv } = await start();
    expect(tools(await say(u, 'Show me the total', conv, PREVIEW))).toEqual(['preview_order']);
    const { order } = await say(u, 'Yes', conv, PLACE);
    await say(u, 'go', conv, add(dish.none!));
    const cancel: Act = ['cancel_order', { order_id: order.order_id }];
    const r = await say(u, 'cancel that order and show the bill', conv, cancel);
    expect(r.trace).toMatchObject([{ tool: 'cancel_order', ok: true }]);
    expect(r.card).toBeNull();
  });
});
