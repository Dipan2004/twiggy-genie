/**
 * T13: sending the same chat message again (the page's Retry) is safe. Real PostgreSQL, the real app and /mcp; only the model
 * is scripted. A crash is real too: the database session that holds the turn is killed after the tool has run.
 */
import { createHash, randomUUID } from 'node:crypto';
import { latestCard, loadMessages } from '@twiggy/db';
import { createLlm } from '@twiggy/llm';
import { MockLanguageModelV4 } from 'ai/test';
import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { limitQuestion } from '../src/genie/intent.ts';
import { call, harness, stopServer, type Harness } from './helpers.ts';

type Act = { tool: string; args: Record<string, unknown> } | { text: string } | { fail: true };
interface Ctx {
  step: number;
  confirmation: string | null;
  seen: string;
}
let script: (c: Ctx) => Act | Act[] | Promise<Act | Act[]> = () => ({ text: 'ok' });
let ran = 0; // model requests
const model = new MockLanguageModelV4({
  doGenerate: (async (p: { prompt: { role: string }[] }) => {
    ran++;
    const seen = JSON.stringify(p.prompt);
    const step = p.prompt
      .slice(p.prompt.map((m) => m.role).lastIndexOf('user'))
      .filter((m) => m.role === 'tool').length;
    const confirmation =
      [...seen.matchAll(/confirmation_id\\?":\\?"([^"\\]+)/g)].at(-1)?.[1] ?? null;
    const acts = [await script({ step, confirmation, seen })].flat();
    if (acts.some((a) => 'fail' in a)) throw new Error('model down');
    const tools = acts.some((a) => 'tool' in a);
    return {
      content: acts.map((a) =>
        'tool' in a
          ? {
              type: 'tool-call',
              toolCallId: `c${Math.random()}`,
              toolName: a.tool,
              input: JSON.stringify(a.args),
            }
          : { type: 'text', text: 'text' in a ? a.text : '' },
      ),
      finishReason: tools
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
const llm = createLlm({
  chain: [{ provider: 'sarvam-v2', model: 'sarvam-105b' }],
  maxOutputTokens: 4096,
  maxRetries: 0,
  model: () => model,
});

let h: Harness; // two turns at once
let dish: string;
let other: string; // another dish of the same restaurant
beforeAll(async () => {
  h = await harness({ GENIE_MAX_CONCURRENT_TURNS: '2' }, undefined, { llm });
  const { rows } = await h.pool.query(
    `SELECT min(d.id) AS a, max(d.id) AS b FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id
     WHERE r.is_open AND r.city = 'Bengaluru' AND d.price_inr BETWEEN 100 AND 300
     GROUP BY r.id HAVING count(*) > 1 ORDER BY 1 LIMIT 1`,
  );
  dish = rows[0].a;
  other = rows[0].b;
}, 300_000);
afterAll(async () => {
  await h?.stop();
  await stopServer();
});

let n = 0;
interface U {
  id: string;
  sid: string;
  csrf: string;
}
const person = async (): Promise<U> => {
  const r = await call(h, 'POST', '/api/auth/signup', {
    body: {
      email: `retry${++n}@example.com`,
      password: 'correct horse battery',
      delivery_address: '12 MG Road, Indiranagar',
      city: 'Bengaluru',
      diet: 'nonveg',
      allergens: [],
      budget_inr: 5000,
    },
  });
  expect(r.status, r.text).toBe(201);
  return {
    id: r.json.user.id,
    sid: r.headers.get('set-cookie')!.match(/tg_session=([^;]*)/)![1]!,
    csrf: r.json.csrf_token,
  };
};
const ORIGIN = { origin: 'https://app.example' };
const post = (u: U, body: Record<string, unknown>, x: Harness = h) =>
  call(x, 'POST', '/api/chat', { cookie: u.sid, csrf: u.csrf, headers: ORIGIN, body });
const history = async (u: U, query = '') =>
  (await call(h, 'GET', `/api/chat/history${query}`, { cookie: u.sid, headers: ORIGIN })).json;
const count = async (sql: string, args: unknown[]) =>
  (await h.pool.query(`SELECT count(*)::int AS n FROM ${sql}`, args)).rows[0].n as number;
const orders = (u: U) => count('orders WHERE user_id = $1', [u.id]);
const conversations = (u: U) => count('conversations WHERE user_id = $1', [u.id]);
const cart = async (u: U) =>
  Object.fromEntries(
    (
      await h.pool.query(
        `SELECT l.dish_id, l.qty FROM cart_lines l JOIN carts c ON c.id = l.cart_id
         WHERE c.user_id = $1 AND c.status = 'OPEN'`,
        [u.id],
      )
    ).rows.map((r) => [r.dish_id, r.qty]),
  );
const charged = async (u: U) =>
  (
    await h.pool.query(
      `SELECT (SELECT coalesce(sum(hits), 0)::int FROM rate_limits WHERE key = $1) AS messages,
              (SELECT coalesce(sum(hits), 0)::int FROM rate_limits WHERE key = 'genie:llm_spend_paise') AS paise`,
      [createHash('sha256').update(`genie:user:${u.id}`).digest('hex')],
    )
  ).rows[0];
const until = async (f: () => boolean) => {
  while (!f()) await new Promise((r) => setTimeout(r, 10));
};
const gate = () => {
  let open!: () => void;
  const wait = new Promise<void>((r) => (open = r));
  return { open, wait };
};

const talk = (): Act => ({ text: 'All right.' });
const add =
  (dish_id: string, args: Record<string, unknown> = {}) =>
  (c: Ctx): Act =>
    c.step === 0 ? { tool: 'add_to_cart', args: { dish_id, ...args } } : { text: 'Added.' };
const place = (c: Ctx): Act =>
  c.step === 0
    ? { tool: 'place_order', args: { confirmation_id: c.confirmation } }
    : { text: 'Placed.' };
/** `act`, and then the server dies: the session that holds the turn is killed before the turn is saved */
const thenDie =
  (act: (c: Ctx) => Act | Act[], after = 1) =>
  async (c: Ctx): Promise<Act | Act[]> => {
    if (c.step >= after)
      await h.pool.query(
        `SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory' AND granted
           AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
      );
    return act(c);
  };
const preview = async (u: U) => {
  script = (c) =>
    c.step === 0
      ? { tool: 'add_to_cart', args: { dish_id: dish } }
      : c.step === 1
        ? { tool: 'preview_order', args: {} }
        : { text: 'Here is the preview. Shall I place it?' };
  const id = randomUUID();
  const r = await post(u, { message: 'show me the total', client_message_id: id });
  expect(r.json.card, r.text).toBeTruthy();
  return { id, conv: r.json.conversation_id as string, card: r.json.card };
};

describe('a finished turn is never run twice', () => {
  it('the same message again returns the saved reply: no model, no message allowance, no spending, one conversation', async () => {
    const u = await person();
    script = add(dish);
    const body = { message: 'add a dosa', client_message_id: randomUUID() };
    const first = await post(u, body);
    expect(first.status, first.text).toBe(200);
    const [models, bill] = [ran, await charged(u)];
    const again = await post(u, body);
    expect(again.status).toBe(200);
    expect(again.json).toEqual(first.json);
    expect(ran).toBe(models);
    expect(bill.messages).toBe(1);
    expect(await charged(u)).toEqual(bill);
    expect(await cart(u)).toEqual({ [dish]: 1 });
    expect(await conversations(u)).toBe(1);
  });

  it('the connection drops in the middle of a streamed turn: the retry gets the reply, and the quantity is 1', async () => {
    const u = await person();
    const g = gate();
    script = async (c) => {
      if (c.step === 1) await g.wait;
      return add(dish)(c);
    };
    const body = { message: 'add a dosa', client_message_id: randomUUID() };
    const send = (signal?: AbortSignal) =>
      h.app.request('/api/chat', {
        method: 'POST',
        headers: {
          ...ORIGIN,
          'content-type': 'application/json',
          accept: 'text/event-stream',
          cookie: `tg_session=${u.sid}`,
          'x-csrf-token': u.csrf,
        },
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      });
    const line = new AbortController();
    const reader = (await send(line.signal)).body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('add_to_cart');
    line.abort();
    await reader.cancel();
    const retry = send();
    g.open();
    const text = await (await retry).text();
    expect(text).toMatch(/^event: done\ndata: /);
    expect(text).toContain('"reply":"Added."');
    expect(await cart(u)).toEqual({ [dish]: 1 });
    expect(await conversations(u)).toBe(1);
  });

  it('retries of a FIRST message (no conversation yet) while it still runs wait for it, and take no turn slot', async () => {
    const u = await person();
    const v = await person();
    const g = gate();
    let started = false;
    script = async (c) => {
      if (c.seen.includes('hello')) return talk();
      started = true;
      await g.wait;
      return add(dish)(c);
    };
    const body = { message: 'add a dosa', client_message_id: randomUUID() };
    const first = post(u, body);
    await until(() => started);
    const retries = [1, 2, 3, 4, 5].map(() => post(u, body));
    await new Promise((r) => setTimeout(r, 300));
    // two slots in all: the running turn has one, so this works only if the waiting retries hold none
    expect((await post(v, { message: 'hello' })).status).toBe(200);
    g.open();
    const a = await first;
    expect(a.status).toBe(200);
    for (const r of await Promise.all(retries)) expect(r.json).toEqual(a.json);
    expect(await cart(u)).toEqual({ [dish]: 1 });
    expect(await conversations(u)).toBe(1);
    expect((await charged(u)).messages).toBe(1);
  });

  it('another server process: the database lock makes the retry wait there too', async () => {
    const u = await person();
    const second = {
      ...h,
      app: createApp({
        pool: h.pool,
        config: h.config,
        logger: pino({ level: 'silent' }),
        llm,
        mcpFetch: ((i: string, o?: RequestInit) => h.app.fetch(new Request(i, o))) as typeof fetch,
      }),
    };
    const g = gate();
    let started = false;
    script = async (c) => {
      started = true;
      await g.wait;
      return add(dish)(c);
    };
    const body = { message: 'add a dosa', client_message_id: randomUUID() };
    const first = post(u, body);
    await until(() => started);
    const retry = post(u, body, second);
    await new Promise((r) => setTimeout(r, 300));
    g.open();
    expect((await retry).json).toEqual((await first).json);
    expect(await cart(u)).toEqual({ [dish]: 1 });
    expect(await conversations(u)).toBe(1);
  });

  it('a retried "yes", and a retried Approve click, that placed the order return the saved reply: one order', async () => {
    for (const how of ['yes', 'click']) {
      const u = await person();
      const p = await preview(u);
      script = place;
      const body = {
        conversation_id: p.conv,
        client_message_id: randomUUID(),
        ...(how === 'yes' ? { message: 'yes' } : { approve: true, preview_id: p.card.preview_id }),
      };
      const first = await post(u, body);
      expect(first.json.order, first.text).toBeTruthy();
      expect((await post(u, body)).json).toEqual(first.json);
      expect(await orders(u)).toBe(1);
    }
  });

  it('a retried "Clear cart" does not clear what was added since', async () => {
    const u = await person();
    const clear = { cart: 'clear', client_message_id: randomUUID() };
    const first = await post(u, clear);
    expect(first.status).toBe(200);
    script = add(dish);
    await post(u, { message: 'add a dosa', client_message_id: randomUUID() });
    expect((await post(u, clear)).json).toEqual(first.json);
    expect(await cart(u)).toEqual({ [dish]: 1 });
  });
});

describe('what is not a repeat', () => {
  it('the same id with another body is refused (409), and changes nothing', async () => {
    const u = await person();
    script = add(dish);
    const client_message_id = randomUUID();
    await post(u, { message: 'add a dosa', client_message_id });
    const models = ran;
    const r = await post(u, { message: 'add two dosas', client_message_id });
    expect(r).toMatchObject({ status: 409, json: { error: { code: 'MESSAGE_ID_REUSED' } } });
    expect(ran).toBe(models);
    expect(await cart(u)).toEqual({ [dish]: 1 });
    expect((await post(u, { message: 'hi', client_message_id: 'x' })).status).toBe(400);
  });

  it("another user with the same id gets nothing of the first user's", async () => {
    const [u, v] = [await person(), await person()];
    const body = { message: 'add a dosa', client_message_id: randomUUID() };
    script = add(dish);
    const mine = await post(u, body);
    script = talk;
    const theirs = await post(v, body);
    expect(theirs.json).toMatchObject({ reply: 'All right.', trace: [] });
    expect(theirs.json.conversation_id).not.toBe(mine.json.conversation_id);
    expect(await cart(v)).toEqual({});
    const stranger = await person();
    expect(await history(stranger, `?client_message_id=${body.client_message_id}`)).toMatchObject({
      conversation_id: null,
      turn_finished: false,
      messages: [],
    });
  });

  it('a failed turn (503) is not finished: the same message can be sent again and then runs', async () => {
    const u = await person();
    const body = { message: 'add a dosa', client_message_id: randomUUID() };
    script = () => ({ fail: true });
    expect((await post(u, body)).status).toBe(503);
    expect(await history(u, `?client_message_id=${body.client_message_id}`)).toMatchObject({
      turn_finished: false,
    });
    script = add(dish);
    expect((await post(u, body)).json.reply).toBe('Added.');
    expect(await cart(u)).toEqual({ [dish]: 1 });
  });

  it('two messages with ids of their own, or with none, are two requests', async () => {
    const u = await person();
    script = add(dish);
    for (const id of [randomUUID(), randomUUID(), undefined, undefined])
      await post(u, { message: 'add a dosa', ...(id && { client_message_id: id }) });
    expect(await cart(u)).toEqual({ [dish]: 4 });
  });
});

describe('the server dies after a tool ran and before the turn was saved', () => {
  it('the retry with the same model choice changes the cart once, however the arguments are spelled', async () => {
    const u = await person();
    const body = { message: 'add a dosa', client_message_id: randomUUID() };
    script = thenDie(add(dish));
    expect((await post(u, body)).status).toBe(503); // T14: a lost database connection
    expect(await cart(u)).toEqual({ [dish]: 1 }); // the tool's own transaction stands
    expect(await conversations(u)).toBe(0); // the turn is gone, and leaves no empty conversation behind
    script = add(dish, { quantity: 1, mode: 'increment' }); // the defaults, written out
    const r = await post(u, body);
    expect(r.json, r.text).toMatchObject({ reply: 'Added.', trace: [{ ok: true }] });
    expect(await cart(u)).toEqual({ [dish]: 1 });
  });

  it('two equal calls in one turn are two dishes, and still two after the retry', async () => {
    const u = await person();
    const body = { message: 'two dosas, one by one', client_message_id: randomUUID() };
    const one: Act = { tool: 'add_to_cart', args: { dish_id: dish } };
    const both = (c: Ctx) => (c.step === 0 ? [one, one] : { text: 'Added.' });
    script = thenDie(both);
    expect((await post(u, body)).status).toBe(503); // T14: a lost database connection
    expect(await cart(u)).toEqual({ [dish]: 2 });
    script = both;
    expect((await post(u, body)).status).toBe(200);
    expect(await cart(u)).toEqual({ [dish]: 2 });
  });

  it('a call that was refused first and worked later in the turn is not added again', async () => {
    const u = await person();
    const far = (
      await h.pool.query(
        `SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id
         WHERE r.is_open AND r.city = 'Bengaluru' AND r.id <> (SELECT restaurant_id FROM dishes WHERE id = $1)
         ORDER BY d.id LIMIT 1`,
        [dish],
      )
    ).rows[0].id as string;
    script = add(far);
    await post(u, { message: 'add that' });
    const steps: Act[] = [
      { tool: 'add_to_cart', args: { dish_id: dish } }, // CROSS_RESTAURANT
      { tool: 'add_to_cart', args: { dish_id: far, mode: 'remove' } },
      { tool: 'add_to_cart', args: { dish_id: dish } },
      { text: 'Added.' },
    ];
    // like a real model it goes on to the second step only if the first was refused
    const swap = (c: Ctx) =>
      c.step === 1 && !c.seen.includes('CROSS_RESTAURANT') ? steps[3]! : steps[c.step]!;
    const body = { message: 'a dosa instead', client_message_id: randomUUID() };
    script = thenDie(swap, 3);
    expect((await post(u, body)).status).toBe(503); // T14: a lost database connection
    expect(await cart(u)).toEqual({ [dish]: 1 });
    script = swap;
    const r = await post(u, body);
    expect(r.json.trace, r.text).toHaveLength(1);
    expect(await cart(u)).toEqual({ [dish]: 1 });
  });

  it('a "yes" whose order was placed but not saved: the retry places no second order', async () => {
    const u = await person();
    const p = await preview(u);
    const body = { conversation_id: p.conv, message: 'yes', client_message_id: randomUUID() };
    script = thenDie(place);
    expect((await post(u, body)).status).toBe(503); // T14: a lost database connection
    expect(await orders(u)).toBe(1);
    script = place;
    expect((await post(u, body)).json).toMatchObject({ order: null, trace: [{ refused: true }] });
    expect(await orders(u)).toBe(1);
  });

  // A KNOWN LIMIT, not a wish: nothing ties the first choice to the second, so the cart holds both dishes. Nothing is ordered
  // without a preview that lists them and a yes to it.
  it('LIMIT: if the model picks a DIFFERENT dish on the retry, the cart holds both', async () => {
    const u = await person();
    const body = { message: 'add something nice', client_message_id: randomUUID() };
    script = thenDie(add(dish));
    expect((await post(u, body)).status).toBe(503); // T14: a lost database connection
    script = add(other);
    expect((await post(u, body)).status).toBe(200);
    expect(await cart(u)).toEqual({ [dish]: 1, [other]: 1 });
    expect(await orders(u)).toBe(0);
  });
});

describe('the record of a finished turn is seen by nobody else', () => {
  it('latestCard still finds the preview card, and "yes" still approves it', async () => {
    const u = await person();
    const p = await preview(u);
    expect(
      await count(`messages WHERE conversation_id = $1 AND content ->> 'genie' = 'turn'`, [p.conv]),
    ).toBe(1);
    expect(await latestCard(h.pool, p.conv)).toMatchObject({
      genie: 'card',
      preview_id: p.card.preview_id,
    });
    script = talk;
    await post(u, { conversation_id: p.conv, message: 'hm', client_message_id: randomUUID() });
    expect(await latestCard(h.pool, p.conv)).toMatchObject({ preview_id: p.card.preview_id });
    script = preview_again;
    const again = await post(u, { conversation_id: p.conv, message: 'show it again' });
    script = place;
    const yes = await post(u, {
      conversation_id: p.conv,
      message: 'yes',
      client_message_id: randomUUID(),
    });
    expect(again.json.card).toBeTruthy();
    expect(yes.json.order).toBeTruthy();
  });

  it('the model never sees it', async () => {
    const u = await person();
    const p = await preview(u);
    let seen = '';
    script = (c) => {
      seen = c.seen;
      return talk();
    };
    await post(u, { conversation_id: p.conv, message: 'hm', client_message_id: randomUUID() });
    expect(seen).toContain('Here is the preview.'); // the turn itself is there
    for (const x of [p.id, 'client_message_id', 'body_sha256', '"turn"'])
      expect(seen).not.toContain(x);
  });

  it('GET /api/chat/history does not show it; asked about a message, it only says whether its turn is finished', async () => {
    const u = await person();
    const p = await preview(u);
    const plain = await history(u);
    expect(plain.messages.map((m: { role: string }) => m.role)).toEqual([
      'user',
      'tools',
      'tools',
      'assistant',
      'card',
    ]);
    expect(JSON.stringify(plain)).not.toMatch(/client_message_id|body_sha256|"turn"/);
    expect(JSON.stringify(plain)).not.toContain(p.id);
    expect(await history(u, `?client_message_id=${p.id}`)).toEqual({
      ...plain,
      turn_finished: true,
    });
    expect(await history(u, `?client_message_id=${randomUUID()}`)).toEqual({
      ...plain,
      turn_finished: false,
    });
  });

  it('it takes no place in the 60 rows, and leaves an open limit question open', async () => {
    const u = await person();
    script = talk;
    let conv: string | undefined;
    for (let i = 0; i < 31; i++) {
      const r = await post(u, {
        message: `message ${i}`,
        client_message_id: randomUUID(),
        ...(conv && { conversation_id: conv }),
      });
      expect(r.status).toBe(200);
      conv = r.json.conversation_id;
    }
    const rows = await loadMessages(h.pool, conv!);
    expect(rows).toHaveLength(60);
    expect(rows[0]!.content).toBe('message 1');

    const w = await person();
    const ask = (message: string) => post(w, { message, client_message_id: randomUUID() });
    const asked = await ask('under 300 or 500');
    expect(asked.json.reply).toBe(limitQuestion);
    const models = ran;
    expect((await ask('show me the total')).json.reply).toBe(limitQuestion);
    expect(ran).toBe(models);
  });
});
const preview_again = (c: Ctx): Act =>
  c.step === 0 ? { tool: 'preview_order', args: {} } : { text: 'Here it is again.' };
