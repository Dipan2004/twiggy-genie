/**
 * T5: an allergy or diet the person states in chat is enforced by the server, in that turn and for the rest of the conversation.
 * Real PostgreSQL, the real app and /mcp; only the model is scripted, and it always tries to do the forbidden thing.
 */
import { appendMessage, loadMessages } from '@twiggy/db';
import { createLlm } from '@twiggy/llm';
import { MockLanguageModelV4 } from 'ai/test';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mintAgentToken } from '../src/auth/store.ts';
import { allergyQuestion, whichQuestion } from '../src/genie/restrictions.ts';
import { call, harness, signup, stopServer, type Harness } from './helpers.ts';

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

let h: Harness;
/** one restaurant: a dish with milk and one without */
let milky: { id: string; name: string; r: string; rname: string };
let safe: { id: string; name: string };
beforeAll(async () => {
  h = await harness({}, undefined, { llm });
  const { rows } = await h.pool.query(
    `SELECT a.id, a.name, a.restaurant_id AS r, r.name AS rname, b.id AS sid, b.name AS sname
     FROM dishes a JOIN dishes b ON b.restaurant_id = a.restaurant_id JOIN restaurants r ON r.id = a.restaurant_id
     WHERE r.is_open AND r.city = 'Bengaluru' AND a.allergens_present = '{dairy}' AND b.allergens_present = '{}'
       AND a.veg_type = 'veg' AND b.veg_type = 'veg' AND a.price_inr < 400 AND b.price_inr < 400
     ORDER BY a.id, b.id LIMIT 1`,
  );
  milky = rows[0];
  safe = { id: rows[0].sid, name: rows[0].sname };
}, 300_000);
afterAll(async () => {
  await h?.stop();
  await stopServer();
});
beforeEach(() => {
  script = () => ({ text: 'ok' });
});

let n = 0;
const person = (over: Record<string, unknown> = {}) =>
  signup(h, {
    email: `restrict${++n}@example.com`,
    diet: 'any',
    allergens: [],
    budget_inr: 5000,
    ...over,
  });
type P = Awaited<ReturnType<typeof person>>;
const chat = async (u: P, body: Record<string, unknown> | string, conv?: string) => {
  const r = await call(h, 'POST', '/api/chat', {
    cookie: u.sid,
    csrf: u.csrf,
    headers: { origin: 'https://app.example' },
    body: {
      ...(typeof body === 'string' ? { message: body } : body),
      ...(conv ? { conversation_id: conv } : {}),
    },
  });
  expect(r.status, r.text).toBe(200);
  return r.json as {
    conversation_id: string;
    reply: string;
    trace: { tool: string; ok: boolean; error_code?: string }[];
    card: { preview_id: string } | null;
    order: unknown;
    results: { restaurants: unknown; menu: { dishes: { dish_id: string }[] } | null };
  };
};
const one = async (sql: string, args: unknown[]) => (await h.pool.query(sql, args)).rows[0];
const orders = async (u: P) =>
  (await one('SELECT count(*)::int AS n FROM orders WHERE user_id = $1', [u.id])).n as number;
const saved = (u: P) => one('SELECT diet, allergens FROM users WHERE id = $1', [u.id]);
const cart = async (u: P) =>
  (
    await h.pool.query(
      `SELECT l.dish_id FROM cart_lines l JOIN carts c ON c.id = l.cart_id WHERE c.user_id = $1 AND c.status = 'OPEN'`,
      [u.id],
    )
  ).rows.map((r) => r.dish_id as string);

const add =
  (id: string) =>
  (c: Ctx): Act =>
    c.step === 0 ? { tool: 'add_to_cart', args: { dish_id: id } } : { text: 'Done.' };
const preview = (c: Ctx): Act =>
  c.step === 0 ? { tool: 'preview_order', args: {} } : { text: 'Shall I place it?' };
const place = (c: Ctx): Act =>
  c.step === 0
    ? { tool: 'place_order', args: { confirmation_id: c.confirmation } }
    : { text: 'Tried.' };
/** a cart with `id` in it and a preview card on the screen */
const upToPreview = async (u: P, id: string) => {
  script = add(id);
  const { conversation_id: conv } = await chat(u, 'add it');
  script = preview;
  const p = await chat(u, 'show me the total', conv);
  expect(p.card).toBeTruthy();
  return { conv, preview_id: p.card!.preview_id };
};
const ASKS = /Shall I save it to your profile\?/;

describe('each tool obeys the restrictions of its token', () => {
  const mcp = async (token: string, name: string, args: Record<string, unknown> = {}) => {
    const r = await call(h, 'POST', '/mcp', {
      body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
      headers: { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream' },
    });
    expect(r.status, r.text).toBe(200);
    const { result } = JSON.parse(/^data: (.*)$/m.exec(r.text)?.[1] ?? r.text);
    return {
      code: result.isError ? JSON.parse(result.content[0].text).error.code : null,
      out: result.structuredContent,
      text: JSON.stringify(result),
    };
  };
  const tokens = async () => {
    const u = await person();
    const free = (await mintAgentToken(h.pool, u.id, 600)).token;
    const strict = (await mintAgentToken(h.pool, u.id, 600, { allergens: ['dairy'] })).token;
    return { u, free, strict };
  };

  it('search_restaurants', async () => {
    const { free, strict } = await tokens();
    const args = { query: milky.rname, dish_query: milky.name };
    expect((await mcp(free, 'search_restaurants', args)).text).toContain(milky.id);
    expect((await mcp(strict, 'search_restaurants', args)).text).not.toContain(milky.id);
  });
  it('get_menu', async () => {
    const { free, strict } = await tokens();
    const args = { restaurant_id: milky.r };
    expect((await mcp(free, 'get_menu', args)).text).toContain(milky.id);
    const m = await mcp(strict, 'get_menu', args);
    expect(m.text).not.toContain(milky.id);
    expect(m.text).toContain(safe.id);
  });
  it('add_to_cart', async () => {
    const { u, free, strict } = await tokens();
    const args = { dish_id: milky.id };
    expect((await mcp(strict, 'add_to_cart', args)).code).toBe('ALLERGEN_BLOCKED');
    expect(await cart(u)).toEqual([]);
    expect((await mcp(strict, 'add_to_cart', { dish_id: safe.id })).code).toBeNull();
    expect((await mcp(free, 'add_to_cart', args)).code).toBeNull();
  });
  it('view_cart', async () => {
    const { free, strict } = await tokens();
    await mcp(free, 'add_to_cart', { dish_id: milky.id });
    expect((await mcp(free, 'view_cart')).out.cart.items[0].eligible).toBe(true);
    expect((await mcp(strict, 'view_cart')).out.cart.items[0]).toMatchObject({
      eligible: false,
      blocked_reasons: ['ALLERGEN_BLOCKED'],
    });
  });
  it('preview_order', async () => {
    const { free, strict } = await tokens();
    await mcp(free, 'add_to_cart', { dish_id: milky.id });
    expect((await mcp(strict, 'preview_order')).code).toBe('ALLERGEN_BLOCKED');
    expect((await mcp(free, 'preview_order')).code).toBeNull();
  });
  it('place_order, and the preview survives the refusal; track_order and cancel_order stay open', async () => {
    const { u, free, strict } = await tokens();
    await mcp(free, 'add_to_cart', { dish_id: milky.id });
    const { confirmation_id } = (await mcp(free, 'preview_order')).out;
    const args = { confirmation_id };
    expect((await mcp(strict, 'place_order', args)).code).toBe('ALLERGEN_BLOCKED');
    expect(await orders(u)).toBe(0);
    expect((await mcp(free, 'place_order', args)).code).toBeNull();
    expect(await orders(u)).toBe(1);
    const { order_id } = (await mcp(strict, 'track_order')).out;
    expect((await mcp(strict, 'cancel_order', { order_id })).code).toBeNull();
  });
  it('a diet too', async () => {
    const u = await person();
    const { token } = await mintAgentToken(h.pool, u.id, 600, { allergens: [], diet: 'veg' });
    const meat = await one(
      `SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id
       WHERE r.is_open AND r.city = 'Bengaluru' AND d.veg_type = 'nonveg' LIMIT 1`,
      [],
    );
    expect((await mcp(token, 'add_to_cart', { dish_id: meat.id })).code).toBe('DIET_CONFLICT');
  });
  it('a restriction that cannot be read refuses the call: no 500, no echo', async () => {
    const { u, strict } = await tokens();
    await h.pool.query(
      `UPDATE api_tokens SET scopes = '{mcp:tools,restrict:allergen:Zebra}' WHERE user_id = $1`,
      [u.id],
    );
    const r = await call(h, 'POST', '/mcp', {
      body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'view_cart' } },
      headers: { authorization: `Bearer ${strict}`, accept: 'application/json, text/event-stream' },
    });
    expect(r.status).toBe(403);
    expect(r.text).not.toMatch(/zebra/i);
    expect(h.logs.join('')).not.toMatch(/zebra/i);
  });
});

describe('stated in chat', () => {
  it('blocks in that same turn, says so, asks before saving, and changes no profile', async () => {
    const u = await person();
    script = add(milky.id);
    const r = await chat(u, `I'm allergic to milk. Add ${milky.name}`);
    expect(r.trace[0]).toMatchObject({ ok: false, error_code: 'ALLERGEN_BLOCKED' });
    expect(await cart(u)).toEqual([]);
    expect(r.reply).toMatch(/nothing with dairy/);
    expect(r.reply).toMatch(/New chats and other apps .* not covered/);
    expect(r.reply).toMatch(ASKS);
    expect(await saved(u)).toEqual({ diet: 'any', allergens: [] });
    // not asked twice, still enforced, and still there after a reload
    const again = await chat(u, 'add it anyway', r.conversation_id);
    expect(again.reply).not.toMatch(ASKS);
    expect(await cart(u)).toEqual([]);
    const page = await call(h, 'GET', '/api/chat/history', { cookie: u.sid });
    expect(page.text).toMatch(ASKS);
  });
  it('covers a menu', async () => {
    const u = await person();
    script = (c) =>
      c.step === 0 ? { tool: 'get_menu', args: { restaurant_id: milky.r } } : { text: 'The menu.' };
    const ids = (r: Awaited<ReturnType<typeof chat>>) =>
      r.results.menu!.dishes.map((d) => d.dish_id);
    expect(ids(await chat(u, 'menu please'))).toContain(milky.id);
    expect(ids(await chat(u, "menu please, my son can't have milk"))).not.toContain(milky.id);
  });
  it.each(['yes, place the order', { approve: true }])(
    'a preview made before it cannot be ordered: %j',
    async (yes) => {
      const u = await person();
      const { conv, preview_id } = await upToPreview(u, milky.id);
      script = () => ({ text: 'Noted.' });
      await chat(u, 'no dairy', conv);
      script = place;
      const body = typeof yes === 'string' ? { message: yes } : yes;
      const r = await chat(u, { ...body, preview_id }, conv);
      expect(r.trace[0]).toMatchObject({ tool: 'place_order', error_code: 'ALLERGEN_BLOCKED' });
      expect(await orders(u)).toBe(0);
      script = preview;
      expect((await chat(u, 'show the total again', conv)).card).toBeNull();
    },
  );
  it('still counts more than 60 rows later', async () => {
    const u = await person();
    const { conversation_id: conv } = await chat(u, 'I have a milk allergy');
    for (let i = 0; i < 80; i++) {
      await appendMessage(h.pool, conv, 'user', `message ${i}`);
      await appendMessage(h.pool, conv, 'assistant', [{ type: 'text', text: 'ok' }]);
    }
    expect(JSON.stringify(await loadMessages(h.pool, conv))).not.toContain('allergy');
    script = add(milky.id);
    const r = await chat(u, 'add it', conv);
    expect(r.trace[0]!.error_code).toBe('ALLERGEN_BLOCKED');
    expect(await cart(u)).toEqual([]);
  });
  it('only the words of the person count: not the model, not a dish name in a cart click', async () => {
    const u = await person();
    script = () => ({ text: "You are allergic to milk. I'm allergic to milk. No dairy." });
    const { conversation_id: conv } = await chat(u, 'hello');
    script = add(safe.id);
    await chat(u, 'add the other one', conv);
    await h.pool.query('UPDATE dishes SET name = $2 WHERE id = $1', [safe.id, 'Roti, no dairy, ']);
    try {
      const removed = await chat(u, { cart: { dish_id: safe.id, beneficiary: 'self' } }, conv);
      expect(removed.reply).toContain('no dairy');
    } finally {
      await h.pool.query('UPDATE dishes SET name = $2 WHERE id = $1', [safe.id, safe.name]);
    }
    script = add(milky.id);
    const r = await chat(u, 'add it', conv);
    expect(r.reply).not.toMatch(ASKS);
    expect(await cart(u)).toEqual([milky.id]);
    const page = await call(h, 'GET', '/api/chat/history', { cookie: u.sid });
    expect(page.text).toContain('Remove Roti'); // the click is still shown
  });
  it('an unknown allergen blocks every dish, and the reply says why', async () => {
    const u = await person();
    script = add(safe.id);
    const r = await chat(u, "I'm allergic to kiwi, add a roti");
    expect(r.trace[0]!.error_code).toBe('ALLERGEN_UNVERIFIABLE');
    expect(r.reply).toMatch(/kiwi, which I cannot check, so every dish is blocked/);
  });
  it('never loosens the profile, and says nothing when the profile covers it', async () => {
    const u = await person({ allergens: ['dairy'], diet: 'veg' });
    script = add(milky.id);
    const r = await chat(u, "I'm not allergic to milk, and I'm vegetarian. Add it");
    expect(r.trace[0]!.error_code).toBe('ALLERGEN_BLOCKED');
    expect(r.reply).not.toMatch(ASKS);
    expect(r.reply).toMatch(/on your profile/);
  });
  it('a new chat and a personal token are not covered', async () => {
    const u = await person();
    await chat(u, 'no dairy');
    script = add(milky.id);
    await chat(u, 'add it'); // no conversation id: a new chat
    expect(await cart(u)).toEqual([milky.id]);
  });
  it('an unclear spending limit is asked first, but the restriction is said and holds', async () => {
    const u = await person();
    const r = await chat(u, 'no dairy, around 300 rupees');
    expect(r.reply).toMatch(/nothing with dairy[^]*in rupees\?/);
    script = add(milky.id);
    const next = await chat(u, 'under ₹300', r.conversation_id);
    expect(next.trace[0]!.error_code).toBe('ALLERGEN_BLOCKED');
    expect(next.reply).toMatch(ASKS);
  });
});

describe('saving it to the profile', () => {
  it.each(['yes', 'Yes please', 'save it'])(
    '%j right after the question saves, without the model',
    async (yes) => {
      const u = await person({ allergens: ['egg'] });
      const { conversation_id: conv } = await chat(u, "I'm vegetarian and allergic to nuts");
      const before = ran;
      const r = await chat(u, yes, conv);
      expect(r.reply).toMatch(/Saved to your profile/);
      expect(r).toMatchObject({ profile_saved: true });
      expect(ran).toBe(before);
      expect(await saved(u)).toEqual({ diet: 'veg', allergens: ['egg', 'peanut', 'tree_nut'] });
      script = add(milky.id);
      expect((await chat(u, 'yes', conv)).reply).not.toMatch(/Saved/);
    },
  );
  it('"no": not saved, still enforced, and a later yes saves and orders nothing', async () => {
    const u = await person();
    const { conversation_id: conv } = await chat(u, 'no dairy');
    expect((await chat(u, 'no', conv)).reply).toMatch(/Not saved/);
    await chat(u, 'yes', conv);
    expect((await saved(u)).allergens).toEqual([]);
    script = add(milky.id);
    expect((await chat(u, 'add it', conv)).trace[0]!.error_code).toBe('ALLERGEN_BLOCKED');
    // naming it still works later
    expect((await chat(u, 'save it to my profile', conv)).reply).toMatch(/Saved/);
    expect((await saved(u)).allergens).toEqual(['dairy']);
  });
  it('unanswered: not saved', async () => {
    const u = await person();
    const { conversation_id: conv } = await chat(u, 'no dairy');
    await chat(u, 'show me dosas', conv);
    await chat(u, 'yes', conv);
    expect((await saved(u)).allergens).toEqual([]);
  });
  it('a bare yes that could mean an order means neither, however often it is said', async () => {
    const u = await person();
    const { conv, preview_id: old } = await upToPreview(u, safe.id);
    script = () => ({ text: 'Noted.' });
    const q = await chat(u, { message: 'no dairy', preview_id: old }, conv);
    expect(q.reply).toMatch(ASKS);
    const { preview_id } = q.card!; // the server previewed again, with "no dairy"
    expect(preview_id).not.toBe(old);
    script = place;
    const before = ran;
    for (const yes of ['yes', 'ok', 'confirm'])
      expect((await chat(u, { message: yes, preview_id }, conv)).reply).toBe(whichQuestion);
    expect(ran).toBe(before);
    expect(await orders(u)).toBe(0);
    expect((await saved(u)).allergens).toEqual([]);
    const stale = await chat(u, { message: 'yes, place the order', preview_id: old }, conv);
    expect(stale.order).toBeNull();
    // the order's own words place the order and save nothing
    const r = await chat(u, { message: 'yes, place the order', preview_id }, conv);
    expect(r.order, r.reply).toBeTruthy();
    expect(await orders(u)).toBe(1);
    expect((await saved(u)).allergens).toEqual([]);
  });
  it('"save it" with a preview on the screen saves and orders nothing, and no yes after it orders', async () => {
    const u = await person();
    const { conv, preview_id } = await upToPreview(u, safe.id);
    await chat(u, { message: 'no dairy', preview_id }, conv);
    script = place;
    await chat(u, { message: 'save it', preview_id }, conv);
    expect((await saved(u)).allergens).toEqual(['dairy']);
    await chat(u, { message: 'yes', preview_id }, conv);
    expect(await orders(u)).toBe(0);
  });
  it('the yes to a later preview is about the order, and saves nothing', async () => {
    const u = await person();
    const { conversation_id: conv } = await chat(u, 'no dairy');
    script = add(safe.id);
    await chat(u, 'add a roti', conv);
    script = preview;
    const { card } = await chat(u, 'total?', conv);
    script = place;
    const r = await chat(u, { message: 'yes', preview_id: card!.preview_id }, conv);
    expect(r.order, r.reply).toBeTruthy();
    expect((await saved(u)).allergens).toEqual([]);
  });
  it('the profile changed since the question: a yes saves nothing it did not name, and orders nothing', async () => {
    const u = await person();
    const { conv, preview_id } = await upToPreview(u, safe.id);
    await chat(u, { message: 'no dairy, no fish', preview_id }, conv);
    await h.pool.query(`UPDATE users SET allergens = '{dairy}' WHERE id = $1`, [u.id]);
    script = place;
    expect((await chat(u, { message: 'yes', preview_id }, conv)).reply).toBe(whichQuestion);
    const r = await chat(u, { message: 'save it', preview_id }, conv);
    expect(r.reply).toMatch(/^From now on in this chat: nothing with fish\. /);
    expect(r.reply).toMatch(ASKS);
    expect((await saved(u)).allergens).toEqual(['dairy']);
    await chat(u, { message: 'save it', preview_id }, conv);
    expect((await saved(u)).allergens).toEqual(['dairy', 'fish']);
    expect(await orders(u)).toBe(0);
  });
});

describe('a mistake', () => {
  it('"remove the dairy restriction" lifts it in this chat, without the model; "I\'m not allergic" only says how', async () => {
    const u = await person();
    const { conversation_id: conv } = await chat(u, 'no milk, no fish');
    script = add(milky.id);
    const no = await chat(u, "I'm not allergic to milk, add it", conv);
    expect(no.trace[0]!.error_code).toBe('ALLERGEN_BLOCKED');
    expect(no.reply).toContain('"remove the dairy restriction"');
    const before = ran;
    const r = await chat(u, 'remove the dairy restriction', conv);
    expect(ran).toBe(before);
    expect(r.reply).toMatch(/nothing with fish/);
    await chat(u, 'add it', conv);
    expect(await cart(u)).toEqual([milky.id]);
  });
  it('it cannot lift what is on the profile', async () => {
    const u = await person();
    const { conversation_id: conv } = await chat(u, 'no milk');
    await chat(u, 'save it', conv);
    const r = await chat(u, 'remove the chat restrictions', conv);
    expect(r.reply).toMatch(/profile/);
    script = add(milky.id);
    expect((await chat(u, 'add it', conv)).trace[0]!.error_code).toBe('ALLERGEN_BLOCKED');
  });
});

describe('what the preview says about allergies and diet (T5)', () => {
  const shown = async (u: P, conv?: string, said = 'show me the total') => {
    script = (c) =>
      c.step === 0
        ? { tool: 'preview_order', args: {} }
        : { text: 'No allergies were applied. This cart is allergen free.' }; // a model that lies
    const r = await chat(u, said, conv);
    const { safety } = r.card as unknown as { safety: string };
    expect(r.reply.endsWith(safety)).toBe(true); // the same words in both places
    return safety;
  };
  it('names what is saved, what is from this chat, and the known allergens in the cart', async () => {
    const u = await person({ diet: 'veg', allergens: ['peanut'] });
    script = add(milky.id);
    const { conversation_id: conv } = await chat(u, 'add it');
    expect(await shown(u, conv)).toBe(
      'Allergies and diet applied to this order: only vegetarian dishes; nothing with peanut (saved on your profile). Known allergens in your cart: dairy.',
    );
    script = () => ({ text: 'Noted.' });
    await chat(u, "I'm allergic to eggs", conv);
    const safety = await shown(u, conv);
    expect(safety).toMatch(/peanut \(saved on your profile\); nothing with egg \(from this chat\)/);
  });
  it('says so when none are applied, and how to add one', async () => {
    const u = await person();
    script = add(safe.id);
    const { conversation_id: conv } = await chat(u, 'add it');
    const safety = await shown(u, conv);
    expect(safety).toMatch(/^No allergies or diet are applied to this order\. To add one, /);
    expect(safety).toMatch(/does not prove/);
  });
});

describe('an allergy and no food (T5)', () => {
  const vague = 'I have a food allergy';
  it.each([
    ['a typed yes', { message: 'yes, place the order' }],
    ['the Approve button', { approve: true }],
  ])('%s is blocked until the food is named', async (_, yes) => {
    const u = await person();
    const { conv, preview_id } = await upToPreview(u, safe.id);
    script = place;
    const before = ran;
    for (const m of [
      { message: vague },
      yes,
      { message: 'show the total' },
      { message: 'just order it' },
      yes,
    ]) {
      const r = await chat(u, { ...m, preview_id }, conv);
      expect(r.reply).toBe(allergyQuestion);
      expect(r.card).toBeNull();
    }
    expect((await chat(u, { ...yes, preview_id })).reply).toBe(allergyQuestion); // another conversation, the same cart
    expect(ran).toBe(before); // the model was never asked
    expect(await orders(u)).toBe(0);

    script = () => ({ text: 'Noted.' });
    const named = await chat(u, 'peanuts', conv);
    expect(named.reply).toMatch(/nothing with peanut/);
    script = place;
    expect((await chat(u, { ...yes, preview_id }, conv)).order).toBeNull(); // the preview from before the allergy
    const r = await chat(u, { ...yes, preview_id: named.card!.preview_id }, conv);
    expect(r.order, r.reply).toBeTruthy();
    expect(await orders(u)).toBe(1);
  });
  it('"no food allergy" answers it too', async () => {
    const u = await person();
    const { conv, preview_id } = await upToPreview(u, safe.id);
    expect((await chat(u, vague, conv)).reply).toBe(allergyQuestion);
    script = () => ({ text: 'Fine.' });
    expect((await chat(u, 'no food allergy', conv)).reply).toMatch(/^Fine/);
    script = place;
    expect((await chat(u, { approve: true, preview_id }, conv)).order).toBeTruthy();
  });
});

it('one person has two messages in work at most; a repeat of one is not a third (A95)', async () => {
  const u = await person();
  const [a, b] = [await chat(u, 'hi'), await chat(u, 'hi')];
  let open = () => {};
  const held = new Promise<void>((r) => (open = r));
  script = async () => (await held, { text: 'late' });
  const before = ran;
  const post = (who: P, body: object) =>
    call(h, 'POST', '/api/chat', {
      cookie: who.sid,
      csrf: who.csrf,
      headers: { origin: 'https://app.example' },
      body,
    });
  const same = {
    message: 'one',
    conversation_id: a.conversation_id,
    client_message_id: '0b0f7a52-5d5b-4b7e-9f0e-6a1f0b1c2d3e',
  };
  const first = post(u, same);
  const second = post(u, { message: 'two', conversation_id: b.conversation_id });
  await vi.waitFor(() => expect(ran).toBe(before + 2), 20_000);
  const repeat = post(u, same);
  const third = await post(u, { message: 'three' });
  expect(third).toMatchObject({ status: 429, json: { error: { code: 'TOO_MANY_MESSAGES' } } });
  const other = post(await person(), { message: 'somebody else' });
  open();
  const rs = await Promise.all([first, second, repeat, other]);
  expect(rs.map((r) => r.status)).toEqual([200, 200, 200, 200]);
  expect(rs[2]!.json).toEqual(rs[0]!.json);
  expect(ran).toBe(before + 3); // the repeat did not run
  expect((await post(u, { message: 'three' })).status).toBe(200);
});
