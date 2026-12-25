/** A NUL character (JSON "\u0000", or %00 in an address) cannot be stored by PostgreSQL. Every door answers 400, never 500. */
import { randomUUID } from 'node:crypto';
import { createLlm } from '@twiggy/llm';
import { MockLanguageModelV4 } from 'ai/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { call, goodSignup, harness, signup, stopServer, type Harness } from './helpers.ts';

/** what the model says next: text, or a call of view_cart with these arguments */
let next: (string | { args: unknown })[] = [];
let ran = 0;
const model = new MockLanguageModelV4({
  doGenerate: (async () => {
    ran++;
    const say = next.shift() ?? 'ok';
    const text = typeof say === 'string';
    return {
      content: [
        text
          ? { type: 'text', text: say }
          : {
              type: 'tool-call',
              toolCallId: `c${ran}`,
              toolName: 'view_cart',
              input: JSON.stringify(say.args),
            },
      ],
      finishReason: text
        ? { unified: 'stop', raw: 'stop' }
        : { unified: 'tool-calls', raw: 'tool_calls' },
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
beforeAll(async () => void (h = await harness({}, undefined, { llm })), 300_000);
afterAll(async () => {
  await h?.stop();
  await stopServer();
});

let n = 0;
const person = () => signup(h, { email: `nul${++n}@example.com` });
type P = Awaited<ReturnType<typeof person>>;
const as = (p: P, method: string, path: string, body?: unknown) =>
  call(h, method, path, {
    cookie: p.sid,
    csrf: p.csrf,
    headers: { origin: 'https://app.example' },
    ...(body === undefined ? {} : { body }),
  });
const count = async (table: string) =>
  (await h.pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n as number;
const MARK = 'zebra'; // stands next to every NUL and must never come back
const NUL = `${MARK}\0`;
const refused = (r: { status: number; json: { error?: { code: string } }; text: string }) => {
  expect(r.status, r.text).toBe(400);
  expect(r.json.error!.code).toBe('VALIDATION');
  expect(r.text).not.toContain(MARK);
};

describe('chat', () => {
  it.each<[string, Record<string, unknown>]>([
    ['in the message', { message: `add a dosa ${NUL}` }],
    ['nested', { cart: { dish_id: 'D0001', beneficiary: NUL } }],
    ['in a key', { message: 'hello', [NUL]: 1 }],
  ])('%s: refused, costs nothing, and the next message works', async (_, bad) => {
    const p = await person();
    const [models, hits, convs] = [ran, await count('rate_limits'), await count('conversations')];
    refused(await as(p, 'POST', '/api/chat', { client_message_id: randomUUID(), ...bad }));
    expect(ran).toBe(models);
    expect(await count('rate_limits')).toBe(hits);
    expect(await count('conversations')).toBe(convs);
    const ok = await as(p, 'POST', '/api/chat', { message: 'hello' });
    expect(ok.status, ok.text).toBe(200);
  });
  it.each(['conversation_id=%00', 'client_message_id=%00', 'conversation_id=zebra'])(
    'history?%s',
    async (q) => refused(await as(await person(), 'GET', `/api/chat/history?${q}`)),
  );
  it('the model writes one, in its words and in tool arguments: the turn is still saved', async () => {
    const p = await person();
    next = [{ args: { ['k\0']: ['a\0b'] } }, 'All\0 right. \\u0000 stays'];
    const r = await as(p, 'POST', '/api/chat', { message: 'hello' });
    expect(r.status, r.text).toBe(200);
    const saved = await as(p, 'GET', '/api/chat/history');
    expect(saved.text).toContain('All right.');
    expect(saved.json.messages.at(-1).text).toBe('All right. \\u0000 stays');
  });
});

describe('the other JSON bodies', () => {
  it.each(['email', 'password', 'delivery_address', 'city', 'diet'])('signup: %s', async (key) => {
    const users = await count('users');
    const body = goodSignup({ email: `nul${++n}@example.com`, [key]: NUL });
    const r = await call(h, 'POST', '/api/auth/signup', { body });
    refused(r);
    expect(r.json.error.issues.map((i: { path: string }) => i.path)).toEqual([key]);
    expect(await count('users')).toBe(users);
  });
  it('signup and evaluation token: an allergen, a key', async () => {
    for (const over of [{ allergens: [NUL] }, { [NUL]: 1 }]) {
      const body = goodSignup({ email: `nul${++n}@example.com`, ...over });
      refused(await call(h, 'POST', '/api/auth/signup', { body }));
      refused(await call(h, 'POST', '/api/eval/token', { body: { diet: 'veg', ...over } }));
    }
    refused(await call(h, 'POST', '/api/eval/token', { body: { diet: 'veg', city: NUL } }));
  });
  it.each(['email', 'password'])('login: %s', async (key) => {
    const body = { email: 'a@example.com', password: 'correct horse battery', [key]: NUL };
    refused(await call(h, 'POST', '/api/auth/login', { body }));
  });
  it('profile and token label', async () => {
    const p = await person();
    for (const patch of [{ allergens: ['egg', NUL] }, { delivery_address: NUL }, { city: NUL }])
      refused(await as(p, 'PUT', '/api/profile', patch));
    refused(await as(p, 'POST', '/api/auth/tokens', { label: NUL }));
  });
  it('the escape written out as text is not a NUL', async () => {
    const r = await as(await person(), 'PUT', '/api/profile', {
      delivery_address: '12 \\u0000 Road',
    });
    expect(r.status, r.text).toBe(200);
  });
});

it.each(['/api/orders/%00', '/%00', '/assets/%00.js', '/api/web/orders/%00'])(
  'the address %s is no 500',
  async (path) => {
    expect((await as(await person(), 'GET', path)).status).toBeLessThan(500);
  },
);

describe('MCP tools', () => {
  it.each<[string, Record<string, unknown>]>([
    ['search_restaurants', { query: NUL }],
    ['search_restaurants', { cuisine: NUL }],
    ['get_menu', { restaurant_id: 'R001', [NUL]: 1 }],
    ['add_to_cart', { dish_id: 'D0001', beneficiary: NUL }],
    ['add_to_cart', { dish_id: 'D0001', request_id: NUL }],
    ['preview_order', { beneficiary: [{ deep: NUL }] }],
    ['place_order', { confirmation_id: 'tgc_\0secret' }],
    ['cancel_order', { order_id: NUL }],
  ])('%s %j: VALIDATION, and still audited', async (name, args) => {
    const { token } = (await call(h, 'POST', '/api/eval/token', { body: { diet: 'any' } })).json;
    const before = await count('tool_audit');
    const r = await call(h, 'POST', '/mcp', {
      body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/json, text/event-stream',
      },
    });
    expect(r.status).toBe(200);
    expect(r.text).toContain('VALIDATION');
    expect(r.text).toContain('accepted_keys');
    expect(r.text).not.toContain(MARK);
    expect(r.text).not.toContain('secret');
    expect(await count('tool_audit')).toBe(before + 1);
    const { rows } = await h.pool.query('SELECT * FROM tool_audit ORDER BY id DESC LIMIT 1');
    expect(rows[0]).toMatchObject({ tool: name, outcome: 'error', error_code: 'VALIDATION' });
    expect(JSON.stringify(rows[0])).not.toMatch(/zebra|secret/);
    expect(h.logs.join('')).not.toMatch(/zebra|audit write failed/);
  });
});

describe('half an emoji (a lone surrogate) is refused like a NUL', () => {
  const HALF = `${MARK}\ud83d`;
  it.each<[string, Record<string, unknown>]>([
    ['in the message', { message: HALF }],
    ['the second half alone', { message: `${MARK}\ude00` }],
    ['the halves in the wrong order', { message: `${MARK}\ude00\ud83d` }],
    ['nested', { cart: { dish_id: 'D0001', beneficiary: HALF } }],
    ['in a key', { message: 'hello', [HALF]: 1 }],
  ])('chat, %s', async (_, bad) => {
    const p = await person();
    const hits = await count('rate_limits');
    refused(await as(p, 'POST', '/api/chat', bad));
    expect(await count('rate_limits')).toBe(hits);
  });
  it('profile and evaluation token', async () => {
    refused(await as(await person(), 'PUT', '/api/profile', { delivery_address: HALF }));
    refused(await call(h, 'POST', '/api/eval/token', { body: { diet: 'veg', allergens: [HALF] } }));
  });
  it.each(['search_restaurants', 'add_to_cart'])(
    'MCP %s: VALIDATION, and audited',
    async (name) => {
      const { token } = (await call(h, 'POST', '/api/eval/token', { body: { diet: 'any' } })).json;
      const before = await count('tool_audit');
      const args =
        name === 'add_to_cart' ? { dish_id: 'D0001', beneficiary: HALF } : { query: HALF };
      const r = await call(h, 'POST', '/mcp', {
        body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/json, text/event-stream',
        },
      });
      expect(r.text).toContain('VALIDATION');
      expect(r.text).not.toContain(MARK);
      expect(await count('tool_audit')).toBe(before + 1);
    },
  );
  it('whole emoji work, from the person and from the model; half of one from the model is repaired', async () => {
    const p = await person();
    next = [{ args: { k: ['a\ud83d'] } }, 'Fine \u{1f600} \ud83d\\ud83d end'];
    const r = await as(p, 'POST', '/api/chat', {
      message: 'hello \u{1f600}\u{1f468}\u200d\u{1f467}',
    });
    expect(r.status, r.text).toBe(200);
    const { messages } = (await as(p, 'GET', '/api/chat/history')).json;
    expect(messages[0].text).toBe('hello \u{1f600}\u{1f468}\u200d\u{1f467}');
    expect(messages.at(-1).text).toBe('Fine \u{1f600} \ufffd\\ud83d end');
  });
});
