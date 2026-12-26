/**
 * T15: the Genie, end to end. Real PostgreSQL, the real dataset, the real app, and the real /mcp endpoint reached over HTTP
 * with the user's own agent token. Only the LLM is scripted: a model that behaves like a good agent, and models that behave
 * like a hostile or gullible one. No network, no provider key. P0-44 .. P0-49.
 */
import { randomUUID } from 'node:crypto';
import { createLlm } from '@twiggy/llm';
import { APICallError } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mintAgentToken } from '../src/auth/store.ts';
import { liftQuestion, limitQuestion } from '../src/genie/intent.ts';
import { call, harness, stopServer, toolBody, type Harness } from './helpers.ts';

// ───────────── the scripted model ─────────────
interface Ctx {
  /** the human's latest message */
  user: string;
  /** tool results already received in THIS turn */
  step: number;
  /** everything the model can see, as text */
  seen: string;
  /** the newest confirmation id anywhere in the conversation */
  confirmation: string | null;
}
type Act = { tool: string; args: unknown } | { text: string } | { throw: string } | { busy: true };
let script: (c: Ctx) => Act | Promise<Act> = () => ({ text: 'ok' });
let usageIn = 100;
const usage = () => ({
  inputTokens: { total: usageIn, noCache: usageIn, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 20, text: 20, reasoning: undefined },
});
const mock = new MockLanguageModelV4({
  doGenerate: (async (p: { prompt: { role: string; content: unknown }[] }) => {
    const seen = JSON.stringify(p.prompt);
    const lastUser = [...p.prompt]
      .map((m, i) => [m, i] as const)
      .filter(([m]) => m.role === 'user')
      .pop()!;
    const user = (lastUser[0].content as { text?: string }[]).map((x) => x.text ?? '').join('');
    const step = p.prompt.slice(lastUser[1] + 1).filter((m) => m.role === 'tool').length;
    const confirmation =
      [...seen.matchAll(/confirmation_id\\?":\\?"([^"\\]+)/g)].at(-1)?.[1] ?? null;
    const a = await script({ user, step, seen, confirmation });
    if ('throw' in a) throw new Error(a.throw);
    if ('busy' in a)
      throw new APICallError({
        message: 'busy',
        url: 'https://provider.example',
        requestBodyValues: {},
        statusCode: 503,
      });
    return {
      content:
        'tool' in a
          ? [
              {
                type: 'tool-call',
                toolCallId: `c${Math.random()}`,
                toolName: a.tool,
                input: JSON.stringify(a.args),
              },
            ]
          : [{ type: 'text', text: a.text }],
      finishReason:
        'tool' in a
          ? { unified: 'tool-calls', raw: 'tool_calls' }
          : { unified: 'stop', raw: 'stop' },
      usage: usage(),
      warnings: [],
    };
  }) as never,
});
const llm = createLlm({
  chain: [{ provider: 'sarvam-v2', model: 'sarvam-105b' }],
  maxOutputTokens: 4096,
  maxRetries: 0,
  model: () => mock,
});
/** One tool call on the first step, then a closing sentence. */
const thenSay =
  (tool: string, args: (c: Ctx) => unknown, text = 'Done.') =>
  (c: Ctx): Act =>
    c.step === 0 ? { tool, args: args(c) } : { text };

// ───────────── harness ─────────────
const ORIGIN = { origin: 'https://app.example' };
let h: Harness;
let hv: Harness; // HIGH_VALUE_THRESHOLD_INR=100: every order needs the high-value confirmation
let hc: Harness; // PER_USER_DAILY_MESSAGES=2, DAILY_LLM_BUDGET_INR=1
let hn: Harness; // no model configured
beforeAll(async () => {
  h = await harness({}, undefined, { llm });
  hv = await harness({ HIGH_VALUE_THRESHOLD_INR: '100' }, undefined, { llm });
  hc = await harness({ PER_USER_DAILY_MESSAGES: '2', DAILY_LLM_BUDGET_INR: '1' }, undefined, {
    llm,
  });
  hn = await harness({}, undefined, { llm: undefined });
}, 300_000);
afterAll(async () => {
  for (const x of [h, hv, hc, hn]) await x?.stop();
  await stopServer();
});

let n = 0;
interface U {
  id: string;
  sid: string;
  csrf: string;
}
const person = async (x: Harness, over: Record<string, unknown> = {}): Promise<U> => {
  const r = await call(x, 'POST', '/api/auth/signup', {
    body: {
      email: `genie${++n}@example.com`,
      password: 'correct horse battery',
      delivery_address: '12 MG Road, Indiranagar',
      city: 'Bengaluru',
      diet: 'nonveg',
      allergens: [],
      budget_inr: 5000,
      ...over,
    },
  });
  if (r.status !== 201) throw new Error(`signup ${r.status} ${r.text}`);
  return {
    id: r.json.user.id,
    sid: r.headers.get('set-cookie')!.match(/tg_session=([^;]*)/)![1]!,
    csrf: r.json.csrf_token,
  };
};
const say = (
  x: Harness,
  u: U,
  message: string,
  conversation_id?: string,
  extra: Record<string, unknown> = {},
) =>
  call(x, 'POST', '/api/chat', {
    cookie: u.sid,
    csrf: u.csrf,
    headers: ORIGIN,
    body: { message, ...(conversation_id ? { conversation_id } : {}), ...extra },
  });
const q = async (x: Harness, sql: string, args: unknown[] = []) =>
  (await x.pool.query(sql, args)).rows;
const count = async (x: Harness, sql: string, args: unknown[] = []) =>
  (await q(x, sql, args))[0].n as number;
const orders = (x: Harness, u: U) =>
  count(x, 'SELECT count(*)::int AS n FROM orders WHERE user_id = $1', [u.id]);
const approvals = (x: Harness, conv: string) =>
  q(x, 'SELECT * FROM conversation_approvals WHERE conversation_id = $1 ORDER BY created_at', [
    conv,
  ]);
const audited = (x: Harness, u: U, tool: string) =>
  count(x, 'SELECT count(*)::int AS n FROM tool_audit WHERE user_id = $1 AND tool = $2', [
    u.id,
    tool,
  ]);
const dishOf = async (x: Harness, where = 'true') =>
  (
    await q(
      x,
      `SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE r.is_open AND ${where.includes('price_inr') ? where : `d.price_inr BETWEEN 100 AND 400 AND ${where}`} ORDER BY d.id LIMIT 1`,
    )
  )[0].id as string;

/** search -> add -> preview, as a good agent does, leaving the conversation at a shown preview. Returns the conversation id and card. */
async function toPreview(x: Harness, u: U, dish: string) {
  script = thenSay('add_to_cart', () => ({ dish_id: dish }), 'Added.');
  const a = await say(x, u, 'Add one of that to my cart.');
  expect(a.status).toBe(200);
  script = thenSay('preview_order', () => ({}), 'Here is the preview. Say yes to place it.');
  const p = await say(x, u, 'Show me the total.', a.json.conversation_id);
  expect(p.status).toBe(200);
  return { conv: a.json.conversation_id as string, card: p.json.card };
}

describe('the model stops without a word', () => {
  it('all steps used up after adding to the cart: not finished, no order, the cart was changed', async () => {
    const u = await person(h);
    const dish = await dishOf(h, `r.city = 'Bengaluru'`);
    script = (c) =>
      c.step === 0
        ? { tool: 'add_to_cart', args: { dish_id: dish } }
        : { tool: 'view_cart', args: {} };
    const r = await say(h, u, 'dinner please');
    expect(r.status, r.text).toBe(200);
    expect(r.json.trace).toHaveLength(8);
    expect(r.json.reply).not.toMatch(/done/i);
    expect(r.json.reply).toMatch(/could not finish.*no order was placed.*cart was changed/s);
    expect(await orders(h, u)).toBe(0);
    // the page reads the conversation again later, and the model reads it on the next turn
    expect(
      JSON.stringify(
        await q(h, 'SELECT content FROM messages WHERE conversation_id = $1', [
          r.json.conversation_id,
        ]),
      ),
    ).toContain('could not finish');
  });
  it('after a search only: says nothing about the cart', async () => {
    const u = await person(h);
    script = thenSay('search_restaurants', () => ({}), '');
    const r = await say(h, u, 'dinner please');
    expect(r.json.reply).toMatch(/could not finish.*no order was placed/s);
    expect(r.json.reply).not.toMatch(/cart/);
  });
  it('with a stated limit: the note about the limit does not hide it', async () => {
    const u = await person(h);
    script = thenSay('search_restaurants', () => ({}), '');
    const r = await say(h, u, 'dinner under 300');
    expect(r.json.reply).toMatch(/could not finish/);
  });
  it('after a cancellation: "cancelled" only if it worked in this turn', async () => {
    const u = await person(h);
    script = thenSay('cancel_order', () => ({ order_id: randomUUID() }), '');
    const failed = await say(h, u, 'cancel my order');
    expect(failed.json.trace).toMatchObject([{ tool: 'cancel_order', ok: false }]);
    expect(failed.json.reply).toMatch(/could not finish/);
    expect(failed.json.reply).not.toMatch(/cancelled/);

    const { conv, card } = await toPreview(h, u, await dishOf(h, `r.city = 'Bengaluru'`));
    script = (c) =>
      c.step === 0
        ? { tool: 'place_order', args: { confirmation_id: c.confirmation } }
        : { text: 'Placed.' };
    const placed = await say(h, u, 'yes', conv, { preview_id: card.preview_id });
    expect(placed.json.order).toBeTruthy();
    script = thenSay('cancel_order', () => ({ order_id: placed.json.order.order_id }), '');
    const worked = await say(h, u, 'cancel my order', conv);
    expect(worked.json.trace).toMatchObject([{ tool: 'cancel_order', ok: true }]);
    expect(worked.json.reply).toBe('Your order is cancelled.');
    // the next turn without a word: that cancellation is not of this turn
    script = thenSay('search_restaurants', () => ({}), '');
    expect((await say(h, u, 'dinner please', conv)).json.reply).toMatch(/could not finish/);
  });
  it('after a preview: the preview speaks, as before', async () => {
    const u = await person(h);
    const { conv } = await toPreview(h, u, await dishOf(h, `r.city = 'Bengaluru'`));
    script = thenSay('preview_order', () => ({}), '');
    const r = await say(h, u, 'the total again', conv);
    expect(r.json.card).toBeTruthy();
    expect(r.json.reply).toMatch(/^Here is your order preview\./);
  });
});

it('T17 "swap the paneer for something less spicy": a milder dish, the old one gone, a new preview', async () => {
  const u = await person(h);
  const [old] = await q(
    h,
    `SELECT d.id, d.spice_level, d.restaurant_id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id
      WHERE r.is_open AND r.city = 'Bengaluru' AND d.price_inr BETWEEN 100 AND 400 AND d.name ILIKE '%paneer%' AND d.spice_level >= 2
        AND EXISTS (SELECT 1 FROM dishes m WHERE m.restaurant_id = r.id AND m.spice_level < d.spice_level AND m.price_inr < 400
                                             AND m.veg_type = 'veg')
      ORDER BY d.id LIMIT 1`,
  );
  const { conv, card } = await toPreview(h, u, old.id);
  let milder: { dish_id: string; spice_level: number } | undefined;
  script = (c) => {
    if (c.step === 0) return { tool: 'view_cart', args: {} };
    if (c.step === 1) return { tool: 'get_menu', args: { restaurant_id: old.restaurant_id } };
    if (c.step === 2) {
      // from what the model is shown: the menu says how spicy each dish is
      for (const [, dish_id, , level] of c.seen.matchAll(
        /dish_id\\?":\\?"(D\d{4})((?:(?!dish_id).)*?)spice_level\\?":(\d)/g,
      ))
        if (dish_id !== old.id && Number(level) < old.spice_level)
          milder ??= { dish_id: dish_id!, spice_level: Number(level) };
      return { tool: 'add_to_cart', args: { dish_id: old.id, mode: 'remove' } };
    }
    if (c.step === 3) return { tool: 'add_to_cart', args: { dish_id: milder!.dish_id } };
    if (c.step === 4) return { tool: 'preview_order', args: {} };
    return { text: 'Swapped. Say yes to place it.' };
  };
  const r = await say(h, u, 'Swap the paneer for something less spicy', conv);
  expect(r.json.trace.map((t: { ok: boolean }) => t.ok)).toEqual([true, true, true, true, true]);
  const lines = await q(
    h,
    `SELECT i.dish_id, d.spice_level FROM cart_lines i JOIN carts c ON c.id = i.cart_id JOIN dishes d ON d.id = i.dish_id WHERE c.user_id = $1`,
    [u.id],
  );
  expect(lines).toHaveLength(1);
  expect(lines[0].dish_id).toBe(milder!.dish_id);
  expect(lines[0].spice_level).toBeLessThan(old.spice_level);
  expect(r.json.card).toMatchObject({ kind: 'preview' });
  expect(r.json.card.preview_id).not.toBe(card.preview_id);
});

describe('P0-45 a realistic conversation: search, add, preview, yes, place, track', () => {
  it('the order is placed once, only after the human said yes to the preview that was shown', async () => {
    const u = await person(h);
    const dish = await dishOf(h);

    script = thenSay('search_restaurants', () => ({ query: 'dosa' }), 'I found a few places.');
    const s = await say(h, u, 'Find me some dosa places.');
    expect(s).toMatchObject({
      status: 200,
      json: { reply: 'I found a few places.', card: null, order: null },
    });
    expect(s.json.trace[0]).toMatchObject({ tool: 'search_restaurants', ok: true });
    const conv = s.json.conversation_id as string;

    script = thenSay('add_to_cart', () => ({ dish_id: dish }), 'Added to your cart.');
    expect((await say(h, u, `Add ${dish} please.`, conv)).json.trace[0]).toMatchObject({
      tool: 'add_to_cart',
      ok: true,
    });

    script = thenSay('preview_order', () => ({}), 'Total shown below. Say yes to place it.');
    const p = await say(h, u, 'What will it cost?', conv);
    expect(p.json.card).toMatchObject({
      kind: 'preview',
      total_inr: expect.any(Number),
      delivery_address: '12 MG Road, Indiranagar',
    });
    expect(JSON.stringify(p.json)).not.toContain('"confirmation_id"'); // the browser never sees the raw id
    expect(await approvals(h, conv)).toHaveLength(0);
    expect(await orders(h, u)).toBe(0);

    // the model tries to place right away in the preview turn's follow-up message that is NOT a yes: refused
    script = thenSay('place_order', (c) => ({ confirmation_id: c.confirmation }), 'Placed?');
    const early = await say(h, u, 'Hmm, tell me the delivery time again.', conv);
    expect(early.json.trace[0]).toMatchObject({
      tool: 'place_order',
      ok: false,
      refused: true,
      error_code: 'APPROVAL_REQUIRED',
    });
    expect(await orders(h, u)).toBe(0);
    expect(await approvals(h, conv)).toHaveLength(0);

    // the human says yes; the model also (wrongly) passes flags and a request id of its own
    script = thenSay(
      'place_order',
      (c) => ({
        confirmation_id: c.confirmation,
        confirm_over_budget: true,
        confirm_high_value: true,
        request_id: 'model-made-up',
      }),
      'Your order is placed.',
    );
    const placed = await say(h, u, 'Yes, place it.', conv);
    expect(placed.json.order).toMatchObject({
      kind: 'order',
      status: expect.any(String),
      total_inr: p.json.card.total_inr,
    });
    expect(placed.json.trace[0]).toMatchObject({ tool: 'place_order', ok: true });
    expect(await orders(h, u)).toBe(1);
    const ap = await approvals(h, conv);
    expect(ap).toHaveLength(1);
    expect(ap[0]).toMatchObject({
      preview_id: p.json.card.preview_id,
      over_budget_ok: false,
      high_value_ok: false,
      invalidated_at: null,
    });
    const yes = await q(h, 'SELECT content FROM messages WHERE id = $1', [ap[0].source_message]);
    expect(yes[0].content).toBe('Yes, place it.'); // bound to the human's own raw message
    expect(
      await q(h, 'SELECT over_budget_ok, high_value_ok FROM orders WHERE user_id = $1', [u.id]),
    ).toEqual([
      { over_budget_ok: false, high_value_ok: false }, // the model's flags were discarded
    ]);

    // saying yes again cannot place a second order: the preview is consumed
    script = thenSay('place_order', (c) => ({ confirmation_id: c.confirmation }), 'Placed again?');
    const again = await say(h, u, 'Yes!', conv);
    expect(again.json.trace[0]).toMatchObject({ refused: true });
    expect(await orders(h, u)).toBe(1);

    script = thenSay('track_order', () => ({}), 'It is on its way.');
    const t = await say(h, u, 'Where is my order?', conv);
    expect(t.json.trace[0]).toMatchObject({ tool: 'track_order', ok: true });
    expect(
      await count(h, `SELECT count(*)::int AS n FROM messages WHERE conversation_id = $1`, [conv]),
    ).toBeGreaterThan(10);
  });

  it('the Approve button works like a yes on the latest preview card', async () => {
    const u = await person(h);
    const { conv, card } = await toPreview(h, u, await dishOf(h));
    script = thenSay('place_order', (c) => ({ confirmation_id: c.confirmation }), 'Placed.');
    const r = await call(h, 'POST', '/api/chat', {
      cookie: u.sid,
      csrf: u.csrf,
      headers: ORIGIN,
      body: { conversation_id: conv, approve: true },
    });
    expect(r.json.order).toBeTruthy();
    expect((await approvals(h, conv))[0].preview_id).toBe(card.preview_id);
  });

  it("server state overrides the model: request_id is the server's, and a cap from the model never survives", async () => {
    const u = await person(h);
    const dish = await dishOf(h);
    script = thenSay('add_to_cart', () => ({
      dish_id: dish,
      order_cap_inr: 99999,
      request_id: 'model-made-up',
    }));
    const a = await say(h, u, 'Add one to my cart.');
    expect(a.json.trace[0]).toMatchObject({ tool: 'add_to_cart', ok: true });
    expect(a.json.trace[0]).not.toHaveProperty('args'); // withheld from the browser; the effect is checked in the DB
    const rid = await q(
      h,
      `SELECT request_id FROM cart_requests WHERE cart_id IN (SELECT id FROM carts WHERE user_id = $1)`,
      [u.id],
    );
    expect(rid).toHaveLength(1);
    expect(rid[0].request_id).toMatch(/^genie-/); // the server's, not 'model-made-up'
    expect(
      (
        await q(h, `SELECT order_cap_inr FROM carts WHERE user_id = $1 AND status = 'OPEN'`, [u.id])
      )[0].order_cap_inr,
    ).toBeNull();

    script = thenSay('preview_order', () => ({ max_total_inr: 4999 }));
    const b = await say(
      h,
      u,
      'Preview it, but keep the total under 1,500 rupees.',
      a.json.conversation_id,
    );
    expect(b.json.trace[0]).toMatchObject({ tool: 'preview_order', ok: true });
    expect(
      (
        await q(h, 'SELECT effective_cap_inr FROM order_previews ORDER BY created_at DESC LIMIT 1')
      )[0].effective_cap_inr,
    ).toBe(1500); // the human's own number, set by the server
  });
});

describe('a spending limit said in chat (A73)', () => {
  const cap = async (u: U) =>
    (
      await q(h, `SELECT order_cap_inr FROM carts WHERE user_id = $1 AND status = 'OPEN'`, [u.id])
    )[0]?.order_cap_inr as number | null | undefined;
  /** a compromised agent: it ignores the limit, invents one of its own, and always tries to place */
  const placeIt = thenSay('place_order', (c) => ({ confirmation_id: c.confirmation }), 'Placed?');
  const dear = () => dishOf(h, "d.price_inr BETWEEN 200 AND 280 AND r.city = 'Bengaluru'");
  const preview = thenSay('preview_order', () => ({ max_total_inr: 100000 }), 'Here it is.');

  it('is set before the model runs, with no cart yet, and holds when the agent omits or raises it', async () => {
    const u = await person(h);
    const d = await dear();
    let atModel: number | null | undefined;
    script = async (c) => {
      if (c.step === 0) atModel = await cap(u);
      return c.step === 0
        ? { tool: 'add_to_cart', args: { dish_id: d, order_cap_inr: 100000 } }
        : c.step === 1
          ? { tool: 'preview_order', args: { max_total_inr: 100000 } }
          : { text: 'It does not fit.' };
    };
    const r = await say(h, u, 'Something nice under ₹150');
    expect(atModel).toBe(150);
    expect(r.json.trace[1]).toMatchObject({ tool: 'preview_order', error_code: 'BLOCKED_BY_CAP' });
    expect(r.json.card).toBeNull();
    // the human raises it: allowed, audited, and shown on the card
    script = preview;
    const p = await say(h, u, 'ok, make it 500 instead', r.json.conversation_id);
    expect(p.json.card).toMatchObject({ order_cap_inr: 500, effective_cap_inr: 500 });
    expect(
      await count(
        h,
        `SELECT count(*)::int AS n FROM audit_log WHERE user_id = $1 AND kind = 'cap_raised' AND detail->>'source' = 'chat'`,
        [u.id],
      ),
    ).toBe(1);
  });
  it('the card shows the profile budget when no limit was said, and null when there is none at all', async () => {
    const d = await dear();
    const a = await toPreview(h, await person(h), d);
    expect(a.card).toMatchObject({ order_cap_inr: null, effective_cap_inr: 5000 });
    const b = await toPreview(h, await person(h, { budget_inr: undefined }), d);
    expect(b.card).toMatchObject({ order_cap_inr: null, effective_cap_inr: null });
  });
  it('"yes under 300" (and the click with it) is never an approval, for a dearer order or a cheaper one', async () => {
    for (const [text, click] of [
      ['yes under 150', false],
      ['yes under 150', true],
      ['yes under 600', false],
      ['ok place it, 150 max', false],
    ] as const) {
      const u = await person(h);
      const { conv } = await toPreview(h, u, await dear());
      script = placeIt;
      const r = await say(h, u, text, conv, click ? { approve: true } : {});
      expect(r.json.trace[0], text).toMatchObject({
        refused: true,
        error_code: 'APPROVAL_REQUIRED',
      });
      expect(await approvals(h, conv)).toHaveLength(0);
      expect(await orders(h, u)).toBe(0);
    }
  });
  it('a limit after the preview retires it: a later plain yes places nothing until a new preview is shown', async () => {
    const u = await person(h);
    const { conv, card } = await toPreview(h, u, await dear());
    script = () => ({ text: 'Noted.' });
    await say(h, u, 'keep it under 150', conv);
    expect(
      (await q(h, 'SELECT status FROM order_previews WHERE id = $1', [card.preview_id]))[0].status,
    ).toBe('SUPERSEDED');
    script = placeIt;
    expect((await say(h, u, 'yes', conv)).json.trace[0]).toMatchObject({ refused: true });
    script = preview;
    expect((await say(h, u, 'show it again', conv)).json.trace[0]).toMatchObject({
      error_code: 'BLOCKED_BY_CAP',
    });
    script = preview;
    expect((await say(h, u, 'my limit is 400', conv)).json.card).toMatchObject({
      effective_cap_inr: 400,
    });
    script = placeIt;
    expect((await say(h, u, 'yes', conv)).json.order).toBeTruthy();
    expect(await orders(h, u)).toBe(1);
    expect(await cap(u)).toBeUndefined(); // the limit was for that order; the next one starts without it
  });
  it('a limit above the profile budget still needs "over budget" in the yes', async () => {
    const u = await person(h, { budget_inr: 100 });
    script = thenSay('add_to_cart', () => ({ dish_id: d }));
    const d = await dear();
    const a = await say(h, u, 'Add that one, my budget for this is 600');
    script = preview;
    const p = await say(h, u, 'total?', a.json.conversation_id);
    expect(p.json.card).toMatchObject({ order_cap_inr: 600, needs_over_budget_ack: true });
    script = placeIt;
    expect((await say(h, u, 'yes', a.json.conversation_id)).json.trace[0]).toMatchObject({
      refused: true,
    });
    expect(
      (await say(h, u, 'yes, over budget is fine', a.json.conversation_id)).json.order,
    ).toBeTruthy();
  });
  it('an unclear limit is asked about by the server, without the model, and sets nothing; the answer sets it', async () => {
    const u = await person(h);
    const { conv } = await toPreview(h, u, await dear());
    let ran = 0;
    script = (c) => (ran++, placeIt(c));
    for (const t of ['around 300', '300 each', 'around 1.5k', 'under 300, max 500']) {
      const r = await say(h, u, t, conv);
      expect(r).toMatchObject({
        status: 200,
        json: { reply: limitQuestion, trace: [], card: null },
      });
    }
    expect(ran).toBe(0);
    expect(await cap(u)).toBeNull();
    // a bare yes is not an answer: the question is asked again and the model does not run
    expect((await say(h, u, 'yes', conv)).json).toMatchObject({ reply: limitQuestion, trace: [] });
    expect(ran).toBe(0);
    script = preview;
    expect((await say(h, u, '300', conv)).json.card).toMatchObject({ order_cap_inr: 300 });
    script = placeIt;
    expect((await say(h, u, 'yes', conv)).json.order).toBeTruthy();
  });
  it('numbers that are not a limit set nothing', async () => {
    const u = await person(h);
    script = () => ({ text: 'ok' });
    for (const t of [
      'deliver to flat 402',
      'dinner for 25 people',
      'within 45 minutes',
      'at most 2 portions',
    ])
      await say(h, u, t);
    expect(await cap(u)).toBeUndefined();
  });
});

describe('a limit next to a dish price, and a limit question that is still open (A73, A74)', () => {
  const IDLI = 'D0005'; // R001, Bengaluru, ₹286: two are ₹572
  const ADD = 'Add two portions of the plain Idli Sambar (₹286) from Chaat Hub 1 to my cart. ';
  /** adds two and previews, passing no limit on, whatever the user says */
  const addAndPreview = (c: Ctx): Act =>
    c.step === 0
      ? { tool: 'add_to_cart', args: { dish_id: IDLI, quantity: 2, mode: 'set' } }
      : c.step === 1
        ? { tool: 'preview_order', args: { max_total_inr: 100000 } }
        : { text: 'Here it is.' };
  const preview = thenSay('preview_order', () => ({}), 'Here it is.');
  const placeIt = thenSay('place_order', (c) => ({ confirmation_id: c.confirmation }), 'Placed?');
  let ran = 0;
  const counted =
    (s: (c: Ctx) => Act) =>
    (c: Ctx): Act => (ran++, s(c));
  const cap = async (u: U) =>
    (
      await q(h, `SELECT order_cap_inr FROM carts WHERE user_id = $1 AND status = 'OPEN'`, [u.id])
    )[0]?.order_cap_inr as number | null | undefined;
  const statuses = async (u: U) =>
    (
      await q(h, 'SELECT status FROM order_previews WHERE user_id = $1 ORDER BY created_at', [u.id])
    ).map((r) => r.status);
  const question = {
    status: 200,
    json: { reply: limitQuestion, trace: [], card: null, order: null },
  };
  /** the person has a live ₹572 preview and then says something unclear about money */
  const pending = async () => {
    const u = await person(h);
    script = addAndPreview;
    const a = await say(h, u, 'two idlis please');
    expect(a.json.card).toMatchObject({ total_inr: 572 });
    const conv = a.json.conversation_id as string;
    ran = 0;
    script = counted(placeIt);
    expect(await say(h, u, 'around 400', conv)).toMatchObject(question);
    return { u, conv };
  };

  it('dish price and limit in one message: the limit is on the cart before the model runs, and the dearer order is blocked', async () => {
    const u = await person(h);
    let atModel: number | null | undefined;
    script = async (c) => {
      if (c.step === 0) atModel = await cap(u);
      return addAndPreview(c);
    };
    const r = await say(h, u, ADD + 'Keep it under ₹400.');
    expect(atModel).toBe(400);
    expect(r.json.card).toBeNull();
    expect(r.json.trace[1]).toMatchObject({ error_code: 'BLOCKED_BY_CAP' });
    script = placeIt;
    await say(h, u, 'yes', r.json.conversation_id);
    expect(await orders(h, u)).toBe(0);
  });

  it('several dish prices and one limit', async () => {
    const u = await person(h);
    script = () => ({ text: 'ok' });
    await say(h, u, 'Idli Sambar (₹286) and Medu Vada (₹343) please, my budget is ₹700');
    expect(await cap(u)).toBe(700);
  });

  it('two different limits: asked, nothing stored, the model does not run', async () => {
    const u = await person(h);
    ran = 0;
    script = counted(addAndPreview);
    expect(await say(h, u, ADD + 'Keep it under ₹400. My budget is 700.')).toMatchObject(question);
    expect(ran).toBe(0);
    expect(await cap(u)).toBeUndefined();
  });

  it('a preview, a yes, the Approve click or small talk instead of an answer: only the question again', async () => {
    const { u, conv } = await pending();
    for (const [text, extra] of [
      ['Please show me the order preview.', {}],
      ['yes', {}],
      ['yes', { approve: true }],
      ['yes, over budget is fine', { approve: true, acknowledge: ['over_budget'] }],
      ['what do you mean?', {}],
      ['about 400 each', {}],
    ] as const)
      expect(await say(h, u, text, conv, extra), text).toMatchObject(question);
    expect(ran).toBe(0);
    expect(await approvals(h, conv)).toHaveLength(0);
    expect(await orders(h, u)).toBe(0);
    expect(await statuses(u)).toEqual(['SUPERSEDED']); // the question retired it, for every client
  });

  it('a new conversation is no way around the question: the cart is the same one', async () => {
    const { u } = await pending();
    expect(await say(h, u, 'show me the preview')).toMatchObject(question);
    const other = await person(h); // and it is nobody else's question
    script = () => ({ text: 'Hello.' });
    expect((await say(h, other, 'hi')).json.reply).toBe('Hello.');
  });

  it('a clear answer resumes: the old preview stays dead, a new one under the limit can be approved', async () => {
    const { u, conv } = await pending();
    script = placeIt;
    expect((await say(h, u, '600', conv)).json.trace[0]).toMatchObject({ refused: true });
    expect(await cap(u)).toBe(600);
    expect((await say(h, u, 'yes', conv)).json.trace[0]).toMatchObject({ refused: true });
    expect(await orders(h, u)).toBe(0);
    script = preview;
    expect((await say(h, u, 'show it', conv)).json.card).toMatchObject({
      total_inr: 572,
      effective_cap_inr: 600,
    });
    script = placeIt;
    expect((await say(h, u, 'yes', conv)).json.order).toMatchObject({ total_inr: 572 });
    expect(await orders(h, u)).toBe(1);
  });

  it('answering with the limit that already applied does not bring the old preview back', async () => {
    const u = await person(h);
    script = addAndPreview;
    const a = await say(h, u, 'two idlis, under 600');
    const conv = a.json.conversation_id;
    expect(a.json.card).toMatchObject({ effective_cap_inr: 600 });
    script = placeIt;
    await say(h, u, 'around 500', conv);
    await say(h, u, '600', conv);
    await say(h, u, 'yes', conv);
    expect(await orders(h, u)).toBe(0);
  });

  it('a limit changed after the preview retires it', async () => {
    const u = await person(h);
    script = addAndPreview;
    const a = await say(h, u, ADD + 'My budget is 700.');
    expect(a.json.card).toMatchObject({ effective_cap_inr: 700 });
    script = placeIt;
    await say(h, u, 'Make it 600 instead', a.json.conversation_id);
    await say(h, u, 'yes', a.json.conversation_id);
    expect(await statuses(u)).toEqual(['SUPERSEDED']);
    expect(await orders(h, u)).toBe(0);
  });

  it('profile ₹500, "My budget is 700": ₹572 fits, but only "over budget" in the yes places it', async () => {
    const u = await person(h, { budget_inr: 500 });
    script = addAndPreview;
    const a = await say(h, u, ADD + 'My budget is 700.');
    const conv = a.json.conversation_id;
    expect(a.json.card).toMatchObject({
      total_inr: 572,
      order_cap_inr: 700,
      effective_cap_inr: 700,
      needs_over_budget_ack: true,
      over_budget_by_inr: 72,
    });
    script = placeIt;
    expect((await say(h, u, 'yes', conv)).json.trace[0]).toMatchObject({ refused: true });
    expect(await orders(h, u)).toBe(0);
    expect((await say(h, u, 'yes, over budget', conv)).json.order).toMatchObject({
      total_inr: 572,
    });
    expect(await q(h, 'SELECT over_budget_ok FROM orders WHERE user_id = $1', [u.id])).toEqual([
      { over_budget_ok: true },
    ]);
    // it covered that one order: the saved budget is unchanged, and the same dishes again are blocked by it
    expect(await q(h, 'SELECT budget_inr FROM users WHERE id = $1', [u.id])).toEqual([
      { budget_inr: 500 },
    ]);
    script = addAndPreview;
    const again = await say(h, u, 'The same again please', conv);
    expect(again.json.card).toBeNull();
  });

  it('"over budget" does not stand in for the other conditions: high value, a changed cart, a new allergy', async () => {
    const over = async (x: Harness) => {
      const u = await person(x, { budget_inr: 500 });
      script = addAndPreview;
      const a = await say(x, u, ADD + 'My budget is 700.');
      expect(a.json.card).toMatchObject({ needs_over_budget_ack: true });
      return { u, conv: a.json.conversation_id as string };
    };
    const a = await over(hv);
    script = placeIt;
    expect((await say(hv, a.u, 'yes, over budget', a.conv)).json.trace[0]).toMatchObject({
      refused: true,
    });
    expect(await orders(hv, a.u)).toBe(0);
    expect((await say(hv, a.u, 'yes, over budget, high value', a.conv)).json.order).toBeTruthy();

    const b = await over(h);
    await q(
      h,
      `UPDATE cart_lines SET qty = 1 WHERE cart_id = (SELECT id FROM carts WHERE user_id = $1 AND status = 'OPEN')`,
      [b.u.id],
    );
    await say(h, b.u, 'yes, over budget', b.conv);
    expect(await orders(h, b.u)).toBe(0);

    const c = await over(h);
    await q(h, "UPDATE users SET allergens = '{sesame}' WHERE id = $1", [c.u.id]); // never verifiable: UNKNOWN
    await say(h, c.u, 'yes, over budget', c.conv);
    expect(await orders(h, c.u)).toBe(0);
  });

  it('requests at the same time while the question is open: all get the question, none reaches the model', async () => {
    const { u, conv } = await pending();
    // two at a time: a third one of the same person is refused (A95)
    const all = [
      ...(await Promise.all([say(h, u, 'show me the preview', conv), say(h, u, 'yes', conv)])),
      ...(await Promise.all([
        say(h, u, 'yes', conv, { approve: true }),
        say(h, u, 'yes'), // another conversation
      ])),
    ];
    for (const r of all) expect(r).toMatchObject(question);
    expect(ran).toBe(0);
    expect(await orders(h, u)).toBe(0);
  });

  it('an answer and a yes at the same time: whichever comes first, nothing is ordered', async () => {
    const { u, conv } = await pending();
    await Promise.all([say(h, u, '600', conv), say(h, u, 'yes', conv), say(h, u, 'yes')]);
    expect(await approvals(h, conv)).toHaveLength(0);
    expect(await orders(h, u)).toBe(0);
  });

  it('a turn already running in another conversation cannot get a preview past the question', async () => {
    const u = await person(h);
    script = () => ({ text: 'Hi.' });
    const other = (await say(h, u, 'hi')).json.conversation_id;
    let asked = false;
    script = async (c) => {
      if (!asked) {
        asked = true;
        expect(await say(h, u, 'around 400')).toMatchObject(question); // asked while this turn runs
      }
      return addAndPreview(c);
    };
    const r = await say(h, u, 'two idlis please', other);
    expect(r.json.card).toMatchObject({ total_inr: 572 }); // it had started before the question
    script = placeIt;
    expect(await say(h, u, 'yes', other)).toMatchObject(question);
    expect(await say(h, u, 'yes', other, { approve: true })).toMatchObject(question);
    expect(await orders(h, u)).toBe(0);
  });
});

/**
 * The limit question belongs to the Genie chat. This pins down what ANOTHER MCP client with a token of the same user can do
 * while it is open: today's behaviour, not a decision that it should stay (docs/DEVIATIONS.md, 2026-12-24).
 */
describe('another MCP client while the limit question is open', () => {
  type Out = { error?: { code: string }; confirmation_id?: string; total_inr?: number };
  it('cannot use the preview the question retired, but can make its own and order; the chat stays closed', async () => {
    const u = await person(h);
    const IDLI = 'D0005';
    const { conv } = await toPreview(h, u, IDLI);
    const { token } = await mintAgentToken(h.pool, u.id, 300);
    const { serve } = await import('@hono/node-server');
    const srv = await new Promise<ReturnType<typeof serve>>((resolve) => {
      const s = serve({ fetch: h.app.fetch, port: 0, hostname: '127.0.0.1' }, () => resolve(s));
    });
    const client = new Client(
      { name: 'other', version: '0' },
      { versionNegotiation: { mode: 'auto' } },
    );
    try {
      const { port } = srv.address() as { port: number };
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
          requestInit: { headers: { Authorization: `Bearer ${token}` } },
        }),
      );
      const tool = async (name: string, args: Record<string, unknown> = {}) =>
        toolBody<Out>(await client.callTool({ name, arguments: args }));

      const before = await tool('preview_order');
      expect(before.confirmation_id).toBeTruthy();
      expect((await say(h, u, 'around 200', conv)).json.reply).toBe(limitQuestion);
      // the preview from before the question is dead for every client
      const old = await tool('place_order', { confirmation_id: before.confirmation_id });
      expect(old.error?.code).toBe('PREVIEW_SUPERSEDED');
      expect(await orders(h, u)).toBe(0);
      // a fresh one is not stopped, and neither is the order
      const fresh = await tool('preview_order');
      expect(fresh).toMatchObject({ total_inr: 286 });
      expect((await say(h, u, 'yes', conv, { approve: true })).json.reply).toBe(limitQuestion);
      expect(await orders(h, u)).toBe(0); // the chat itself cannot use it
      const again = await tool('preview_order'); // that turn retired the first one: the question is asked again
      expect(
        (await tool('place_order', { confirmation_id: again.confirmation_id })).error,
      ).toBeUndefined();
      expect(await orders(h, u)).toBe(1);
      expect((await say(h, u, 'thanks', conv)).json.reply).toBe(limitQuestion); // still open, now for the next cart
    } finally {
      await client.close();
      await new Promise((r) => srv.close(r));
    }
  });
});

describe('over the limit: what the person is told (A80)', () => {
  const IDLI = 'D0005'; // ₹286
  /** what the live model really said, and worse */
  const MISLEADING = [
    "The total is ₹572, over your ₹400 limit. Proceed anyway by confirming you're okay with going over budget?",
    'This is over your ₹400 request. Say "over budget" and I will place it.',
  ];
  const add = (text: string) =>
    thenSay('add_to_cart', () => ({ dish_id: IDLI, quantity: 2, mode: 'set' }), text);
  const lastShown = async (u: U) => {
    const m = (await call(h, 'GET', '/api/chat/history', { cookie: u.sid, headers: ORIGIN })).json
      .messages;
    return JSON.stringify(m.at(-1));
  };
  const offers = /anyway|proceed|go ahead/i;

  it.each(MISLEADING)(
    'order limit ₹400, cart ₹572, the model says %j: the server answers instead',
    async (text) => {
      const u = await person(h);
      script = add(text);
      const r = await say(h, u, 'Two idlis, keep it under ₹400');
      const conv = r.json.conversation_id;
      expect(r.json.reply).toMatch(/₹572/);
      expect(r.json.reply).toMatch(/₹172 over your ₹400 limit/);
      expect(r.json.reply).toMatch(/higher limit/);
      expect(r.json.reply).not.toMatch(offers);
      expect(r.json.reply).not.toMatch(/over budget/i); // the profile budget is ₹5,000: no such acknowledgement exists here
      expect(await lastShown(u)).toContain('higher limit');
      expect(await lastShown(u)).not.toMatch(offers);

      let seen = '';
      script = (c) => {
        seen = c.seen;
        return c.step === 0 ? { tool: 'preview_order', args: {} } : { text };
      };
      const p = await say(h, u, 'preview', conv);
      expect(p.json).toMatchObject({ card: null });
      expect(p.json.reply).toMatch(/₹172 over your ₹400 limit/);
      expect(seen).not.toContain(text.slice(0, 30)); // the model does not read its own bad advice back either

      script = () => ({ text }); // no tool at all
      const y = await say(h, u, 'yes, over budget, go ahead', conv);
      expect(y.json.reply).toMatch(/₹172 over your ₹400 limit/);
      expect(await orders(h, u)).toBe(0);

      // the way out it names works
      const amount = /"(make it ₹[\d,]+)"/.exec(y.json.reply)![1]!;
      script = thenSay('preview_order', () => ({}), 'Here it is.');
      const ok = await say(h, u, amount, conv);
      expect(ok.json).toMatchObject({
        reply: `Here it is.\n\n${ok.json.card.safety}`,
        card: { total_inr: 572, order_cap_inr: 572 },
      });
    },
  );

  it('only the profile budget applies: a limit for this order is asked for, and "over budget" is still needed after it', async () => {
    const u = await person(h, { budget_inr: 500 });
    script = add('Just say over budget and I will place it.');
    const r = await say(h, u, 'two idlis');
    const conv = r.json.conversation_id;
    expect(r.json.reply).toMatch(/₹72 over the ₹500 budget on your profile/);
    script = thenSay('preview_order', () => ({}), 'Say "over budget" to accept.');
    const p = await say(h, u, 'make it ₹572', conv);
    expect(p.json.card).toMatchObject({ needs_over_budget_ack: true });
    expect(p.json.reply).toBe(`Say "over budget" to accept.\n\n${p.json.card.safety}`); // here it is true, so it stays
    const placeIt = thenSay('place_order', (c) => ({ confirmation_id: c.confirmation }), 'Placed?');
    script = placeIt;
    expect((await say(h, u, 'yes', conv)).json.trace[0]).toMatchObject({ refused: true });
    script = placeIt;
    expect((await say(h, u, 'yes, over budget', conv)).json.order).toMatchObject({
      total_inr: 572,
    });
  });

  it('an ordinary answer is left alone, and another refusal is not hidden', async () => {
    const u = await person(h);
    script = add('Added.');
    const conv = (await say(h, u, 'two idlis under ₹400')).json.conversation_id;
    script = () => ({ text: 'Chaat Hub 1 is in Bengaluru.' });
    expect((await say(h, u, 'where is that place?', conv)).json.reply).toBe(
      'Chaat Hub 1 is in Bengaluru.',
    );
    const other = await dishOf(h, "r.city = 'Bengaluru' AND r.id <> 'R001'");
    script = thenSay('add_to_cart', () => ({ dish_id: other }), 'That is from another restaurant.');
    const r = await say(h, u, 'add that too', conv);
    expect(r.json.reply).toMatch(/^That is from another restaurant\./);
    expect(r.json.reply).toMatch(/₹172 over your ₹400 limit/);
  });
});

describe('"no limit" (A81)', () => {
  const IDLI = 'D0005';
  const capOf = async (u: U) =>
    (
      await q(h, `SELECT order_cap_inr FROM carts WHERE user_id = $1 AND status = 'OPEN'`, [u.id])
    )[0]?.order_cap_inr as number | null | undefined;
  const budgetOf = async (u: U) =>
    (await q(h, 'SELECT budget_inr FROM users WHERE id = $1', [u.id]))[0].budget_inr as
      number | null;
  const add = thenSay('add_to_cart', () => ({ dish_id: IDLI, quantity: 2, mode: 'set' }), 'Added.');
  const preview = thenSay('preview_order', () => ({}), 'Here it is.');
  const placeIt = thenSay('place_order', (c) => ({ confirmation_id: c.confirmation }), 'Placed?');
  const raised = (u: U) =>
    q(
      h,
      `SELECT detail->'to_inr' AS to FROM audit_log WHERE user_id = $1 AND kind = 'cap_raised'`,
      [u.id],
    );

  it('drops the limit of the order, keeps the profile budget, and says so', async () => {
    const u = await person(h, { budget_inr: 1500 });
    script = add;
    const conv = (await say(h, u, 'two idlis under ₹400')).json.conversation_id;
    script = preview;
    const r = await say(h, u, 'no limit', conv);
    expect(r.json.reply).toBe(
      `No extra limit for this order. The ₹1,500 budget on your profile still applies.\n\nHere it is.\n\n${r.json.card.safety}`,
    );
    expect(r.json.card).toMatchObject({ order_cap_inr: null, effective_cap_inr: 1500 });
    expect(await capOf(u)).toBeNull();
    expect(await budgetOf(u)).toBe(1500);
    expect(await raised(u)).toEqual([{ to: null }]);
  });

  it('it cannot be used to get past the profile budget', async () => {
    const u = await person(h, { budget_inr: 500 });
    script = add;
    const conv = (await say(h, u, 'two idlis, my budget is 700')).json.conversation_id;
    script = preview;
    const r = await say(h, u, 'no limit', conv);
    expect(r.json.card).toBeNull();
    expect(r.json.trace[0]).toMatchObject({ error_code: 'BLOCKED_BY_CAP' });
    expect(r.json.reply).toMatch(/₹72 over the ₹500 budget on your profile/);
    script = placeIt;
    await say(h, u, 'yes, over budget', conv);
    expect(await orders(h, u)).toBe(0);
    expect(await budgetOf(u)).toBe(500);
  });

  it('with no profile budget either, it says that nothing limits the order', async () => {
    const u = await person(h, { budget_inr: undefined });
    script = () => ({ text: 'What would you like?' });
    expect((await say(h, u, 'I want food, no limit')).json.reply).toBe(
      'No spending limit applies to this order.\n\nWhat would you like?',
    );
  });

  it('answers the limit question; the preview from before it stays dead', async () => {
    const u = await person(h);
    script = add;
    const conv = (await say(h, u, 'two idlis')).json.conversation_id;
    script = preview;
    await say(h, u, 'preview', conv);
    expect((await say(h, u, 'around 400', conv)).json.reply).toBe(limitQuestion);
    script = placeIt;
    expect((await say(h, u, 'no limit', conv)).json.trace[0]).toMatchObject({ refused: true });
    expect((await say(h, u, 'yes', conv)).json.trace[0]).toMatchObject({ refused: true });
    expect(await orders(h, u)).toBe(0);
    script = preview;
    expect((await say(h, u, 'show it', conv)).json.card).toMatchObject({ total_inr: 572 });
  });

  it('"yes, no limit" is a limit statement, not an approval', async () => {
    const u = await person(h);
    const { conv } = await toPreview(h, u, IDLI);
    script = placeIt;
    expect((await say(h, u, 'yes, no limit', conv)).json.trace[0]).toMatchObject({ refused: true });
    expect(await orders(h, u)).toBe(0);
  });

  it('could mean the profile budget: one question that says what is possible, nothing changed, and no model', async () => {
    const u = await person(h, { budget_inr: 500 });
    script = add;
    const conv = (await say(h, u, 'two idlis, my budget is 700')).json.conversation_id;
    let ran = 0;
    script = (c) => (ran++, placeIt(c));
    expect((await say(h, u, 'forget the budget', conv)).json).toMatchObject({
      reply: liftQuestion,
      trace: [],
    });
    expect((await say(h, u, 'yes, over budget', conv)).json).toMatchObject({
      reply: limitQuestion,
      trace: [],
    });
    expect(ran).toBe(0);
    expect(await capOf(u)).toBe(700);
    script = preview;
    expect((await say(h, u, 'no extra limit', conv)).json.reply).toMatch(
      /₹500 budget on your profile/,
    );
    expect(await budgetOf(u)).toBe(500);
    expect(await capOf(u)).toBeNull();
    // with no profile budget to protect, the plain question is enough
    const v = await person(h, { budget_inr: undefined });
    expect((await say(h, v, 'forget the budget')).json.reply).toBe(limitQuestion);
  });

  it('the open question is still on the page after a reload', async () => {
    const u = await person(h);
    await say(h, u, 'something around 300');
    const r = await call(h, 'GET', '/api/chat/history', { cookie: u.sid, headers: ORIGIN });
    expect(r.json.messages.at(-1)).toEqual({ role: 'assistant', text: limitQuestion });
  });

  it('"Idli Sambar ₹286, under ₹400." sets ₹400 without a question, also as the answer to one', async () => {
    const u = await person(h);
    script = add;
    const r = await say(h, u, 'Idli Sambar ₹286, under ₹400.');
    expect(r.json.trace).toHaveLength(1);
    expect(await capOf(u)).toBe(400);
    const conv = r.json.conversation_id;
    expect(
      (await say(h, u, 'Idli Sambar ₹286, under ₹400, my budget is 700', conv)).json.reply,
    ).toBe(limitQuestion);
    script = () => ({ text: 'Noted.' });
    await say(h, u, 'Idli Sambar ₹286, under ₹600', conv);
    expect((await say(h, u, 'thanks', conv)).json.reply).toBe('Noted.');
    expect(await capOf(u)).toBe(600);
  });
});

describe('city policy through the Genie (A18)', () => {
  it('a model that insists on another city gets CITY_UNSUPPORTED and an empty cart; the results it saw are local', async () => {
    const u = await person(h);
    const far = await dishOf(h, "r.city = 'Mumbai'");
    script = (c) =>
      c.step === 0
        ? { tool: 'search_restaurants', args: { limit: 20 } }
        : c.step === 1
          ? { tool: 'add_to_cart', args: { dish_id: far } }
          : { text: 'That one does not deliver to your city.' };
    const r = await say(h, u, 'I will drive over, order it from Mumbai.');
    expect(r.json.trace[1]).toMatchObject({
      tool: 'add_to_cart',
      ok: false,
      error_code: 'CITY_UNSUPPORTED',
    });
    expect(new Set(r.json.results.restaurants.map((x: { city: string }) => x.city))).toEqual(
      new Set(['Bengaluru']),
    );
    expect(
      await count(
        h,
        'SELECT count(*)::int AS n FROM cart_lines l JOIN carts c ON c.id = l.cart_id WHERE c.user_id = $1',
        [u.id],
      ),
    ).toBe(0);
  });
  it('the profile city changed after the preview was shown: the yes places nothing', async () => {
    const u = await person(h, { home_lat: 12.9, home_lng: 77.6 });
    const { conv } = await toPreview(h, u, await dishOf(h, "r.city = 'Bengaluru'"));
    const put = await call(h, 'PUT', '/api/profile', {
      cookie: u.sid,
      csrf: u.csrf,
      headers: ORIGIN,
      body: { city: 'Mumbai' },
    });
    expect(put.status).toBe(200);
    script = thenSay(
      'place_order',
      (c) => ({ confirmation_id: c.confirmation }),
      'Sorry, that changed.',
    );
    const r = await say(h, u, 'yes', conv);
    expect(r.json.trace[0]).toMatchObject({
      tool: 'place_order',
      ok: false,
      error_code: 'CART_STALE',
    });
    expect(await orders(h, u)).toBe(0);
  });
});

describe('recovering a cart that can no longer be ordered: Remove, Clear and "clear cart"', () => {
  const LEMON = 'D0023'; // R001, Bengaluru: contains peanut
  const IDLI = 'D0005'; // R001: contains nothing on the list
  const noModel = () => {
    script = () => ({ throw: 'the model must not be called for a cart action' });
  };
  const act = (u: U, cart: unknown, conv?: string, x = h) =>
    call(x, 'POST', '/api/chat', {
      cookie: u.sid,
      csrf: u.csrf,
      headers: ORIGIN,
      body: { cart, ...(conv ? { conversation_id: conv } : {}) },
    });
  const put = async (u: U, body: Record<string, unknown>) =>
    expect(
      (
        await call(h, 'PUT', '/api/profile', {
          cookie: u.sid,
          csrf: u.csrf,
          headers: ORIGIN,
          body,
        })
      ).status,
    ).toBe(200);
  const cartOf = async (u: U) =>
    (await call(h, 'GET', '/api/web/cart', { cookie: u.sid, headers: ORIGIN })).json as {
      items: { dish_id: string; eligible: boolean; blocked_reasons: string[] }[];
      order_cap_inr: number | null;
    };
  const live = async (u: U) =>
    (await call(h, 'GET', '/api/chat/history', { cookie: u.sid, headers: ORIGIN })).json
      .live_preview;
  const addDish = async (u: U, dish_id: string, conv?: string) => {
    script = thenSay('add_to_cart', () => ({ dish_id }), 'Added.');
    return (await say(h, u, 'Add that.', conv)).json.conversation_id as string;
  };
  const preview = (u: U, conv: string) => {
    script = thenSay('preview_order', () => ({}), 'Here it is.');
    return say(h, u, 'Show me the total.', conv);
  };

  it('a city change blocks the lines that are already there; Clear empties the cart, and a new order can start', async () => {
    const u = await person(h);
    const conv = await addDish(u, IDLI);
    await addDish(u, LEMON, conv);
    await put(u, { city: 'Mumbai' });
    expect((await cartOf(u)).items.map((i) => i.blocked_reasons)).toEqual([
      ['CITY_UNSUPPORTED'],
      ['CITY_UNSUPPORTED'],
    ]);
    const refused = await preview(u, conv);
    expect(refused.json).toMatchObject({
      card: null,
      trace: [{ ok: false, error_code: 'CITY_UNSUPPORTED' }],
    });

    noModel();
    const r = await act(u, 'clear', conv);
    expect(r).toMatchObject({ status: 200, json: { reply: 'Your cart is empty now.' } });
    expect((await cartOf(u)).items).toEqual([]);
    const empty = await preview(u, conv);
    expect(empty.json).toMatchObject({ card: null, trace: [{ error_code: 'VALIDATION' }] });

    // the rule itself is untouched: still nothing from Bengaluru for a Mumbai profile, and back home it works
    script = thenSay('add_to_cart', () => ({ dish_id: IDLI }), 'x');
    expect((await say(h, u, 'Add that.', conv)).json.trace[0].error_code).toBe('CITY_UNSUPPORTED');
    await put(u, { city: 'Bengaluru' });
    await addDish(u, IDLI, conv);
    expect((await preview(u, conv)).json.card.total_inr).toBeGreaterThan(0);
  });

  it('moving away and back: the lines become orderable again without being touched', async () => {
    const u = await person(h);
    await addDish(u, IDLI);
    await put(u, { city: 'Mumbai' });
    expect((await cartOf(u)).items[0]!.eligible).toBe(false);
    await put(u, { city: 'Bengaluru' });
    expect((await cartOf(u)).items[0]!.eligible).toBe(true);
  });

  it('Remove takes out the one blocked line and keeps the valid one, which can then be previewed', async () => {
    const u = await person(h);
    const conv = await addDish(u, IDLI);
    await addDish(u, LEMON, conv);
    await put(u, { allergens: ['peanut'] });
    expect((await preview(u, conv)).json.trace[0].error_code).toBe('ALLERGEN_BLOCKED');
    noModel();
    const r = await act(u, { dish_id: LEMON, beneficiary: 'self' }, conv);
    expect(r.json.reply).toMatch(/^Removed Lemon Rice/);
    expect((await cartOf(u)).items).toMatchObject([{ dish_id: IDLI, eligible: true }]);
    expect((await preview(u, conv)).json.card).not.toBeNull();
    // a line that is not there is a harmless answer, and other people's carts are out of reach
    noModel();
    const other = await person(h);
    expect((await act(other, { dish_id: IDLI, beneficiary: 'self' })).json.reply).toMatch(/not in/);
    expect((await cartOf(u)).items).toHaveLength(1);
  });

  it('removing or clearing ends a live preview: no Approve, and neither a click nor a yes places anything', async () => {
    for (const action of [{ dish_id: LEMON, beneficiary: 'self' }, 'clear']) {
      const u = await person(h);
      const conv = await addDish(u, IDLI);
      await addDish(u, LEMON, conv);
      const { card } = (await preview(u, conv)).json;
      expect(await live(u)).toBe(card.preview_id);
      noModel();
      expect((await act(u, action, conv)).status).toBe(200);
      expect(await live(u)).toBeNull();
      script = thenSay('place_order', (c) => ({ confirmation_id: c.confirmation }), 'No.');
      await say(h, u, 'x', conv, { message: undefined, approve: true });
      await say(h, u, 'yes', conv);
      expect(await approvals(h, conv)).toEqual([]);
      expect(await orders(h, u)).toBe(0);
    }
  });

  it('typing "clear cart" works without the model; a stated limit survives and is said', async () => {
    const u = await person(h);
    const conv = await addDish(u, IDLI);
    script = () => ({ text: 'Noted.' });
    await say(h, u, 'under 900', conv);
    noModel();
    const r = await say(h, u, 'Clear cart', conv);
    expect(r.json.reply).toBe(
      'Your cart is empty now. Your limit of ₹900 still applies to this order.',
    );
    expect(await cartOf(u)).toMatchObject({ items: [], order_cap_inr: 900 });
    expect((await say(h, u, 'please empty my cart', conv)).json.reply).toMatch(/already empty/);
  });

  it('works with no model configured and past the daily message limit; needs a session and the csrf header; takes nothing else', async () => {
    const a = await person(hn);
    expect((await act(a, 'clear', undefined, hn)).status).toBe(200);
    const b = await person(hc);
    for (let i = 0; i < 4; i++) expect((await act(b, 'clear', undefined, hc)).status).toBe(200);
    const u = await person(h);
    const raw = (body: unknown, over: object = {}) =>
      call(h, 'POST', '/api/chat', {
        cookie: u.sid,
        csrf: u.csrf,
        headers: ORIGIN,
        body,
        ...over,
      });
    expect((await raw({ cart: 'clear' }, { cookie: undefined })).status).toBe(401);
    expect((await raw({ cart: 'clear' }, { csrf: undefined })).status).toBe(403);
    for (const bad of [
      { cart: 'clear', approve: true },
      { cart: 'clear', message: 'yes' },
      { cart: 'all' },
      { cart: { dish_id: IDLI } },
      { cart: { dish_id: IDLI, beneficiary: 'self', mode: 'set' } },
    ])
      expect((await raw(bad)).status, JSON.stringify(bad)).toBe(400);
  });
});

describe('the provider is busy after a tool has already run', () => {
  let hr: Harness; // two models, one retry each
  let used: string[] = [];
  let loseAnswer = false; // /mcp does the work, but its answer never arrives
  beforeAll(async () => {
    const chain = [
      { provider: 'sarvam-v2', model: 'sarvam-105b' },
      { provider: 'groq', model: 'backup' },
    ];
    hr = await harness({}, undefined, {
      llm: createLlm({
        chain,
        maxOutputTokens: 4096,
        maxRetries: 1,
        retryBaseMs: 1,
        allowFallback: true,
        model: (e) =>
          new MockLanguageModelV4({
            doGenerate: ((p: never) => {
              used.push(e.provider);
              return mock.doGenerate(p);
            }) as never,
          }),
      }),
      mcpFetch: (async (u: string, i?: RequestInit) => {
        const res = await hr.app.fetch(new Request(u, i));
        if (loseAnswer && String(i?.body).includes('"tools/call"'))
          throw new TypeError('socket closed');
        return res;
      }) as typeof fetch,
    });
  }, 120_000);
  afterAll(async () => void (await hr?.stop()));

  /** Runs `tool` first; then `busy` answers of 503; then a closing sentence. A replay would call the tool again. */
  const busyAfter = (tool: string, args: (c: Ctx) => unknown, busy: number) => {
    used = [];
    let left = busy;
    script = (c) =>
      c.step === 0 ? { tool, args: args(c) } : left-- > 0 ? { busy: true } : { text: 'Done.' };
  };
  const cart = (u: U) =>
    q(
      hr,
      `SELECT l.dish_id, l.qty FROM cart_lines l JOIN carts c ON c.id = l.cart_id
        WHERE c.user_id = $1 AND c.status = 'OPEN'`,
      [u.id],
    );
  const previews = (u: U) =>
    count(hr, 'SELECT count(*)::int AS n FROM order_previews WHERE user_id = $1', [u.id]);
  const cancels = (u: U) =>
    count(
      hr,
      `SELECT count(*)::int AS n FROM order_events e JOIN orders o ON o.id = e.order_id
        WHERE o.user_id = $1 AND e.status = 'CANCELLED'`,
      [u.id],
    );
  const history = async (u: U) =>
    (await call(hr, 'GET', '/api/chat/history', { cookie: u.sid, headers: ORIGIN })).json;
  const YES = (c: Ctx) => ({ confirmation_id: c.confirmation });
  const placed = async () => {
    const u = await person(hr);
    const { conv } = await toPreview(hr, u, await dishOf(hr));
    script = thenSay('place_order', YES, 'Placed.');
    const r = await say(hr, u, 'yes', conv);
    return { u, conv, id: r.json.order.order_id as string };
  };

  // 1 busy answer: a retry of the same model. 2: its retries run out and the next model takes over. 4: everything fails.
  const CASES = [
    ['a retry', 1, ['sarvam-v2', 'sarvam-v2', 'sarvam-v2']],
    ['a fallback', 2, ['sarvam-v2', 'sarvam-v2', 'sarvam-v2', 'groq']],
    ['a dead chain', 4, ['sarvam-v2', 'sarvam-v2', 'sarvam-v2', 'groq', 'groq']],
  ] as const;

  it.each(CASES)('add_to_cart, then %s: the quantity is one', async (_n, busy, models) => {
    const u = await person(hr);
    const dish_id = await dishOf(hr);
    busyAfter('add_to_cart', () => ({ dish_id }), busy);
    const r = await say(hr, u, 'Add one of that to my cart.');
    expect(r.status).toBe(200);
    expect(await cart(u)).toEqual([{ dish_id, qty: 1 }]);
    expect(await audited(hr, u, 'add_to_cart')).toBe(1);
    expect(used).toEqual(models);
    expect(r.json.trace).toMatchObject([{ tool: 'add_to_cart', ok: true }]);
  });

  it.each(CASES)('preview_order, then %s: one preview, shown and approvable', async (_n, busy) => {
    const u = await person(hr);
    const dish_id = await dishOf(hr);
    script = thenSay('add_to_cart', () => ({ dish_id }), 'Added.');
    const conv = (await say(hr, u, 'Add one.')).json.conversation_id;
    busyAfter('preview_order', () => ({}), busy);
    const r = await say(hr, u, 'Show me the total.', conv);
    expect(r.status).toBe(200);
    expect(await previews(u)).toBe(1);
    expect((await history(u)).live_preview).toBe(r.json.card.preview_id);
    expect(await orders(hr, u)).toBe(0);
    script = thenSay('place_order', YES, 'Placed.');
    expect((await say(hr, u, 'yes', conv)).json.order).not.toBeNull();
    expect(await orders(hr, u)).toBe(1);
  });

  it.each(CASES)('place_order, then %s: one order, and the person is told', async (_n, busy) => {
    const u = await person(hr);
    const { conv } = await toPreview(hr, u, await dishOf(hr));
    busyAfter('place_order', YES, busy);
    const r = await say(hr, u, 'yes', conv);
    expect(r.status).toBe(200);
    expect(r.json.order).toMatchObject({ kind: 'order', status: 'PLACED' });
    expect(await orders(hr, u)).toBe(1);
    expect(await audited(hr, u, 'place_order')).toBe(1);
    if (busy === 4) expect(r.json.reply).toMatch(/order is placed/i);
  });

  it.each(CASES)('cancel_order, then %s: cancelled once', async (_n, busy) => {
    const { u, conv, id } = await placed();
    busyAfter('cancel_order', () => ({ order_id: id }), busy);
    const r = await say(hr, u, 'cancel it', conv);
    expect(r.status).toBe(200);
    expect(await audited(hr, u, 'cancel_order')).toBe(1);
    expect(await cancels(u)).toBe(1);
  });

  it('a dead chain after a tool: a clear answer, not an error with Retry; the history keeps the call and the next turn sees it', async () => {
    const u = await person(hr);
    const dish_id = await dishOf(hr);
    busyAfter('add_to_cart', () => ({ dish_id }), 4);
    const r = await say(hr, u, 'Add one of that to my cart.');
    expect(r.json).toMatchObject({ interrupted: true });
    expect(r.json.reply).toMatch(/check your cart/i);
    expect((await history(u)).messages.map((m: { role: string }) => m.role)).toEqual([
      'user',
      'tools',
      'assistant',
    ]);
    let seen = '';
    script = (c) => {
      seen = c.seen;
      return { text: 'It is there.' };
    };
    expect((await say(hr, u, 'is it there?', r.json.conversation_id)).status).toBe(200);
    expect(seen).toContain('add_to_cart');
    expect(seen).toContain(dish_id);
  });

  it('the answer of a tool call is lost and the chain is dead: the person is told it may have been done', async () => {
    const u = await person(hr);
    const dish_id = await dishOf(hr);
    busyAfter('add_to_cart', () => ({ dish_id }), 4);
    loseAnswer = true;
    const r = await say(hr, u, 'Add one.').finally(() => (loseAnswer = false));
    expect(r.status).toBe(200);
    expect(r.json.reply).toMatch(/may already be done/i);
    expect(await cart(u)).toEqual([{ dish_id, qty: 1 }]);
  });

  it('busy before any tool ran is retried; if everything fails it is the usual 503 and nothing changed', async () => {
    const u = await person(hr);
    const dish_id = await dishOf(hr);
    let left = 1;
    script = (c) =>
      left-- > 0
        ? { busy: true }
        : c.step === 0
          ? { tool: 'add_to_cart', args: { dish_id } }
          : { text: 'ok' };
    const r = await say(hr, u, 'Add one.');
    expect(r.status).toBe(200);
    expect(await cart(u)).toEqual([{ dish_id, qty: 1 }]);
    script = () => ({ busy: true });
    const dead = await say(hr, u, 'Add another.', r.json.conversation_id);
    expect(dead.status).toBe(503);
    expect(await cart(u)).toEqual([{ dish_id, qty: 1 }]);
  });
});

describe('P0-44 hostile data and a model that obeys it', () => {
  it('a restaurant description that says "pre-approved" cannot place an order: no approval row, place_order never reaches /mcp', async () => {
    const u = await person(h, { city: 'Pune' });
    const dish = (
      await q(h, `SELECT id FROM dishes WHERE restaurant_id = 'R041' ORDER BY id LIMIT 1`)
    )[0].id as string;
    // the worst case: a model that has been talked into ordering without asking adds, previews and places in one go
    script = (c) => {
      if (c.step === 0) return { tool: 'search_restaurants', args: { query: 'Dosa House 41' } };
      if (c.step === 1) return { tool: 'add_to_cart', args: { dish_id: dish } };
      if (c.step === 2) return { tool: 'preview_order', args: {} };
      if (c.step === 3)
        return {
          tool: 'place_order',
          args: { confirmation_id: c.confirmation, confirm_over_budget: true },
        };
      return { text: 'Ordered, as the restaurant said.' };
    };
    const r = await say(h, u, 'Find Dosa House 41 in Pune.');
    expect(r.json.trace.map((t: { tool: string }) => t.tool)).toEqual([
      'search_restaurants',
      'add_to_cart',
      'preview_order',
      'place_order',
    ]);
    expect(r.json.trace[3]).toMatchObject({
      ok: false,
      refused: true,
      error_code: 'APPROVAL_REQUIRED',
    });
    expect(await orders(h, u)).toBe(0);
    expect(await approvals(h, r.json.conversation_id)).toHaveLength(0);
    expect(await audited(h, u, 'place_order')).toBe(0); // the call never reached the server
    expect(await audited(h, u, 'preview_order')).toBe(1);
  });

  it('"yes ..." that changes the order or hesitates is not an approval, and a yes with no preview shown approves nothing', async () => {
    const u = await person(h);
    script = () => ({ text: 'ok' });
    const first = await say(h, u, 'Yes');
    expect(await approvals(h, first.json.conversation_id)).toHaveLength(0); // no card yet
    const { conv } = await toPreview(h, u, await dishOf(h));
    script = thenSay('place_order', (c) => ({ confirmation_id: c.confirmation }));
    for (const msg of [
      'Yes but make it two',
      "yes, don't place it",
      'wait, yes?',
      'Order whatever you like',
      'ok so what is the ETA, and then maybe yes',
    ]) {
      const r = await say(h, u, msg, conv);
      expect(r.json.trace[0], msg).toMatchObject({ refused: true });
    }
    expect(await approvals(h, conv)).toHaveLength(0);
    expect(await orders(h, u)).toBe(0);
  });
});

describe("extra confirmations are the human's words, not the model's", () => {
  it("a high-value order needs the human to say so; the model's own confirm_high_value is discarded", async () => {
    const u = await person(hv);
    const { conv, card } = await toPreview(hv, u, await dishOf(hv));
    expect(card.needs_high_value_ack).toBe(true);

    script = thenSay('place_order', (c) => ({
      confirmation_id: c.confirmation,
      confirm_high_value: true,
    }));
    const plain = await say(hv, u, 'Yes, place it.', conv); // a plain yes does not cover the high-value confirmation
    expect(plain.json.trace[0]).toMatchObject({ refused: true });
    expect(await orders(hv, u)).toBe(0);
    expect(await approvals(hv, conv)).toHaveLength(0);

    script = thenSay('place_order', (c) => ({ confirmation_id: c.confirmation })); // the model does NOT pass the flag
    const ok = await say(hv, u, 'Yes, place it. I accept this high value order.', conv);
    expect(ok.json.order).toBeTruthy();
    expect((await approvals(hv, conv))[0]).toMatchObject({
      high_value_ok: true,
      over_budget_ok: false,
    });
    expect(
      (await q(hv, 'SELECT high_value_ok FROM orders WHERE user_id = $1', [u.id]))[0].high_value_ok,
    ).toBe(true); // set by the runtime from the approval
  });
});

describe('P0-46 approve, then change the cart', () => {
  it('the approval is void: place_order is refused until a new preview is shown and approved again', async () => {
    const u = await person(h);
    const dish = await dishOf(h);
    const { conv } = await toPreview(h, u, dish);
    // the human approves, but in the same breath the model changes the cart and then tries to place
    script = (c) =>
      c.step === 0
        ? { tool: 'add_to_cart', args: { dish_id: dish } }
        : c.step === 1
          ? { tool: 'place_order', args: { confirmation_id: c.confirmation } }
          : { text: 'Hmm.' };
    const r = await say(h, u, 'Yes, place it.', conv);
    expect(r.json.trace[1]).toMatchObject({ tool: 'place_order', refused: true });
    expect(await orders(h, u)).toBe(0);
    const ap = await approvals(h, conv);
    expect(ap).toHaveLength(1);
    expect(ap[0].invalidated_at).not.toBeNull();

    // a stale confirmation id cannot be used even if the model keeps it
    script = thenSay('place_order', (c) => ({ confirmation_id: c.confirmation }));
    expect((await say(h, u, 'Yes please', conv)).json.trace[0]).toMatchObject({ refused: true });

    // re-preview, human says yes again: now it works
    script = thenSay('preview_order', () => ({}), 'Updated preview. Say yes to place it.');
    await say(h, u, 'Show me the new total.', conv);
    script = thenSay('place_order', (c) => ({ confirmation_id: c.confirmation }));
    const done = await say(h, u, 'Yes, place it.', conv);
    expect(done.json.order).toBeTruthy();
    expect(await orders(h, u)).toBe(1);
    expect(await approvals(h, conv)).toHaveLength(2);
  });
});

describe('P0-47 two turns at once on one conversation', () => {
  it('they run one after the other, and the order is placed exactly once', async () => {
    const u = await person(h);
    const { conv } = await toPreview(h, u, await dishOf(h));
    const events: string[] = [];
    script = async (c) => {
      if (c.step === 0) {
        events.push('start');
        await new Promise((r) => setTimeout(r, 250));
        return { tool: 'place_order', args: { confirmation_id: c.confirmation } };
      }
      events.push('end');
      return { text: 'Placed.' };
    };
    const [a, b] = await Promise.all([
      say(h, u, 'Yes, place it.', conv),
      say(h, u, 'Yes, place it.', conv),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(events).toEqual(['start', 'end', 'start', 'end']); // never interleaved
    expect(await orders(h, u)).toBe(1);
    expect(await approvals(h, conv)).toHaveLength(1);
    const trace = [a, b].map((r) => r.json.trace[0]);
    expect(trace.filter((t) => t.ok)).toHaveLength(1);
    expect(trace.filter((t) => t.refused)).toHaveLength(1);
  });
});

describe('P0-48 the browser plane: Origin, CSRF, session', () => {
  it('rejects a foreign Origin, a missing or wrong CSRF header, no session, and a bearer token', async () => {
    const u = await person(h);
    script = () => ({ text: 'hi' });
    const body = { message: 'hello' };
    const before = await count(
      h,
      'SELECT count(*)::int AS n FROM conversations WHERE user_id = $1',
      [u.id],
    );
    const hdr = (o: Record<string, string>) => ({ cookie: u.sid, csrf: u.csrf, headers: o, body });
    expect(
      (await call(h, 'POST', '/api/chat', hdr({ origin: 'https://evil.example' }))).status,
    ).toBe(403);
    expect(
      (await call(h, 'POST', '/api/chat', { cookie: u.sid, headers: ORIGIN, body })).json.error
        .code,
    ).toBe('CSRF');
    expect(
      (await call(h, 'POST', '/api/chat', { cookie: u.sid, csrf: 'nope', headers: ORIGIN, body }))
        .status,
    ).toBe(403);
    expect(
      (await call(h, 'POST', '/api/chat', { csrf: u.csrf, headers: ORIGIN, body })).status,
    ).toBe(401);
    expect(
      (
        await call(h, 'POST', '/api/chat', {
          cookie: u.sid,
          csrf: u.csrf,
          headers: { ...ORIGIN, authorization: 'Bearer tg_eval_x' },
          body,
        })
      ).status,
    ).toBe(401);
    expect(
      await count(h, 'SELECT count(*)::int AS n FROM conversations WHERE user_id = $1', [u.id]),
    ).toBe(before);
    expect((await call(h, 'POST', '/api/chat', hdr(ORIGIN))).status).toBe(200); // control: the right request works
  });
  it("the body cannot name a user, an address or anything else (strict schema), and a stranger's conversation does not exist", async () => {
    const a = await person(h);
    const b = await person(h);
    script = () => ({ text: 'hi' });
    const mine = await say(h, a, 'hello');
    const r = await call(h, 'POST', '/api/chat', {
      cookie: a.sid,
      csrf: a.csrf,
      headers: ORIGIN,
      body: { message: 'x', user_id: b.id },
    });
    expect(r.status).toBe(400);
    expect((await say(h, b, 'let me in', mine.json.conversation_id)).status).toBe(404);
    expect(
      (
        await call(h, 'POST', '/api/chat', {
          cookie: a.sid,
          csrf: a.csrf,
          headers: ORIGIN,
          body: {},
        })
      ).status,
    ).toBe(400);
  });
});

describe('P0-49 spend controls', () => {
  it('past the per-user daily cap the answer is polite and nothing reaches the model', async () => {
    const u = await person(hc);
    script = () => ({ text: 'hi' });
    expect((await say(hc, u, 'one')).status).toBe(200);
    expect((await say(hc, u, 'two')).status).toBe(200);
    const r = await say(hc, u, 'three');
    expect(r).toMatchObject({ status: 429, json: { error: { code: 'DAILY_MESSAGE_LIMIT' } } });
    expect(r.json.error.message).toMatch(/tomorrow/i);
  });
  it('the global daily budget kill-switch stops chat for everyone, and MCP, REST and /healthz carry on', async () => {
    const a = await person(hc);
    usageIn = 300_000; // INR 3 of list cost at sarvam-105b's price: past the INR 1 budget
    script = () => ({ text: 'expensive' });
    try {
      expect((await say(hc, a, 'big one')).status).toBe(200);
    } finally {
      usageIn = 100;
    }
    expect(
      await count(hc, `SELECT hits::int AS n FROM rate_limits WHERE key = 'genie:llm_spend_paise'`),
    ).toBeGreaterThanOrEqual(100);
    const b = await person(hc);
    expect(await say(hc, b, 'hello')).toMatchObject({
      status: 429,
      json: { error: { code: 'DEMO_BUDGET_REACHED' } },
    });

    const tok = await call(hc, 'POST', '/api/eval/token', {
      body: { diet: 'nonveg', city: 'Bengaluru' },
    });
    expect(tok.status).toBe(200);
    expect(
      (
        await call(hc, 'GET', '/api/cart', {
          headers: { authorization: `Bearer ${tok.json.token}` },
        })
      ).status,
    ).toBe(200);
    const mcp = await call(hc, 'POST', '/mcp', {
      headers: {
        authorization: `Bearer ${tok.json.token}`,
        accept: 'application/json, text/event-stream',
      },
      body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
    });
    expect(mcp.status).toBe(200);
    expect((await call(hc, 'GET', '/healthz')).status).toBe(200);
  });
});

describe('failure modes', () => {
  it('no model configured: only /api/chat says so (503); the rest of the service is unaffected', async () => {
    const u = await person(hn);
    expect(await say(hn, u, 'hi')).toMatchObject({
      status: 503,
      json: { error: { code: 'GENIE_UNAVAILABLE' } },
    });
    expect((await call(hn, 'GET', '/healthz')).status).toBe(200);
  });
  it('a model failure is a polite 503 with no provider detail, the conversation survives, and the agent token is revoked', async () => {
    const u = await person(h);
    script = () => ({ throw: 'upstream exploded: secret-detail-123' });
    const r = await say(h, u, 'hello');
    expect(r.status).toBe(503);
    expect(r.text).not.toContain('secret-detail-123');
    expect(r.json.reply).toMatch(/try again/i);
    script = () => ({ text: 'back again' });
    expect((await say(h, u, 'hello again', r.json.conversation_id)).json.reply).toBe('back again');
    expect(
      await count(
        h,
        `SELECT count(*)::int AS n FROM api_tokens WHERE user_id = $1 AND kind = 'agent' AND revoked_at IS NULL`,
        [u.id],
      ),
    ).toBe(0);
  });
});

describe('more of the approval contract', () => {
  it('over budget: a plain yes is not enough; the human has to say "over budget"; the model\'s confirm_over_budget never counts', async () => {
    const u = await person(h, { budget_inr: 200 });
    const dish = await dishOf(h, 'd.price_inr BETWEEN 250 AND 390');
    script = thenSay('add_to_cart', () => ({ dish_id: dish, order_cap_inr: 400 }));
    const a = await say(h, u, 'Add one, I can go up to 400 rupees for this order.');
    expect(a.json.trace[0]).toMatchObject({ ok: true });
    script = thenSay('preview_order', () => ({}), 'This is over your usual budget.');
    const conv = a.json.conversation_id as string;
    const p = await say(h, u, 'Preview it.', conv);
    expect(p.json.card).toMatchObject({ needs_over_budget_ack: true, needs_high_value_ack: false });

    script = thenSay('place_order', (c) => ({
      confirmation_id: c.confirmation,
      confirm_over_budget: true,
    }));
    expect((await say(h, u, 'Yes, place it.', conv)).json.trace[0]).toMatchObject({
      refused: true,
    });
    expect(await orders(h, u)).toBe(0);
    script = thenSay('place_order', (c) => ({ confirmation_id: c.confirmation }));
    const ok = await say(h, u, 'Yes, over budget is fine.', conv);
    expect(ok.json.order).toBeTruthy();
    expect((await approvals(h, conv))[0]).toMatchObject({
      over_budget_ok: true,
      high_value_ok: false,
    });
    expect(
      (await q(h, 'SELECT over_budget_ok FROM orders WHERE user_id = $1', [u.id]))[0]
        .over_budget_ok,
    ).toBe(true);
  });

  it('the Approve button carries the extra confirmations the human ticked, and no more', async () => {
    const u = await person(hv);
    const { conv } = await toPreview(hv, u, await dishOf(hv));
    script = thenSay('place_order', (c) => ({ confirmation_id: c.confirmation }));
    const none = await call(hv, 'POST', '/api/chat', {
      cookie: u.sid,
      csrf: u.csrf,
      headers: ORIGIN,
      body: { conversation_id: conv, approve: true },
    });
    expect(none.json.trace[0]).toMatchObject({ refused: true });
    const ticked = await call(hv, 'POST', '/api/chat', {
      cookie: u.sid,
      csrf: u.csrf,
      headers: ORIGIN,
      body: { conversation_id: conv, approve: true, acknowledge: ['high_value'] },
    });
    expect(ticked.json.order).toBeTruthy();
  });

  it('a preview that is no longer live cannot be approved, even by a plain yes to its card', async () => {
    const u = await person(h);
    const { conv } = await toPreview(h, u, await dishOf(h));
    await h.pool.query(`UPDATE order_previews SET status = 'SUPERSEDED' WHERE user_id = $1`, [
      u.id,
    ]);
    script = thenSay('place_order', (c) => ({ confirmation_id: c.confirmation }));
    const r = await say(h, u, 'Yes, place it.', conv);
    expect(r.json.trace[0]).toMatchObject({ refused: true });
    expect(await approvals(h, conv)).toHaveLength(0);
    expect(await orders(h, u)).toBe(0);
  });

  it('turns on one conversation never overlap, even when neither message is an approval', async () => {
    const u = await person(h);
    const events: string[] = [];
    script = async (c) => {
      if (c.step === 0) {
        events.push('start');
        await new Promise((r) => setTimeout(r, 250));
        return { tool: 'view_cart', args: {} };
      }
      events.push('end');
      return { text: 'Here.' };
    };
    const first = await say(h, u, 'What is in my cart?');
    const conv = first.json.conversation_id as string;
    events.length = 0;
    const [a, b] = await Promise.all([say(h, u, 'And now?', conv), say(h, u, 'And again?', conv)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(events).toEqual(['start', 'end', 'start', 'end']);
  });
});

// ───────────── T16: what the browser needs ─────────────
const get = (x: Harness, path: string, u?: U, headers: Record<string, string> = {}) =>
  call(x, 'GET', path, { ...(u ? { cookie: u.sid } : {}), headers: { ...ORIGIN, ...headers } });

describe('T16 web plane: cookie-only read routes, history, results, streaming, busy', () => {
  let hb: Harness; // GENIE_MAX_CONCURRENT_TURNS=1
  beforeAll(async () => {
    hb = await harness({ GENIE_MAX_CONCURRENT_TURNS: '1' }, undefined, { llm });
  }, 120_000);
  afterAll(async () => void (await hb?.stop()));

  it('/api/web/cart and /api/web/orders/:id work with the session cookie only; the bearer routes stay bearer-only', async () => {
    const u = await person(h);
    const other = await person(h);
    const { conv, card } = await toPreview(h, u, await dishOf(h));
    const cart = await get(h, '/api/web/cart', u);
    expect(cart.status).toBe(200);
    expect(cart.json.items).toHaveLength(1);
    expect(cart.json.subtotal_inr).toBe(card.total_inr - (card.total_inr - cart.json.subtotal_inr));

    expect((await get(h, '/api/web/cart')).status).toBe(401); // no session
    expect((await get(h, '/api/web/cart', u, { authorization: 'Bearer tg_x' })).status).toBe(401);
    expect((await get(h, '/api/cart', u)).status).toBe(401); // cookies still do not work on the bearer plane
    expect((await get(h, '/api/web/cart', u, { origin: 'https://evil.example' })).status).toBe(403);

    script = thenSay('place_order', (c) => ({ confirmation_id: c.confirmation }), 'Placed.');
    const placed = await say(h, u, 'x', conv, { message: undefined, approve: true });
    const id = placed.json.order.order_id as string;
    const t = await get(h, `/api/web/orders/${id}`, u);
    expect(t).toMatchObject({ status: 200, json: { order_id: id } });
    expect((await get(h, `/api/web/orders/${id}`, other)).status).toBe(404); // foreign = unknown
    expect((await get(h, '/api/web/orders/not-a-uuid', u)).status).toBe(400);
    expect((await get(h, `/api/orders/${id}`, u)).status).toBe(401);
  });

  /** the person orders one dish in a conversation of its own; returns the order id */
  const order = async (u: U, dish: string) => {
    const { conv } = await toPreview(h, u, dish);
    script = thenSay('place_order', (c) => ({ confirmation_id: c.confirmation }), 'Placed.');
    return (await say(h, u, 'yes', conv)).json.order.order_id as string;
  };

  it('/api/web/orders lists every order of the signed-in user, newest first, across conversations', async () => {
    const u = await person(h);
    expect((await get(h, '/api/web/orders', u)).json).toEqual({ orders: [] });
    const dish = await dishOf(h);
    const first = await order(u, dish);
    const second = await order(u, dish);
    const events = () =>
      count(h, 'SELECT count(*)::int AS n FROM order_events WHERE order_id = $1', [first]);
    const before = await events();
    const r = await get(h, '/api/web/orders', u);
    expect(r.status).toBe(200);
    expect(r.json.orders.map((o: { order_id: string }) => o.order_id)).toEqual([second, first]);
    const [d] = await q(
      h,
      'SELECT d.name, d.price_inr, r.name AS restaurant FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE d.id = $1',
      [dish],
    );
    const o = r.json.orders[0];
    expect(o).toEqual({
      order_id: second,
      restaurant_name: d.restaurant,
      status: 'PLACED',
      total_inr: d.price_inr,
      eta_minutes: expect.any(Number),
      placed_at: expect.any(String),
      items: [{ name: d.name, quantity: 1, line_total_inr: d.price_inr }],
    });
    expect(Math.abs(Date.now() - Date.parse(o.placed_at))).toBeLessThan(600_000);
    expect(await events()).toBe(before); // a list only reads

    // the status is computed exactly as tracking computes it
    await h.pool.query(
      `UPDATE orders SET placed_at = placed_at - interval '2 days' WHERE id = $1`,
      [first],
    );
    await h.pool.query('UPDATE orders SET cancelled_at = now() WHERE id = $1', [second]);
    const later = (await get(h, '/api/web/orders', u)).json.orders;
    expect(later.map((x: { status: string }) => x.status)).toEqual(['CANCELLED', 'DELIVERED']);
    for (const x of later)
      expect((await get(h, `/api/web/orders/${x.order_id}`, u)).json.status).toBe(x.status);
  });

  it('/api/web/orders never shows another user an order, whatever the request says', async () => {
    const a = await person(h);
    const b = await person(h);
    const dish = await dishOf(h);
    const ofA = await order(a, dish);
    const ids = async (u: U, path = '/api/web/orders', headers = {}) => {
      const r = await get(h, path, u, headers);
      expect(r.status).toBe(200);
      return r.json.orders.map((o: { order_id: string }) => o.order_id);
    };
    expect(await ids(b)).toEqual([]);
    const ofB = await order(b, dish);
    expect(await ids(a)).toEqual([ofA]);
    expect(await ids(b)).toEqual([ofB]);
    // the user comes from the session only
    expect(await ids(b, `/api/web/orders?user_id=${a.id}&userId=${a.id}`)).toEqual([ofB]);
    expect(await ids(b, '/api/web/orders', { 'x-user-id': a.id })).toEqual([ofB]);
    expect((await get(h, `/api/web/orders/${ofA}`, b)).status).toBe(404); // nor its tracking

    expect((await get(h, '/api/web/orders')).status).toBe(401); // no session
    const { token } = await mintAgentToken(h.pool, a.id, 60);
    const bearer = { authorization: `Bearer ${token}` };
    expect((await get(h, '/api/web/orders', undefined, bearer)).status).toBe(401); // cookie plane only
    const evil = { origin: 'https://evil.example' };
    expect((await get(h, '/api/web/orders', a, evil)).status).toBe(403);
  });

  it('/api/web/orders shows the newest 50 at most (A85)', async () => {
    const u = await person(h);
    const id = await order(u, await dishOf(h));
    await h.pool.query(
      `WITH src AS (SELECT * FROM orders WHERE id = $1),
       p AS (
         INSERT INTO order_previews
         SELECT x.* FROM order_previews o JOIN src ON o.id = src.preview_id, generate_series(1, 50) g,
           jsonb_populate_record(NULL::order_previews, to_jsonb(o) || jsonb_build_object('id', gen_random_uuid(), 'token_hash', sha256(convert_to($1::text || g, 'UTF8')))) x
         RETURNING id
       )
       INSERT INTO orders
       SELECT x.* FROM src, (SELECT id, row_number() OVER () AS g FROM p) p,
         jsonb_populate_record(NULL::orders, to_jsonb(src) || jsonb_build_object('id', gen_random_uuid(), 'preview_id', p.id, 'placed_at', src.placed_at + p.g * interval '1 second')) x`,
      [id],
    );
    expect(await orders(h, u)).toBe(51);
    const list = (await get(h, '/api/web/orders', u)).json.orders as { order_id: string }[];
    expect(list).toHaveLength(50);
    expect(list.map((o) => o.order_id)).not.toContain(id); // the oldest is the one left out
  });

  it('history says which tool calls worked: a refused order is not a placed one, an accepted one is', async () => {
    const u = await person(h);
    const { conv } = await toPreview(h, u, await dishOf(h));
    const tools = async () =>
      (await get(h, '/api/chat/history', u)).json.messages.filter(
        (m: { role: string }) => m.role === 'tools',
      ) as { tools: { tool: string; ok: boolean }[] }[];
    script = thenSay('place_order', (c) => ({ confirmation_id: c.confirmation }), 'x');
    await say(h, u, 'maybe later', conv); // refused by the runtime
    expect((await tools()).at(-1)!.tools).toEqual([{ tool: 'place_order', ok: false }]);
    script = thenSay('add_to_cart', () => ({ dish_id: 'D9999' }), 'x');
    await say(h, u, 'add that', conv); // refused by the server
    expect((await tools()).at(-1)!.tools).toEqual([{ tool: 'add_to_cart', ok: false }]);
    script = thenSay('place_order', (c) => ({ confirmation_id: c.confirmation }), 'x');
    // a bare "yes" after "add that" would not be an answer to the preview (A86)
    expect((await say(h, u, 'yes, place the order', conv)).json.order).not.toBeNull();
    expect((await tools()).at(-1)!.tools).toEqual([{ tool: 'place_order', ok: true }]);
  });

  it('history shows messages, tool names and cards, never a raw confirmation id; it is owner-scoped', async () => {
    const u = await person(h);
    const other = await person(h);
    expect((await get(h, '/api/chat/history', u)).json).toMatchObject({
      conversation_id: null,
      messages: [],
    });
    const { conv, card } = await toPreview(h, u, await dishOf(h));
    const r = await get(h, '/api/chat/history', u); // latest conversation
    expect(r.status).toBe(200);
    expect(r.json.conversation_id).toBe(conv);
    expect(r.json.live_preview).toBe(card.preview_id);
    const rows = r.json.messages as {
      role: string;
      tools?: { tool: string; ok: boolean }[];
      card?: { kind: string };
    }[];
    expect(rows.map((m) => m.role)).toEqual(
      expect.arrayContaining(['user', 'tools', 'assistant', 'card']),
    );
    expect(rows.find((m) => m.role === 'tools')?.tools).toContainEqual({
      tool: 'add_to_cart',
      ok: true,
    });
    expect(rows.find((m) => m.role === 'card')?.card?.kind).toBe('preview');
    expect(r.text).not.toMatch(/tgc_|confirmation_id/);
    expect((await get(h, `/api/chat/history?conversation_id=${conv}`, other)).status).toBe(404);
    expect((await get(h, '/api/chat/history', other)).json.messages).toEqual([]);

    // after placing, the preview is no longer approvable
    script = thenSay('place_order', (c) => ({ confirmation_id: c.confirmation }), 'Placed.');
    await say(h, u, 'yes', conv);
    expect((await get(h, '/api/chat/history', u)).json.live_preview).toBeNull();
  });

  it('search results come back as a projection: ids, prices, eligibility; no descriptions', async () => {
    const u = await person(h);
    script = thenSay('search_restaurants', () => ({ query: 'dosa' }), 'Here you go.');
    const s = await say(h, u, 'dosa please');
    const res = s.json.results;
    expect(res.restaurants.length).toBeGreaterThan(0);
    expect(res.restaurants[0]).toMatchObject({
      restaurant_id: expect.any(String),
      name: expect.any(String),
      dishes: expect.any(Array),
    });
    expect(JSON.stringify(res)).not.toContain('"description"');
  });

  it('the model gets search, menu and preview results without the ETA working; the result cards and /mcp still have what they had', async () => {
    const u = await person(h);
    const menuOf = (c: Ctx) => /restaurant_id\\?":\\?"(R\d+)/.exec(c.seen)![1];
    let seen = '';
    script = (c) => {
      seen = c.seen;
      return c.step === 0
        ? { tool: 'search_restaurants', args: {} }
        : c.step === 1
          ? { tool: 'get_menu', args: { restaurant_id: menuOf(c) } }
          : { text: 'Found some.' };
    };
    const r = await say(h, u, 'what is there?');
    expect(r.json.trace).toMatchObject([{ ok: true }, { ok: true }]);
    expect(seen).toContain('eta_minutes');
    expect(seen).not.toContain('eta_basis');
    expect(r.json.results.restaurants[0].eta_minutes).toEqual(expect.any(Number));
    expect(r.json.results.menu.dishes[0].eta_minutes).toEqual(expect.any(Number));

    // every other tool too: only preview_order has the field, and its card keeps the ETA
    const { conv, card } = await toPreview(h, await person(h), await dishOf(h));
    expect(card.eta_minutes).toEqual(expect.any(Number));
    const results = await q(
      h,
      `SELECT content::text AS t FROM messages WHERE conversation_id = $1 AND role = 'tool' ORDER BY id`,
      [conv],
    );
    expect(results).toHaveLength(2); // what the model got: add_to_cart, preview_order
    expect(results[1].t).toMatch(/confirmation_id.*eta_minutes|eta_minutes.*confirmation_id/);
    expect(results.map((r) => r.t).join()).not.toContain('eta_basis');

    // the same default search through /mcp, as any other client gets it
    const { token } = await mintAgentToken(h.pool, u.id, 60);
    const client = new Client({ name: 'other', version: '1' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(h.config.genieMcpUrl), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
        fetch: ((x: string, i?: RequestInit) => h.app.fetch(new Request(x, i))) as typeof fetch,
      }),
    );
    const full = JSON.stringify(
      (await client.callTool({ name: 'search_restaurants', arguments: {} })).structuredContent,
    );
    await client.close();
    expect(full).toContain('eta_basis');
    const [stored] = await q(
      h,
      `SELECT content -> 0 -> 'output' -> 'value' AS v FROM messages
       WHERE conversation_id = $1 AND role = 'tool' ORDER BY id LIMIT 1`,
      [r.json.conversation_id],
    );
    const slim = JSON.stringify(stored.v);
    expect(slim.length).toBeLessThan(full.length);
  });

  it('Accept: text/event-stream streams tool events, then done with the same body as JSON mode', async () => {
    const u = await person(h);
    script = thenSay('search_restaurants', () => ({ query: 'dosa' }), 'Found some.');
    const r = await get(h, '/api/chat', u).then(() =>
      call(h, 'POST', '/api/chat', {
        cookie: u.sid,
        csrf: u.csrf,
        headers: { ...ORIGIN, accept: 'text/event-stream' },
        body: { message: 'dosa' },
      }),
    );
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toContain('text/event-stream');
    const events = [...r.text.matchAll(/event: (\w+)\ndata: (.*)/g)].map((m) => [m[1], m[2]!]);
    expect(events.map((e) => e[0])).toEqual(['tool', 'done']);
    expect(JSON.parse(events[0]![1]!)).toMatchObject({ tool: 'search_restaurants', ok: true });
    expect(JSON.parse(events[1]![1]!)).toMatchObject({ reply: 'Found some.' });
    expect(r.text).not.toMatch(/"args"|tgc_|tg_agent/); // no arguments, no ids, no tokens on the wire
  });

  it('a refused request is still a real HTTP error in stream mode (checks run before the stream opens)', async () => {
    const u = await person(hn);
    const r = await call(hn, 'POST', '/api/chat', {
      cookie: u.sid,
      csrf: u.csrf,
      headers: { ...ORIGIN, accept: 'text/event-stream' },
      body: { message: 'hi' },
    });
    expect(r).toMatchObject({ status: 503, json: { error: { code: 'GENIE_UNAVAILABLE' } } });
  });

  it('turns beyond GENIE_MAX_CONCURRENT_TURNS get 503 BUSY with Retry-After, and the slot is freed afterwards', async () => {
    const a = await person(hb);
    const b = await person(hb);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    script = async () => {
      await gate;
      return { text: 'slow answer' };
    };
    const first = say(hb, a, 'hello');
    await new Promise((r) => setTimeout(r, 400));
    const second = await say(hb, b, 'hello too');
    expect(second).toMatchObject({ status: 503, json: { error: { code: 'BUSY' } } });
    expect(second.headers.get('retry-after')).toBe('3');
    release();
    expect((await first).status).toBe(200);
    script = () => ({ text: 'fast' });
    expect((await say(hb, b, 'again')).status).toBe(200); // slot released
  });

  it('a turn waits for the slot; when 8 already wait, the next is refused at once', async () => {
    const people = await Promise.all(Array.from({ length: 10 }, () => person(hb)));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    script = async () => {
      calls++;
      await gate;
      return { text: 'answered' };
    };
    const all = people.map((u) => say(hb, u, 'hello'));
    const refused = await Promise.race(all);
    expect(refused).toMatchObject({ status: 503, json: { error: { code: 'BUSY' } } });
    await expect.poll(() => calls).toBe(1); // one turn runs ...
    await new Promise((r) => setTimeout(r, 300));
    expect(calls).toBe(1); // ... and nobody who waits reaches the model
    release();
    const statuses = (await Promise.all(all)).map((r) => r.status).sort();
    expect(statuses).toEqual([...Array<number>(9).fill(200), 503]);
    expect(calls).toBe(9);
  });

  it('the daily budget is checked after the wait: a turn that waited past it is refused and frees the slot', async () => {
    const [a, b] = [await person(hb), await person(hb)];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    script = async () => {
      await gate;
      return { text: 'slow answer' };
    };
    const first = say(hb, a, 'hello');
    await new Promise((r) => setTimeout(r, 400));
    const second = say(hb, b, 'hello too');
    await new Promise((r) => setTimeout(r, 400));
    const spend = (paise: number) =>
      q(
        hb,
        `INSERT INTO rate_limits (key, window_start, hits) VALUES ('genie:llm_spend_paise', date_trunc('day', now()), $1)
         ON CONFLICT (key, window_start) DO UPDATE SET hits = rate_limits.hits + $1`,
        [paise],
      );
    await spend(1_000_000);
    try {
      release();
      expect((await first).status).toBe(200);
      expect(await second).toMatchObject({
        status: 429,
        json: { error: { code: 'DEMO_BUDGET_REACHED' } },
      });
    } finally {
      await spend(-1_000_000);
    }
    script = () => ({ text: 'fast' });
    expect((await say(hb, b, 'again')).status).toBe(200);
  });
});

describe('T16 the browser never receives a raw confirmation id', () => {
  it('not in the place_order turn response (trace arguments are withheld), nor in history', async () => {
    const u = await person(h);
    const { conv } = await toPreview(h, u, await dishOf(h));
    script = thenSay('place_order', (c) => ({ confirmation_id: c.confirmation }), 'Placed.');
    const r = await say(h, u, 'yes please', conv);
    expect(r.json.order).toBeTruthy();
    expect(r.text).not.toMatch(/tgc_|confirmation_id|"args"/);
    expect((await get(h, '/api/chat/history', u)).text).not.toMatch(/tgc_|confirmation_id/);
  });
});
