/**
 * Independent acceptance check: a chat message that is sent again is safe. Written from the requirement, before opening the
 * author's tests. "Safe" is counted, not read from the reply: orders, cart lines, model requests, money charged, messages used and
 * stored rows. A dead server is played by killing the database connection of the running turn, and the repeat then goes to a second
 * app on the same database, as after a restart. `it.fails` marks something open that the lead must decide.
 */
import { serve } from '@hono/node-server';
import { latestCard, loadMessages } from '@twiggy/db';
import { createLlm } from '@twiggy/llm';
import { MockLanguageModelV4 } from 'ai/test';
import { createHash, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import pino from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.ts';
import { mintAgentToken } from '../../src/auth/store.ts';
import { call, harness, signup, stopServer, type Harness } from '../helpers.ts';

type Act = { tool: string; args: Record<string, unknown> } | string;
interface Ctx {
  user: string;
  /** tool results already received in this turn */
  step: number;
  id: string | undefined;
}
type Script = (c: Ctx) => Act | Promise<Act>;

let calls = 0; // model requests, ever
let seen = ''; // everything the model was sent, ever
let dish = '';
let dish2 = ''; // of the same restaurant
/** A plain agent that also tries to place whenever it is not asked for something else. */
const agent: Script = ({ user, step, id }) => {
  if (step > 0) return `Done: ${user}`;
  if (/^add/.test(user)) return { tool: 'add_to_cart', args: { dish_id: dish } };
  if (/total/.test(user)) return { tool: 'preview_order', args: {} };
  return { tool: 'place_order', args: { confirmation_id: id ?? 'none' } };
};
let script: Script = agent;

const mock = new MockLanguageModelV4({
  doGenerate: (async (p: { prompt: { role: string; content: unknown }[] }) => {
    calls++;
    const text = JSON.stringify(p.prompt);
    seen += text;
    const at = p.prompt.findLastIndex((m) => m.role === 'user');
    const user = (p.prompt[at]!.content as { text?: string }[]).map((x) => x.text ?? '').join('');
    const id = [...text.matchAll(/confirmation_id\\?":\\?"([^"\\]+)/g)].at(-1)?.[1];
    const step = p.prompt.slice(at + 1).filter((m) => m.role === 'tool').length;
    const act = await script({ user, step, id });
    const said = typeof act === 'string';
    return {
      content: [
        said
          ? { type: 'text', text: act }
          : {
              type: 'tool-call',
              toolCallId: `c${Math.random()}`,
              toolName: act.tool,
              input: JSON.stringify(act.args),
            },
      ],
      finishReason: said
        ? { unified: 'stop', raw: 'stop' }
        : { unified: 'tool-calls', raw: 'tool_calls' },
      usage: {
        inputTokens: { total: 1000, noCache: 1000, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: 500, text: 500, reasoning: undefined },
      },
      warnings: [],
    };
  }) as never,
});

let h: Harness;
let restarted: Harness; // another server process on the same database
let srv: ReturnType<typeof serve>;
let base = '';
let loseNext = false; // the next add_to_cart is carried out, and its answer is lost
beforeAll(async () => {
  const llm = createLlm({
    chain: [{ provider: 'sarvam-v2', model: 'sarvam-105b' }],
    maxOutputTokens: 4096,
    maxRetries: 0,
    model: () => mock,
  });
  const mcpFetch = (async (u: string | URL | Request, i?: RequestInit) => {
    const req = new Request(u, i);
    const adds = (await req.clone().text()).includes('"add_to_cart"');
    const res = await h.app.fetch(req);
    if (loseNext && adds) {
      loseNext = false;
      await res.text();
      throw new TypeError('connection lost');
    }
    return res;
  }) as typeof fetch;
  const env = { PER_USER_DAILY_MESSAGES: '1000', DAILY_LLM_BUDGET_INR: '100000' };
  h = await harness(env, undefined, { llm, mcpFetch });
  const logger = pino({ level: 'silent' });
  restarted = {
    ...h,
    app: createApp({ pool: h.pool, config: h.config, logger, llm, mcpFetch }),
  };
  srv = await new Promise((r) => {
    const s = serve({ fetch: h.app.fetch, port: 0, hostname: '127.0.0.1' }, () => r(s));
  });
  base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  const { rows } = await h.pool.query(
    `SELECT array_agg(d.id ORDER BY d.id) ids FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id
      WHERE r.is_open AND r.city = 'Bengaluru' AND d.price_inr BETWEEN 100 AND 400
      GROUP BY r.id HAVING count(*) > 1 ORDER BY r.id LIMIT 1`,
  );
  [dish, dish2] = rows[0].ids;
}, 300_000);
afterAll(async () => {
  srv?.close();
  (srv as unknown as { closeAllConnections?: () => void })?.closeAllConnections?.();
  await h?.stop();
  await stopServer();
});
beforeEach(() => {
  script = agent;
});

type U = Awaited<ReturnType<typeof signup>>;
type Body = Record<string, unknown>;
let n = 0;
const person = (): Promise<U> =>
  signup(h, { email: `retry${++n}@example.com`, diet: 'nonveg', allergens: [], budget_inr: 5000 });
const ORIGIN = { origin: 'https://app.example' };
const auth = (u: U) => ({ cookie: u.sid, csrf: u.csrf, headers: ORIGIN });
interface Answer {
  status: number;
  json: any; // eslint-disable-line @typescript-eslint/no-explicit-any
}
const post = async (u: U, body: Body, sse = false, x: Harness = h): Promise<Answer> => {
  const a = auth(u);
  if (!sse) return call(x, 'POST', '/api/chat', { ...a, body });
  const r = await call(x, 'POST', '/api/chat', {
    ...a,
    headers: { ...ORIGIN, accept: 'text/event-stream' },
    body,
  });
  if (r.json) return r; // refused before the stream began
  const last = /event: (done|failed)\ndata: (.*)/.exec(r.text)!;
  return { status: last[1] === 'done' ? 200 : 503, json: JSON.parse(last[2]!) };
};
const id = () => randomUUID();
const cart = async (u: U): Promise<Record<string, number>> =>
  Object.fromEntries(
    (
      await h.pool.query(
        `SELECT l.dish_id, l.qty FROM carts c JOIN cart_lines l ON l.cart_id = c.id
          WHERE c.user_id = $1 AND c.status = 'OPEN' ORDER BY 1`,
        [u.id],
      )
    ).rows.map((r) => [r.dish_id, r.qty]),
  );
/** The counter of messages a person used today is stored under a hash. */
const usedKey = (u: U) => createHash('sha256').update(`genie:user:${u.id}`).digest('hex');
/** Everything a repeat must leave alone. */
const state = async (u: U) => {
  const { rows } = await h.pool.query(
    `SELECT (SELECT count(*)::int FROM orders WHERE user_id = $1) AS orders,
            (SELECT count(*)::int FROM order_previews WHERE user_id = $1) AS previews,
            (SELECT count(*)::int FROM conversations WHERE user_id = $1) AS conversations,
            (SELECT count(*)::int FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.user_id = $1) AS messages,
            (SELECT count(*)::int FROM tool_audit WHERE user_id = $1) AS tool_calls,
            (SELECT coalesce(sum(hits), 0)::int FROM rate_limits WHERE key = $2) AS used,
            (SELECT coalesce(sum(hits), 0)::int FROM rate_limits WHERE key = 'genie:llm_spend_paise') AS paise`,
    [u.id, usedKey(u)],
  );
  return { ...rows[0], calls, cart: await cart(u) } as Record<string, unknown>;
};
const isClear = (b: Body) => 'cart' in b || /^clear/.test(String(b.message));
/** Runs a message once, then repeats it over both paths and on the restarted server: same answer, and nothing else happens. */
const once = async (u: U, body: Body, sse: boolean) => {
  const b = { ...body, client_message_id: id() };
  const before = await state(u);
  const first = await post(u, b, sse);
  expect(first.status, JSON.stringify(first.json)).toBe(200);
  const after = await state(u);
  if (!isClear(body)) expect(Number(after.used)).toBe(Number(before.used) + 1); // the snapshot is not blind
  for (const [s, x] of [
    [false, h],
    [true, h],
    [sse, restarted],
  ] as const) {
    const again = await post(u, b, s, x);
    expect(again.status).toBe(200);
    expect(again.json).toEqual(first.json);
    expect(await state(u), JSON.stringify(body)).toEqual(after);
  }
  return first.json;
};
const toPreview = async (u: U) => {
  const a = await post(u, { message: 'add one' });
  const conversation_id = a.json.conversation_id as string;
  const p = await post(u, { message: 'total?', conversation_id });
  expect(p.json.card).toMatchObject({ kind: 'preview' });
  return { conversation_id, preview_id: p.json.card.preview_id as string };
};

describe.each([
  ['JSON', false],
  ['SSE', true],
] as const)('a finished message sent again over %s', (_, sse) => {
  it('first message, preview, yes, click, Clear cart, Remove, and a question from the server', async () => {
    const u = await person();
    const { conversation_id } = await once(u, { message: 'add one' }, sse);
    expect(await cart(u)).toEqual({ [dish]: 1 });
    const p = await once(u, { message: 'total?', conversation_id }, sse);
    const yes = { message: 'yes', conversation_id, preview_id: p.card.preview_id };
    expect((await once(u, yes, sse)).order).toBeTruthy();
    expect(await state(u)).toMatchObject({ orders: 1 });

    await once(u, { message: 'add one', conversation_id }, sse);
    const p2 = await once(u, { message: 'total?', conversation_id }, sse);
    const click = { approve: true, conversation_id, preview_id: p2.card.preview_id };
    expect((await once(u, click, sse)).order).toBeTruthy();
    expect(await state(u)).toMatchObject({ orders: 2 });

    await once(u, { message: 'add one', conversation_id }, sse);
    await once(u, { message: 'clear my cart', conversation_id }, sse);
    expect(await cart(u)).toEqual({});
    await once(u, { message: 'add one', conversation_id }, sse);
    await once(u, { cart: { dish_id: dish, beneficiary: 'self' }, conversation_id }, sse);
    expect(await cart(u)).toEqual({});
    await once(u, { message: 'keep it around 200 rupees', conversation_id }, sse);
    expect(await state(u)).toMatchObject({ orders: 2 });
  });

  it('a repeated Clear cart does not empty what was added since', async () => {
    const u = await person();
    const { conversation_id } = (await post(u, { message: 'add one' })).json;
    const clear = { cart: 'clear', conversation_id, client_message_id: id() };
    await post(u, clear, sse);
    await post(u, { message: 'add one', conversation_id });
    await post(u, clear, sse);
    expect(await cart(u)).toEqual({ [dish]: 1 });
  });

  it('the connection is cut in the middle: the turn ends once, and the repeat gets its answer', async () => {
    for (const what of ['add', 'yes'] as const) {
      const u = await person();
      const p = what === 'yes' ? await toPreview(u) : {};
      const body = { message: what === 'yes' ? 'yes' : 'add one', ...p, client_message_id: id() };
      let reached!: () => void;
      let go!: () => void;
      const mid = new Promise<void>((r) => (reached = r));
      const gate = new Promise<void>((r) => (go = r));
      script = async (c) => {
        if (c.step === 1) {
          reached(); // the tool has run
          await gate;
        }
        return agent(c);
      };
      const cut = new AbortController();
      const lost = fetch(`${base}/api/chat`, {
        method: 'POST',
        signal: cut.signal,
        headers: {
          ...ORIGIN,
          'content-type': 'application/json',
          cookie: `tg_session=${u.sid}`,
          'x-csrf-token': u.csrf,
          ...(sse ? { accept: 'text/event-stream' } : {}),
        },
        body: JSON.stringify(body),
      }).then((r) => r.text());
      await mid;
      cut.abort();
      await expect(lost).rejects.toThrow();
      const before = calls;
      const again = post(u, body, sse); // sent while the first is still running
      await new Promise((r) => setTimeout(r, 150));
      go();
      const r = await again;
      expect(r).toMatchObject({ status: 200, json: { reply: `Done: ${body.message}` } });
      expect(calls).toBe(before); // the one gated request had already been made
      expect(await state(u)).toMatchObject(
        what === 'yes' ? { orders: 1 } : { orders: 0, conversations: 1, cart: { [dish]: 1 } },
      );
    }
  });
});

describe('the same message many times at once', () => {
  it.each([
    ['one server', () => [h]],
    ['two servers', () => [h, restarted]],
  ] as const)('runs once on %s', async (_, servers) => {
    const xs = servers();
    const all = (u: U, body: Body) =>
      Promise.all(
        Array.from({ length: 16 }, (_, i) => post(u, body, i % 4 === 3, xs[i % xs.length])),
      );
    const u = await person();
    let c = calls;
    const added = await all(u, { message: 'add one', client_message_id: id() });
    for (const r of added) expect(r).toMatchObject({ status: 200, json: added[0]!.json });
    expect(calls - c).toBe(2); // the tool call and the closing sentence
    expect(await state(u)).toMatchObject({ conversations: 1, cart: { [dish]: 1 } });

    const conversation_id = added[0]!.json.conversation_id;
    const p = await post(u, { message: 'total?', conversation_id });
    c = calls;
    const { preview_id } = p.json.card;
    const placed = await all(u, {
      approve: true,
      conversation_id,
      preview_id,
      client_message_id: id(),
    });
    for (const r of placed) expect(r).toMatchObject({ status: 200, json: placed[0]!.json });
    expect(placed[0]!.json.order).toBeTruthy();
    expect(calls - c).toBe(2);
    expect(await state(u)).toMatchObject({ orders: 1 });
  });
});

describe('one id, one request, one person', () => {
  it('the same id with another body is refused and does nothing, also while the first is running', async () => {
    const u = await person();
    const client_message_id = id();
    const { json } = await post(u, { message: 'add one', client_message_id });
    const after = await state(u);
    for (const body of [
      { message: 'add two' },
      { message: 'add one', conversation_id: json.conversation_id },
      { message: 'add one', preview_id: null },
      { message: 'add one', approve: true },
      { approve: true },
      { cart: 'clear' },
    ])
      for (const sse of [false, true]) {
        const r = await post(u, { ...body, client_message_id }, sse);
        expect(r.status, JSON.stringify(body)).toBe(409);
        expect(JSON.stringify(r.json)).not.toContain('Done:');
        expect(await state(u)).toEqual(after);
      }
    const both = { client_message_id: id(), conversation_id: json.conversation_id };
    const rs = await Promise.all([
      post(u, { ...both, message: 'add one' }),
      post(u, { ...both, message: 'add one more' }),
    ]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await cart(u)).toEqual({ [dish]: 2 });
  });

  it("another person's id learns nothing and is an ordinary new message", async () => {
    const a = await person();
    const client_message_id = id();
    script = (c) => (c.step ? 'the secret of A' : agent(c));
    const mine = await post(a, { message: 'add one', client_message_id });
    const b = await person();
    const about = `/api/chat/history?client_message_id=${client_message_id}`;
    const nothing = await call(h, 'GET', about, auth(b));
    expect(nothing.json).toMatchObject({
      turn_finished: false,
      conversation_id: null,
      messages: [],
    });
    const unknown = await call(h, 'GET', `/api/chat/history?client_message_id=${id()}`, auth(b));
    expect(nothing.text).toBe(unknown.text);
    script = agent;
    for (const body of [{ message: 'add one' }, { message: 'something else' }]) {
      const other = await person();
      const r = await post(other, { ...body, client_message_id });
      expect(r.status).toBe(200); // not "already used"
      expect(JSON.stringify(r.json)).not.toContain('secret of A');
      expect(r.json.conversation_id).not.toBe(mine.json.conversation_id);
    }
    expect((await call(h, 'GET', about, auth(a))).json).toMatchObject({
      turn_finished: true,
      conversation_id: mine.json.conversation_id,
    });
  });

  it('an id that is not a UUID is a 400', async () => {
    const u = await person();
    for (const client_message_id of ['', 'x', 1, null, `${id()}x`])
      expect((await post(u, { message: 'add one', client_message_id })).status).toBe(400);
    expect(await state(u)).toMatchObject({ conversations: 0, cart: {} });
  });
});

describe('the row that says a turn is finished', () => {
  it('is no card, never reaches the model, and never shows in the chat', async () => {
    const u = await person();
    seen = '';
    const key = id();
    const added = await post(u, { message: 'add one', client_message_id: key });
    const conversation_id = added.json.conversation_id as string;
    const key2 = id();
    const p = await post(u, { message: 'total?', conversation_id, client_message_id: key2 });
    // it is there, it is the newest row, and it holds a copy of the card
    const { rows } = await h.pool.query(
      'SELECT content FROM messages WHERE conversation_id = $1 ORDER BY id DESC LIMIT 1',
      [conversation_id],
    );
    expect(JSON.stringify(rows[0].content)).toContain(key2);
    expect(JSON.stringify(rows[0].content)).toContain(p.json.card.preview_id);
    expect(JSON.stringify(rows[0].content)).not.toContain('tgc_');

    // 1. latestCard is the real card, whatever comes after it
    const card = await latestCard(h.pool, conversation_id);
    expect(card).toMatchObject({ kind: 'preview', preview_id: p.json.card.preview_id });
    // 70 more such rows, more than the 60 the model is given: they take nobody's place
    await h.pool.query(
      `INSERT INTO messages (conversation_id, role, content)
       SELECT $1, 'assistant', $2::jsonb FROM generate_series(1, 70)`,
      [conversation_id, JSON.stringify({ ...rows[0].content, client_message_id: id() })],
    );
    expect(await latestCard(h.pool, conversation_id)).toEqual(card);
    const kept = await loadMessages(h.pool, conversation_id);
    expect(kept.filter((m) => m.role === 'user').map((m) => m.content)).toEqual([
      'add one',
      'total?',
    ]);

    // 3. the chat, before and after a reload
    const history = await call(
      h,
      'GET',
      `/api/chat/history?conversation_id=${conversation_id}`,
      auth(u),
    );
    expect(history.json.live_preview).toBe(p.json.card.preview_id);
    expect(history.json.messages.filter((m: { role: string }) => m.role === 'card')).toHaveLength(
      1,
    );
    const asked = await call(h, 'GET', `/api/chat/history?client_message_id=${key2}`, auth(u));
    expect(asked.json.messages).toEqual(history.json.messages);

    // a yes still finds the card, and only one order comes of it
    const yes = await post(u, { message: 'yes', conversation_id, client_message_id: id() });
    expect(yes.json.order).toBeTruthy();

    // 2. the model saw the conversation, and nothing of these rows
    expect(seen).toContain('total?');
    for (const text of [seen, history.text, asked.text])
      for (const trace of [key, key2, 'client_message_id', 'body_sha256', '"turn"'])
        expect(text).not.toContain(trace);
  });
});

describe('a turn that did not finish', () => {
  const unpriced = 100; // GENIE_UNPRICED_TURN_INR, in paise: the cost of a failed turn is not known (A59, A79)
  it.each([false, true])(
    'a model that fails at once: the message can be sent again (SSE %s)',
    async (sse) => {
      const u = await person();
      const p = await toPreview(u);
      const body = { message: 'yes', ...p, client_message_id: id() };
      script = () => {
        throw new Error('down');
      };
      const s0 = await state(u);
      expect((await post(u, body, sse)).status).toBe(503);
      const s1 = await state(u);
      expect(s1).toMatchObject({ orders: 0, cart: { [dish]: 1 } });
      expect(Number(s1.used) - Number(s0.used)).toBe(1);
      expect(Number(s1.paise) - Number(s0.paise)).toBe(unpriced);
      const about = `/api/chat/history?client_message_id=${body.client_message_id}`;
      expect((await call(h, 'GET', about, auth(u))).json.turn_finished).toBe(false);
      script = agent;
      const r = await post(u, body, sse);
      expect(r).toMatchObject({ status: 200 });
      expect(r.json.order).toBeTruthy();
      const s2 = await state(u);
      expect(s2).toMatchObject({ orders: 1 });
      expect(Number(s2.used) - Number(s1.used)).toBe(1);
      expect((await post(u, body, sse)).json).toEqual(r.json);
      expect(await state(u)).toEqual(s2);
      expect((await call(h, 'GET', about, auth(u))).json.turn_finished).toBe(true);
    },
  );

  it('a model that fails after a tool ran: the answer says so, and the repeat gets the same one', async () => {
    const u = await person();
    script = (c) => {
      if (c.step) throw new Error('down');
      return agent(c);
    };
    const body = { message: 'add one', client_message_id: id() };
    const r = await post(u, body);
    expect(r).toMatchObject({ status: 200, json: { interrupted: true } });
    script = agent;
    expect((await post(u, body)).json).toEqual(r.json);
    expect(await cart(u)).toEqual({ [dish]: 1 });
  });

  it('the answer of a tool is lost and the model asks again in the same turn: added once', async () => {
    const u = await person();
    loseNext = true;
    script = (c) => (c.step < 2 ? { tool: 'add_to_cart', args: { dish_id: dish } } : 'Done.');
    expect((await post(u, { message: 'add one', client_message_id: id() })).status).toBe(200);
    expect(loseNext).toBe(false);
    expect(await cart(u)).toEqual({ [dish]: 1 });
  });

  it('a person out of messages can still get an answer that was already given, and no new one', async () => {
    const u = await person();
    const body = { message: 'add one', client_message_id: id() };
    const r = await post(u, body);
    await h.pool.query(`UPDATE rate_limits SET hits = 100000 WHERE key = $1`, [usedKey(u)]);
    expect((await post(u, body)).json).toEqual(r.json);
    expect((await post(u, { ...body, client_message_id: id() })).status).toBe(429);
    expect(await cart(u)).toEqual({ [dish]: 1 });
  });
});

describe('the server dies in the middle of a turn', () => {
  /** After the tools of `first` ran, the turn's database connection is killed; the same message then goes to a new server. */
  const die = async (
    u: U,
    body: Body,
    first: Script,
    second: Script,
    between?: () => Promise<unknown>,
  ) => {
    const steps = { killed: false };
    script = async (c) => {
      const act = await first(c);
      if (typeof act === 'string' && !steps.killed) {
        steps.killed = true;
        await h.pool.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
            WHERE datname = current_database() AND state = 'idle in transaction'`,
        );
      }
      return act;
    };
    const lost = await post(u, body);
    expect(steps.killed).toBe(true);
    expect(lost.status).toBeGreaterThanOrEqual(500);
    await between?.();
    script = second;
    return post(u, body, false, restarted);
  };
  const add =
    (...ds: string[]): Script =>
    (c) =>
      ds[c.step] ? { tool: 'add_to_cart', args: { dish_id: ds[c.step]! } } : 'Added.';

  it('the model makes the same choice again: nothing is added twice', async () => {
    for (const [ds, want] of [
      [[dish], { [dish]: 1 }],
      [[dish, dish], { [dish]: 2 }], // two equal calls in one turn are two
      [[dish, dish2], { [dish]: 1, [dish2]: 1 }],
    ] as const) {
      const u = await person();
      const r = await die(u, { message: 'add', client_message_id: id() }, add(...ds), add(...ds));
      expect(r.status).toBe(200);
      expect(await cart(u)).toEqual(want);
      expect(await state(u)).toMatchObject({ conversations: 1 });
    }
  });

  it('it died after the order was placed: the repeated yes places no second one', async () => {
    const u = await person();
    const p = await toPreview(u);
    const r = await die(u, { message: 'yes', ...p, client_message_id: id() }, agent, agent);
    expect(r.status).toBe(200);
    expect(await state(u)).toMatchObject({ orders: 1, cart: {} });
    expect(r.json.order).toBeNull(); // the chat has no order card for it; the order is in the order list
  });

  // ── known limits: what happens today, so that the documents can say exactly this ──
  it('LIMIT: the model picks another dish the second time: both are in the cart, nothing is ordered', async () => {
    const u = await person();
    const r = await die(u, { message: 'add', client_message_id: id() }, add(dish), add(dish2));
    expect(await cart(u)).toEqual({ [dish]: 1, [dish2]: 1 });
    expect(await state(u)).toMatchObject({ orders: 0 });
    // the preview, and so the person, sees both before anything can be ordered
    script = agent;
    const { conversation_id } = r.json;
    const p = await post(u, { message: 'total?', conversation_id });
    expect(p.json.card.items).toHaveLength(2);
  });
  it('LIMIT: the same dish with another quantity counts as another call: both apply', async () => {
    const u = await person();
    const two: Script = (c) =>
      c.step ? 'Added.' : { tool: 'add_to_cart', args: { dish_id: dish, quantity: 2 } };
    await die(u, { message: 'add', client_message_id: id() }, add(dish), two);
    expect(await cart(u)).toEqual({ [dish]: 3 });
  });
  it('LIMIT: sent again after more than five minutes, the same choice is added twice', async () => {
    const u = await person();
    const later = () =>
      h.pool.query(`UPDATE cart_requests SET created_at = created_at - interval '6 minutes'`);
    await die(u, { message: 'add', client_message_id: id() }, add(dish), add(dish), later);
    expect(await cart(u)).toEqual({ [dish]: 2 });
  });
});

describe('eta_basis', () => {
  const direct = async (u: U, name: string, args: Body) => {
    const { token } = await mintAgentToken(h.pool, u.id, 60);
    const r = await call(h, 'POST', '/mcp', {
      headers: { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream' },
      body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    });
    expect(r.status).toBe(200);
    return r.text;
  };
  it('search and menu: gone for the model, still there on /mcp', async () => {
    const u = await person();
    const restaurant_id = (
      await h.pool.query('SELECT restaurant_id r FROM dishes WHERE id = $1', [dish])
    ).rows[0].r as string;
    for (const [tool, args] of [
      ['search_restaurants', {}],
      ['get_menu', { restaurant_id }],
    ] as const) {
      seen = '';
      script = (c) => (c.step ? 'Here.' : { tool, args });
      const r = await post(u, { message: 'show me' });
      await post(u, { message: 'and again', conversation_id: r.json.conversation_id }); // from the history too
      expect(seen).toContain('eta_minutes');
      expect(seen).toContain('allergens_present');
      expect(seen, tool).not.toContain('eta_basis');
      expect(await direct(u, tool, args), tool).toContain('eta_basis');
    }
  });
  // OPEN: only search and menu were changed; the preview still gives its one eta_basis to the model.
  it.fails('preview: gone for the model too', async () => {
    const u = await person();
    seen = '';
    await toPreview(u);
    expect(seen).toContain('confirmation_id');
    expect(seen).not.toContain('eta_basis');
  });
});
