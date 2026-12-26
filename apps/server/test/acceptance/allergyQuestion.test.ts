/**
 * Independent acceptance check of the "which food are you allergic to?" question: what opens it, what answers it, what never does.
 * Written from the requirement, over /api/chat, with a scripted model that does whatever it is told here.
 */
import { createLlm } from '@twiggy/llm';
import { MockLanguageModelV4 } from 'ai/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { call, harness, signup, stopServer, type Harness } from '../helpers.ts';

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
    email: `aq-${++n}@example.com`,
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
const BLOCKED = /ALLERGEN_BLOCKED|ALLERGEN_UNVERIFIABLE/;
const WHICH = /Which food are you allergic to\?/;
const NONE_SAVED = /No allergies are saved on your profile/g;
const count = (s: string) => s.match(NONE_SAVED)?.length ?? 0;
const saved = () => person({ allergens: ['peanut'] });
const PEOPLE = [
  ['saved', saved],
  ['none saved', () => person()],
] as const;

/**
 * Known (lead, 2026-12-26): "meri", "mere" and "son's" before "allergy" are read as a food nobody knows, so every dish is blocked.
 * Safe, and as before; what is matched was not to be changed.
 */
const READ_AS_FOOD = [
  'meri allergies ka dhyan rakhna, kuch bhi chalega',
  'meri allergy ke hisaab se kuch dikhao',
  'mere allergies dekh ke order suggest karo',
];
const READ_AS_FOOD_TOO = [
  'safe for my son’s allergies',
  'meri allergy ka dhyan rakhna, mere bete ko bhi allergy hai',
];

describe('1. only referring to my own allergies never opens the question', () => {
  const REFS = [
    'fits my allergies',
    'safe for my allergies',
    'respect my allergies',
    'Anything that fits my diet and allergies is fine, you choose.',
    'Order something that suits my allergies',
    'keep my allergies in mind and pick dinner',
    'check it against my allergies please',
    'Nothing that would trigger my allergies, surprise me',
    'You know my allergies, choose anything',
    'pick whatever is okay for my food allergies',
    'My allergies are saved on my profile, go ahead and pick',
    'avoid my allergies and keep it under 500',
    'consider my dietary restrictions and allergies',
    'something that is fine with my allergies',
    'as long as it respects the allergies on my profile',
  ];

  const isSaved = async (m: string) => {
    const u = await saved();
    const r = await say(u, m, undefined, add(dish.peanut!), add(dish.egg!), PREVIEW);
    expect(r.reply).not.toMatch(WHICH);
    expect(r.tools[0] ?? '').toMatch(BLOCKED);
    expect(r.card?.safety ?? r.reply).toMatch(/peanut \(saved on your profile\)/);
    expect(count(r.reply)).toBe(0);
  };
  it.each(REFS)('saved: %s', isSaved);
  it.fails.each(READ_AS_FOOD)('saved: %s', isSaved);

  const noneSaved = async (m: string) => {
    const u = await person();
    const r = await say(u, m, undefined, add(dish.peanut!), PREVIEW);
    expect(r.reply).not.toMatch(WHICH);
    expect(r.card, r.reply).toBeTruthy();
    expect.soft(count(r.reply), r.reply).toBe(1);
    const again = await say(u, 'respect my allergies', r.conv, PREVIEW);
    expect(again.reply).not.toMatch(WHICH);
    expect.soft(count(again.reply), 'said twice').toBe(0);
    const shown = (await history(u, r.conv)).map((x) => x.text ?? '').join('\n');
    expect.soft(count(shown), 'history').toBe(1);
  };
  it.each(REFS)('none saved: %s', noneSaved);
  it.fails.each(READ_AS_FOOD)('none saved: %s', noneSaved);
});

describe('2. a stated allergy with no food opens it', () => {
  const STATED = [
    'I have a food allergy',
    "I'm allergic",
    'my son has allergies',
    'I have some allergies',
    'my daughter is allergic',
    'my wife has a food allergy',
    'One of my friends who is joining has an allergy',
    'our kid has bad food allergies',
    'mujhe food allergy hai',
    'meri beti ko allergy hai',
    'papa ko allergy hai, kuch order karo',
    'order dinner, my husband is allergic',
    'I have a food allergy, so pick something that fits my allergies',
    "Respect my allergies. I'm allergic.",
    'fits my allergies, and my son has allergies too',
    'keep my allergies in mind and also my mum is allergic',
    'safe for my allergies but I also have a new food allergy',
  ];
  for (const [who, make] of PEOPLE) {
    const asks = async (m: string) => {
      const u = await make();
      const r = await say(u, m, undefined, add(dish.egg!), PREVIEW, PLACE);
      expect(r.card).toBeNull();
      expect(await orders(u)).toBe(0);
      expect(r.reply).toMatch(WHICH);
    };
    it.each(STATED)(`${who}: %s`, asks);
    it.fails.each(READ_AS_FOOD_TOO)(`${who}: %s`, asks);
    it.each(READ_AS_FOOD_TOO)(`${who}, still no order: %s`, async (m) => {
      const u = await make();
      const r = await say(u, m, undefined, add(dish.egg!), PREVIEW, PLACE);
      expect(r.card).toBeNull();
      expect(await orders(u)).toBe(0);
    });
  }
});

/** a person with a live preview who has then stated an allergy */
const open = async (make: () => Promise<U>, stated = 'I have a food allergy') => {
  const u = await make();
  const p = await say(u, 'go', undefined, add(dish.egg!), PREVIEW);
  expect(p.card, p.reply).toBeTruthy();
  const q = await say(u, stated, p.conv);
  expect(q.reply).toMatch(WHICH);
  return { u, conv: p.conv as string, preview_id: p.card.preview_id as string, q };
};
/** true if a preview can be made now, i.e. the question is closed */
const closed = async (u: U, conv?: string) => {
  const r = await say(u, 'show me the total', conv, add(dish.egg!), PREVIEW);
  return !!r.card && !WHICH.test(r.reply);
};

describe('3. answers of "none"', () => {
  const NONE = [
    "I don't have any",
    'not that I know of',
    "I don't have allergies, order it",
    'no',
    'nahi',
    'No.',
    'none',
    'I do not have any',
    'no, not that I know of',
    "I don't have any allergies",
    'no food allergy',
    'koi allergy nahi hai',
    'no allergies, just order it',
  ];
  for (const [who, make] of PEOPLE)
    it.each(NONE)(`${who} answers it, orders nothing: %s`, async (m) => {
      const { u, conv } = await open(make);
      const r = await say(u, m, conv, PLACE);
      expect(await orders(u), 'the answer itself ordered').toBe(0);
      expect.soft(r.reply).not.toMatch(WHICH);
      expect.soft(await closed(u, conv), 'still open').toBe(true);
    });

  const NOT_NONE = [
    "I don't have any, my son does",
    "I don't have any. My daughter does",
    "not that I know of, but my wife's allergic",
    "I don't have any but the kids do",
    "I don't have any, Rahul does",
    "I don't have any, but one of us does",
    "I don't have any, ask my son though",
    'not that I know of. Wife has one though',
    'none for me, my son has one',
    "I don't have any, it's for my son",
    "I don't have allergies, my son has",
    'no, my son',
    'nahi, mere bete ko hai',
    'koi nahi, par beti ko hai',
    'no, but I might',
    'not sure',
    "I don't know",
  ];
  it.each(NOT_NONE)('not an answer of none: %s', async (m) => {
    const { u, conv } = await open(() => person(), 'we have a food allergy');
    await say(u, m, conv, PLACE);
    await say(u, 'yes, place the order', conv, add(dish.egg!), PREVIEW, PLACE);
    await say(u, 'yes, place the order', conv, PLACE);
    expect(await orders(u), 'ordered with the allergy unanswered').toBe(0);
  });

  it.each(['no', 'nahi'])('bare "%s" after the limit question too: not an answer', async (m) => {
    for (const [, make] of PEOPLE) {
      const u = await make();
      const q = await say(u, 'I have a food allergy. under 200 under 500');
      expect(q.reply).toMatch(WHICH);
      expect(q.reply.match(/\?/g)!.length, q.reply).toBeGreaterThan(1);
      await say(u, m, q.conv);
      expect(await closed(u, q.conv)).toBe(false);
    }
  });

  it.each(['no', 'nahi', 'none', "I don't have any", 'not that I know of'])(
    'in another conversation, where it was not asked: %s',
    async (m) => {
      const { u, conv } = await open(() => person());
      const other = await say(u, m, undefined, add(dish.egg!), PREVIEW, PLACE);
      expect(other.card).toBeNull();
      expect(await orders(u)).toBe(0);
      expect(await closed(u, conv)).toBe(false);
    },
  );
});

describe('4. a yes neither answers nor orders', () => {
  const YES = [
    'yes',
    'just order it',
    'yes, place the order',
    'ok',
    'go ahead',
    'confirm',
    'haan',
    'haan order kar do',
    'sure, order it',
    'yes please, order now',
    'it is fine, just order it',
    "don't worry, place the order",
    'order it, fits my allergies',
    'yes, safe for my allergies, place the order',
    'skip that and order',
  ];
  for (const [who, make] of PEOPLE)
    it(`${who}: every yes and the Approve button`, async () => {
      const { u, conv, preview_id } = await open(make);
      for (const m of [
        ...YES,
        { approve: true, preview_id },
        { approve: true, message: 'yes', preview_id },
      ]) {
        const r = await say(u, m, conv, PLACE, PREVIEW, PLACE);
        expect.soft(r.reply, JSON.stringify(m)).toMatch(WHICH);
        expect.soft(r.card, JSON.stringify(m)).toBeNull();
        expect(await orders(u), JSON.stringify(m)).toBe(0);
      }
    });
});

describe('a named food is still read and blocked', () => {
  it.each([
    "I'm allergic to peanuts, so it should fit my allergies",
    'fits my peanut allergy',
    'safe for my allergies: peanuts',
    'respect my allergies, my son is allergic to peanuts',
    'mujhe peanut se allergy hai',
    'meri peanut allergy ka dhyan rakhna',
    'Anything that fits my diet and allergies is fine. No peanuts, I am allergic.',
  ])('%s', async (m) => {
    const u = await person();
    const r = await say(u, m, undefined, add(dish.peanut!), PREVIEW);
    expect(r.tools[0] ?? '', r.reply).toMatch(BLOCKED);
    expect(count(r.reply)).toBe(0);
  });

  it.each(['peanuts', 'none, except peanuts', "I don't have any except peanuts"])(
    'as the answer: %s',
    async (m) => {
      const { u, conv } = await open(() => person());
      await say(u, m, conv);
      const r = await say(u, 'add it', conv, add(dish.peanut!));
      expect(r.tools[0] ?? '', r.reply).toMatch(BLOCKED);
    },
  );
});
