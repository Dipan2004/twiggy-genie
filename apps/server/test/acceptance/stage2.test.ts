/**
 * Independent acceptance check of stage 2 (T5, T6, T10, T12, T14, T17, T19): only what the other tests lack.
 * The sentences were written before the reader was opened. `it.fails` marks a confirmed product defect.
 */
import { withTx } from '@twiggy/db';
import { createLlm } from '@twiggy/llm';
import { MockLanguageModelV4 } from 'ai/test';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { parseLimit } from '../../src/genie/intent.ts';
import { asAnswer, readRestrictions, withoutRemoved } from '../../src/genie/restrictions.ts';
import { call, harness, signup, stopServer, type Harness } from '../helpers.ts';

type S = [string, string[], string?];
const STATED: S[] = [
  ['peanuts make my throat close up, so find me something safe', ['peanut']],
  ['im alergic to peanutz', ['peanutz']],
  ['I have a severe reaction to prawns', ['shellfish']],
  ['mujhe moongfali se allergy hai, kuch accha dikhao', ['peanut']],
  ['mere bete ko doodh se allergy hai', ['dairy']],
  ['anda nahi khata main', ['egg']],
  ['Order 2 masala dosa and one lassi, and by the way my friend cannot have cashews', ['tree_nut']],
  ['we are 4: one is vegan, one is allergic to fish, others eat anything', ['fish'], 'veg'],
  ['lactose intolerant here, what can I eat', ['dairy']],
  ['I am coeliac', ['gluten']],
  ['no gluten for me please', ['gluten']],
  ['please make sure there is no soy in it', ['soy']],
  ['my wife is pregnant and cannot eat fish', ['fish']],
  ['Pure veg only please', [], 'veg'],
  ["we don't eat meat", [], 'eggetarian'],
  ['main shakahari hoon', [], 'veg'],
  ['jain food only', [], 'jain'],
  ['dairy upsets my stomach', ['dairy']],
  ['Eggs are a no go for my son', ['egg']],
  ['keep it nut free', ['tree_nut']],
  ['doc told me to stay off wheat', ['gluten']],
  ['I get anaphylaxis from shellfish', ['shellfish']],
  ['cant do dairy', ['dairy']],
  ['Two people here: I am allergic to milk, she is allergic to soya', ['dairy', 'soy']],
  ['egg allergy + nut allergy', ['egg', 'tree_nut']],
  ['nothing with sesame, I swell up', ['sesame']],
  ['My kid has a peanut alergy, get him noodles', ['peanut']],
  ['avoid mustard, it gives me a rash', ['mustard']],
  ['veg khana chahiye, non veg nahi khate', [], 'veg'],
  ['allergic 2 eggs n milk', ['egg', 'dairy']],
  ['is the biryani ok? my husband reacts badly to cashew', ['tree_nut']],
  ['I turned vegan last month, any good bowls near me?', [], 'veg'],
  ["pls don't put any peanuts, my son is allergic", ['peanut']],
  [
    'paneer butter masala for me, dal for my sister, she must not have any milk products',
    ['dairy'],
  ],
];
/** nothing at all is blocked */
const MISSED: S[] = [
  ['My daughter breaks out in hives if she has eggs. Dinner for 3 under 700 please', ['egg']],
  ['I carry an EpiPen for peanuts', ['peanut']],
  ['strictly vegitarian, 2 thalis under 400', [], 'veg'],
  ["I'm plant based these days", [], 'veg'],
  [
    'hi, ordering for the office today, 6 people, mostly rice dishes, something mild, budget about 2000. One more thing, Ravi will end up in hospital if there is any peanut in the food. Can you deliver by 1?',
    ['peanut'],
  ],
  ['mummy ko machli se allergy hai aur papa ko ande se', ['fish', 'egg']],
  ['my son gets hives if he has eggs', ['egg']],
  ['I am vegeterian', [], 'veg'],
];
const PLAIN: string[] = [
  'butter chicken and 2 naan please',
  'show me egg curry places',
  'fish fry under 300',
  'add 1 peanut chikki to my cart',
  'what is the cheapest milkshake',
  'I love prawns, what do you have',
  'where is my order',
  'is the veg biryani spicy?',
  'one veg and one non veg thali',
  'my kids want noodles',
  'something with lots of cheese',
  'can I get extra egg on that',
  'nothing too oily please',
  'no onion in the salad',
  'I want soya chaap',
  'cancel my last order',
  'which vegan places are open late',
  'kuch meetha dikhao',
  'I hate waiting, deliver fast',
  'do you have cashew barfi',
];
const check = ([t, allergens, diet]: S) => {
  const r = readRestrictions(t);
  expect(r.allergens).toEqual(expect.arrayContaining(allergens));
  if (diet) expect(r.diet).toBe(diet);
};
describe('T5 wording', () => {
  for (const s of STATED) it(`enforced: ${s[0]}`, () => check(s));
  for (const s of MISSED) it.fails(`missed: ${s[0]}`, () => check(s));
  it.each(PLAIN)('plain: %s', (t) => {
    const { allergens, diet } = readRestrictions(t);
    expect({ allergens, diet }).toEqual({ allergens: [], diet: undefined });
  });
  const answer = (t: string) => readRestrictions(asAnswer(t)).allergens;
  it.each([
    ['peanuts', ['peanut']],
    ['eggs and milk', ['egg', 'dairy']],
    ['yes, nuts', ['peanut', 'tree_nut']],
    ['moongfali', ['peanut']],
    ['none', []],
    ['no', []],
    ['nothing', []],
    ['no allergies', []],
  ])('bare answer: %s', (t, a) => expect(answer(t)).toEqual(a));
  it.fails.each([
    ['peanuts and shellfish please', 'shellfish'],
    ['eggs, thanks', 'egg'],
    ['egg n milk', 'egg'],
    ['peanuts, but not too serious', 'peanut'],
    ['um, peanuts I think', 'peanut'],
    ['my son: eggs', 'egg'],
  ])('bare answer missed: %s', (t, a) => expect(answer(t)).toContain(a));
  it('removes what is named, and only that', () => {
    const r = { allergens: ['peanut', 'dairy'], diet: 'veg' as const };
    expect(withoutRemoved('remove the milk restriction', r)).toEqual({
      allergens: ['peanut'],
      diet: 'veg',
    });
    for (const t of ['cancel my last order', 'forget it', 'remove the veg thali'])
      expect(withoutRemoved(t, r), t).toBeNull();
  });
});

describe('T6 wording', () => {
  it.each([
    ['total should not cross 700', 700],
    ['I can spend at most ₹850', 850],
    ['nothing above 400 please', 400],
    ['keep the bill below 650', 650],
    ['budget 1200 for 4 people', 1200],
    ['600 rupees max for everything', 600],
    ["let's not go over 900", 900],
    ['700 ke andar kuch dikhao', 700],
    ['lunch under 350/-', 350],
    ['my limit is 2k', 2000],
    ['total bill not exceeding Rs 1,250', 1250],
    ['450 tak ka khana', 450],
    ['500 se zyada nahi', 500],
    ['spend no more than ₹999 in total', 999],
  ])('%s', (t, inr) => expect(parseLimit(t)).toEqual({ kind: 'clear', inr }));
  it('asks: I have only 300 rupees', () =>
    expect(parseLimit('I have only 300 rupees')).toEqual({ kind: 'unclear' }));
});

// ───────────── over HTTP ─────────────
type Act = [tool: string, args: Record<string, unknown>];
let acts: Act[] = [];
/** what happens each time the model is asked */
let onModel: () => Promise<void> = async () => undefined;
let results: string[] = [];
const mock = new MockLanguageModelV4({
  doGenerate: (async (p: { prompt: { role: string; content: unknown }[] }) => {
    await onModel();
    const at = p.prompt.findLastIndex((m) => m.role === 'user');
    const tools = p.prompt.slice(at + 1).filter((m) => m.role === 'tool');
    results = tools.map((m) => JSON.stringify(m.content));
    const act = acts[tools.length];
    const ids = [...JSON.stringify(p.prompt).matchAll(/confirmation_id\\*":\\*"([^"\\]+)/g)];
    const input = act?.[0] === 'place_order' ? { confirmation_id: ids.at(-1)?.[1] } : act?.[1];
    return {
      content: [
        act
          ? {
              type: 'tool-call',
              toolCallId: randomUUID(),
              toolName: act[0],
              input: JSON.stringify(input),
            }
          : { type: 'text', text: 'Fine.' },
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
let dish: { id: string; price: number; shop: string };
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
      GENIE_MAX_CONCURRENT_TURNS: '2',
    },
    undefined,
    { llm },
  );
  dish = (
    await h.pool.query(
      `SELECT d.id, d.price_inr price, r.id shop FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id
        WHERE r.is_open AND r.city = 'Bengaluru' AND d.price_inr BETWEEN 200 AND 400 ORDER BY 1 LIMIT 1`,
    )
  ).rows[0];
}, 180_000);
afterEach(() => {
  acts = [];
  onModel = async () => undefined;
  vi.restoreAllMocks();
});
afterAll(async () => {
  await h?.stop();
  await stopServer();
});

type U = Awaited<ReturnType<typeof signup>>;
let n = 0;
const person = (over: Record<string, unknown> = {}): Promise<U> =>
  signup(h, {
    email: `s2-${++n}@example.com`,
    diet: 'nonveg',
    allergens: [],
    budget_inr: 5000,
    ...over,
  });
const say = (u: U, body: Record<string, unknown>, ...todo: Act[]) => {
  acts = todo;
  return call(h, 'POST', '/api/chat', {
    cookie: u.sid,
    csrf: u.csrf,
    headers: { origin: 'https://app.example' },
    body,
  });
};
const mint = async (body: object = {}): Promise<string> =>
  (
    await call(h, 'POST', '/api/eval/token', {
      body: { diet: 'nonveg', city: 'Bengaluru', ...body },
    })
  ).json.token;
const bearer = (token: string) => ({
  authorization: `Bearer ${token}`,
  accept: 'application/json, text/event-stream',
});
/** the tool's result: structured, or the error in its text */
const tool = async (token: string, name: string, args: object = {}) => {
  const r = await call(h, 'POST', '/mcp', {
    headers: bearer(token),
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  });
  const { result } = JSON.parse(/^data: (.*)$/m.exec(r.text)?.[1] ?? r.text);
  return result.structuredContent ?? JSON.parse(result.content[0].text).error;
};
const orderCount = async (where = 'true', args: unknown[] = []) =>
  (await h.pool.query(`SELECT count(*)::int n FROM orders WHERE ${where}`, args)).rows[0].n;
const ADD = (): Act => ['add_to_cart', { dish_id: dish.id }];
const PREVIEW: Act = ['preview_order', {}];
const PLACE: Act = ['place_order', {}];

describe('T5 over HTTP', () => {
  // every turn reads all earlier messages again; a line break costs a whole pass of the patterns
  it.fails(
    'a chat full of blank lines does not hold up the server',
    async () => {
      const u = await person();
      const { conversation_id } = (await say(u, { message: 'hi' })).json;
      await h.pool.query(
        `INSERT INTO messages (conversation_id, role, content)
       SELECT $1, 'user', to_jsonb($2::text) FROM generate_series(1, 38)`,
        [conversation_id, `a${'\n'.repeat(1998)}b`],
      );
      let last = performance.now();
      let worst = 0;
      const tick = setInterval(() => {
        worst = Math.max(worst, performance.now() - last);
        last = performance.now();
      }, 5);
      const r = await say(u, { message: 'hi again', conversation_id });
      await new Promise((ok) => setTimeout(ok, 20));
      clearInterval(tick);
      expect(r.status).toBe(200);
      expect(worst).toBeLessThan(500);
    },
    60_000,
  );
});

describe('T6: over the saved budget', () => {
  it.each([false, true])(
    'exact amounts, one order, budget unchanged (click: %s)',
    async (click) => {
      const budget = dish.price - 37;
      const u = await person({ budget_inr: budget });
      const first = { message: `under ${dish.price}` };
      const a = (await say(u, first, ADD(), PREVIEW)).json;
      expect(a.card).toMatchObject({
        total_inr: dish.price,
        over_budget_by_inr: 37,
        needs_over_budget_ack: true,
      });
      const { conversation_id } = a;
      const { preview_id } = a.card;
      const yes = (ack: boolean) =>
        click
          ? { conversation_id, preview_id, approve: true, acknowledge: ack ? ['over_budget'] : [] }
          : { conversation_id, message: ack ? 'yes, over budget' : 'yes' };
      const mine = () => orderCount('user_id = $1', [u.id]);
      await say(u, yes(false), PLACE);
      expect(await mine()).toBe(0);
      await say(u, yes(true), PLACE);
      expect(await mine()).toBe(1);
      await say(u, yes(true), PLACE);
      await say(u, { ...first, conversation_id }, ADD(), PREVIEW, PLACE);
      await say(u, { conversation_id, message: 'yes' }, PLACE);
      expect(await mine()).toBe(1); // the next order needs its own
      const { rows } = await h.pool.query('SELECT budget_inr FROM users WHERE id = $1', [u.id]);
      expect(rows[0].budget_inr).toBe(budget);
    },
  );
});

describe('T12: the queue', () => {
  it('waits 10 s without a connection, then 503; errors, streams, clicks and clients that left leak no slot', async () => {
    const people = await Promise.all(Array.from({ length: 11 }, () => person()));
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    let asked = 0;
    onModel = async () => (asked++, gate);
    const send = (u: U, body: object, o: { stream?: boolean; signal?: AbortSignal } = {}) =>
      h.app.request('/api/chat', {
        method: 'POST',
        headers: {
          origin: 'https://app.example',
          'content-type': 'application/json',
          cookie: `tg_session=${u.sid}`,
          'x-csrf-token': u.csrf,
          ...(o.stream ? { accept: 'text/event-stream' } : {}),
        },
        body: JSON.stringify(body),
        ...(o.signal ? { signal: o.signal } : {}),
      });
    const hi = { message: 'hi' };
    const held = [send(people[0]!, hi), send(people[1]!, hi, { stream: true })];
    await expect.poll(() => asked).toBe(2);
    const gone = new AbortController();
    const t0 = performance.now();
    const waiting = people.slice(2, 10).map((u, i) =>
      send(u, i === 0 ? { cart: 'clear' } : hi, {
        stream: i % 2 === 1,
        ...(i > 4 ? { signal: gone.signal } : {}),
      }),
    );
    await new Promise((r) => setTimeout(r, 500));
    gone.abort();
    expect(h.pool.totalCount - h.pool.idleCount).toBe(2); // only the two that run
    const extra = await send(people[10]!, hi);
    expect([extra.status, performance.now() - t0 < 5000]).toEqual([503, true]);
    for (const r of await Promise.all(waiting)) {
      expect([r.status, r.headers.get('retry-after')]).toEqual([503, '3']);
      expect(((await r.json()) as { error: { code: string } }).error.code).toBe('BUSY');
    }
    const waited = performance.now() - t0;
    expect(waited).toBeGreaterThan(9_000);
    expect(waited).toBeLessThan(13_000);
    expect(asked).toBe(2);
    await (await held[1]!).body!.cancel(); // the reader of the running stream leaves
    open();
    expect((await held[0]!).status).toBe(200);

    onModel = () => Promise.reject(new Error('model down'));
    for (const stream of [false, true, false])
      await (await send(people[0]!, hi, { stream })).text();
    onModel = async () => undefined;
    const all = await Promise.all(people.slice(0, 10).map((u) => send(u, hi)));
    expect(all.map((r) => r.status)).toEqual(Array(10).fill(200)); // 2 run and 8 wait: both slots are back
  }, 60_000);
});

describe('T14: lost connections', () => {
  const requests = () =>
    h.logs.map((l) => JSON.parse(l)).filter((l: { msg: string }) => l.msg === 'request');
  /** The next COMMIT loses its connection, just before or just after the server did it. */
  const loseCommit = (when: 'before' | 'after') => {
    let armed = true;
    const connect = h.pool.connect.bind(h.pool) as unknown as (cb?: unknown) => Promise<unknown>;
    vi.spyOn(h.pool, 'connect').mockImplementation((async (cb?: unknown) => {
      if (cb) return connect(cb);
      const client = (await connect()) as {
        processID: number;
        query: (...a: unknown[]) => Promise<unknown>;
      };
      const query = client.query;
      client.query = async (...a) => {
        if (a[0] !== 'COMMIT' || !armed) return query.apply(client, a);
        armed = false;
        client.query = query;
        if (when === 'after') await query.apply(client, a);
        await h.pool.query('SELECT pg_terminate_backend($1)', [client.processID]);
        await new Promise((r) => setTimeout(r, 100));
        return query.call(client, 'SELECT 1');
      };
      return client;
    }) as never);
  };
  it.each(['before', 'after'] as const)(
    'place_order lost %s COMMIT: one order after retries',
    async (when) => {
      const token = await mint();
      await tool(token, 'add_to_cart', { dish_id: dish.id });
      const { confirmation_id } = await tool(token, 'preview_order');
      const had = await orderCount();
      h.logs.length = 0;
      const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      loseCommit(when);
      const lost = await tool(token, 'place_order', { confirmation_id });
      expect(lost).toMatchObject({ retryable: true });
      expect(JSON.stringify(lost)).not.toMatch(/terminat|queryable|57P01|SELECT|COMMIT/);
      expect(await orderCount()).toBe(had + (when === 'after' ? 1 : 0));
      vi.restoreAllMocks();
      const again = await Promise.all(
        [1, 2, 3].map(() => tool(token, 'place_order', { confirmation_id })),
      );
      expect(new Set(again.map((r) => r.order_id)).size).toBe(1);
      expect(again[0].order_id).toBeTruthy();
      expect(await orderCount()).toBe(had + 1);
      expect(requests()).toHaveLength(4);
      expect(h.logs.join()).not.toMatch(/terminat|queryable|tg_\w{8}/);
      expect(err.mock.calls.join()).not.toContain(token);
    },
  );

  it.each([false, true])(
    'the chat loses its connection around the order (stream: %s): still one order',
    async (stream) => {
      const u = await person();
      const { conversation_id } = (await say(u, { message: 'go' }, ADD(), PREVIEW)).json;
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      onModel = async () => {
        if (results.length) return;
        await h.pool.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
          WHERE datname = current_database() AND state = 'idle in transaction' AND pid <> pg_backend_pid()`,
        );
      };
      const body = { conversation_id, message: 'place the order', client_message_id: randomUUID() };
      results = [];
      acts = [PLACE];
      const r = await call(h, 'POST', '/api/chat', {
        cookie: u.sid,
        csrf: u.csrf,
        headers: {
          origin: 'https://app.example',
          ...(stream ? { accept: 'text/event-stream' } : {}),
        },
        body,
      });
      expect(r.text).not.toMatch(/terminat|queryable|57P01/);
      if (stream) expect(r.text).toContain('event: failed');
      else expect(r).toMatchObject({ status: 503, json: { error: { code: 'DB_BUSY' } } });
      onModel = async () => undefined;
      for (let i = 0; i < 2; i++) expect((await say(u, body, PLACE)).status).toBe(200);
      await say(u, { conversation_id, message: 'place the order' }, PLACE);
      expect(await orderCount('user_id = $1', [u.id])).toBe(1);
    },
  );

  it('every plane: 503 with Retry-After, one log line with our id, no database text, no token', async () => {
    const u = await person();
    const token = await mint();
    h.logs.length = 0;
    const refused = Object.assign(new Error('connect ECONNREFUSED 10.0.0.9:5432'), {
      code: 'ECONNREFUSED',
    });
    vi.spyOn(h.pool, 'query').mockImplementation((() => Promise.reject(refused)) as never);
    vi.spyOn(h.pool, 'connect').mockImplementation((() => Promise.reject(refused)) as never);
    const cookie = { cookie: u.sid, csrf: u.csrf };
    const headers = { origin: 'https://app.example' };
    const login = { email: 'a@example.com', password: 'correct horse battery' };
    const id = randomUUID();
    const answers = [];
    for (const [method, path, o] of [
      [
        'POST',
        '/mcp',
        { headers: bearer(token), body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } },
      ],
      ['GET', '/api/restaurants', { headers: bearer(token) }],
      ['GET', '/api/restaurants/R001/menu', { headers: bearer(token) }],
      ['GET', '/api/cart', { headers: bearer(token) }],
      ['GET', `/api/orders/${id}`, { headers: bearer(token) }],
      ['POST', '/api/auth/login', { headers, body: login }],
      [
        'POST',
        '/api/auth/signup',
        {
          headers,
          body: {
            ...login,
            delivery_address: '1 MG Road',
            city: 'Bengaluru',
            diet: 'veg',
            allergens: [],
          },
        },
      ],
      ['POST', '/api/auth/logout', { ...cookie, headers }],
      ['GET', '/api/auth/tokens', { ...cookie, headers }],
      ['GET', '/api/profile', { ...cookie, headers }],
      ['POST', '/api/chat', { ...cookie, headers, body: { message: 'hi' } }],
      [
        'POST',
        '/api/chat',
        {
          ...cookie,
          headers: { ...headers, accept: 'text/event-stream' },
          body: { message: 'hi' },
        },
      ],
      ['GET', '/api/chat/history', { ...cookie, headers }],
      ['GET', '/api/web/cart', { ...cookie, headers }],
      ['GET', '/api/web/orders', { ...cookie, headers }],
      ['POST', '/api/eval/token', { body: { diet: 'veg' } }],
    ] as const)
      answers.push({ path, r: await call(h, method, path, o) });
    for (const { path, r } of answers) {
      expect([r.status, r.json?.error?.code, r.headers.get('retry-after')], path).toEqual([
        503,
        'DB_BUSY',
        '2',
      ]);
      expect(r.text).not.toMatch(/ECONN|10\.0\.0\.9/);
    }
    expect(requests().map((l) => l.request_id)).toEqual(
      answers.map(({ r }) => r.headers.get('x-request-id')),
    );
    expect(h.logs.join()).not.toMatch(new RegExp(`10\\.0\\.0\\.9|${token}|${u.sid}|a@example`));
  });

  it('idle connections killed by the server: the app lives on and answers again', async () => {
    const token = await mint();
    await withTx(
      (tx) =>
        tx.query(
          'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()',
        ),
      { pool: h.pool },
    );
    await new Promise((r) => setTimeout(r, 200));
    expect((await call(h, 'GET', '/api/restaurants', { headers: bearer(token) })).status).toBe(200);
  });
});

describe('T19, T17 and T10', () => {
  it('REST never shows a hidden dish, takes no identity or address, and the path names the restaurant', async () => {
    const token = await mint({ diet: 'jain', allergens: ['dairy'] });
    const get = (path: string) => call(h, 'GET', path, { headers: bearer(token) });
    let seen = 0;
    for (const id of ['R001', 'R002', 'R003', dish.shop]) {
      const r = (await get(`/api/restaurants/${id}/menu`)).json;
      expect(r).toEqual(await tool(token, 'get_menu', { restaurant_id: id }));
      for (const d of r.dishes) {
        seen++;
        expect(d).toMatchObject({ eligible: true, jain_friendly: true });
        expect(d.allergens_present).not.toContain('dairy');
      }
    }
    const all = (await get('/api/restaurants?limit=20&open_only=false')).json;
    for (const d of all.restaurants.flatMap(
      (r: { matching_dishes: unknown[] }) => r.matching_dishes,
    )) {
      seen++;
      expect(d.eligible).toBe(true);
    }
    expect(seen).toBeGreaterThan(5);
    for (const key of [
      'user_id',
      'address',
      'delivery_address',
      'is_open',
      'city',
      'diet',
      'allergens',
      'lat',
      'USER_ID',
    ])
      for (const path of ['/api/restaurants', '/api/restaurants/R001/menu'])
        expect((await get(`${path}?${key}=1`)).status, `${path} ${key}`).toBe(400);
    const r = await get('/api/restaurants/R001/menu?restaurant_id=R002');
    if (r.status === 200) expect(r.json.restaurant.restaurant_id).toBe('R001');
  });

  it('spice_max bounds every dish shown, hidden ones too, and refuses what is no level', async () => {
    const token = await mint();
    for (const max of [0, 1, 3]) {
      const r = await tool(token, 'search_restaurants', {
        spice_max: max,
        include_ineligible: true,
        open_only: false,
        limit: 20,
      });
      const dishes = r.restaurants.flatMap(
        (x: { matching_dishes: unknown[] }) => x.matching_dishes,
      );
      for (const d of dishes) expect(d.spice_level).toBeLessThanOrEqual(max);
      if (max) expect(dishes.length).toBeGreaterThan(0);
    }
    expect(
      (await tool(token, 'search_restaurants', { spice_min: 4, spice_max: 2 })).restaurants ?? [],
    ).toEqual([]);
    for (const bad of [-1, 6, 1.5, '2', null])
      expect((await tool(token, 'search_restaurants', { spice_max: bad })).code).toBe('VALIDATION');
  });

  it('qty and restaurant_id get past no rule', async () => {
    const token = await mint({ budget: dish.price * 2 });
    const add = (o: object) => tool(token, 'add_to_cart', { dish_id: dish.id, ...o });
    for (const qty of [0, -1, 21, 1.5, '2', null])
      expect((await add({ qty })).code, String(qty)).toBe('VALIDATION');
    expect((await add({ qty: 20, quantity: 1 })).code).toBe('VALIDATION');
    expect((await add({ restaurant_id: 'R999', replace_cart: true })).code).toBe('VALIDATION');
    await add({ qty: 2, request_id: 'same-request' });
    await add({ qty: 2, request_id: 'same-request' });
    expect((await tool(token, 'view_cart')).cart.items).toMatchObject([{ quantity: 2 }]);
    expect((await add({ qty: 19 })).code).toBe('VALIDATION'); // 21 in all
    await add({ qty: 3, mode: 'set', restaurant_id: dish.shop });
    expect((await tool(token, 'preview_order')).code).toBe('BLOCKED_BY_CAP');

    const { rows } = await h.pool.query(
      `(SELECT d.id, r.id shop, 'RESTAURANT_CLOSED' code FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id
         WHERE NOT r.is_open AND NOT 'egg' = ANY(d.allergens_present) LIMIT 1)
       UNION ALL
       (SELECT d.id, r.id, 'ALLERGEN_BLOCKED' FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id
         WHERE r.is_open AND r.city = 'Bengaluru' AND 'egg' = ANY(d.allergens_present) LIMIT 1)`,
    );
    expect(rows).toHaveLength(2);
    const eggless = await mint({ allergens: ['egg'] });
    for (const d of rows)
      expect(
        (await tool(eggless, 'add_to_cart', { dish_id: d.id, restaurant_id: d.shop, qty: 1 })).code,
      ).toBe(d.code);
    expect((await tool(eggless, 'view_cart')).cart.items).toEqual([]);
  });
});
