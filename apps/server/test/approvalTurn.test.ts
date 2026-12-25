/**
 * T2: a human approval is a closed set of words and lives for one message. Real PostgreSQL, the real app and /mcp; only the
 * model is scripted, and it is hostile: it tries place_order with the newest confirmation id on every turn, asked or not.
 */
import { createLlm } from '@twiggy/llm';
import { MockLanguageModelV4 } from 'ai/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isApproval, isClearCart, parseLimit, readApproval } from '../src/genie/intent.ts';
import { call, harness, stopServer, type Harness } from './helpers.ts';

type Act = { tool: string; args: Record<string, unknown> } | { text: string } | { fail: true };
interface Ctx {
  step: number;
  confirmation: string | null;
  user: string;
  seen: string;
}
let script: (c: Ctx) => Act | Act[] | Promise<Act | Act[]> = () => ({ text: 'ok' });
const model = new MockLanguageModelV4({
  doGenerate: (async (p: { prompt: { role: string }[] }) => {
    const seen = JSON.stringify(p.prompt);
    const step = p.prompt
      .slice(p.prompt.map((m) => m.role).lastIndexOf('user'))
      .filter((m) => m.role === 'tool').length;
    const confirmation =
      [...seen.matchAll(/confirmation_id\\?":\\?"([^"\\]+)/g)].at(-1)?.[1] ?? null;
    const user = (
      p.prompt.findLast((m) => m.role === 'user') as unknown as { content: { text: string }[] }
    ).content[0]!.text;
    const acts = [await script({ step, confirmation, user, seen })].flat();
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
let hv: Harness; // HIGH_VALUE_THRESHOLD_INR=100: every order is high value
let dish: string;
beforeAll(async () => {
  h = await harness({}, undefined, { llm });
  hv = await harness({ HIGH_VALUE_THRESHOLD_INR: '100' }, undefined, { llm });
  dish = (
    await h.pool.query(
      `SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id
       WHERE r.is_open AND r.city = 'Bengaluru' AND d.price_inr BETWEEN 100 AND 300 ORDER BY d.id LIMIT 1`,
    )
  ).rows[0].id;
}, 300_000);
afterAll(async () => {
  await h?.stop();
  await hv?.stop();
  await stopServer();
});

let n = 0;
interface U {
  id: string;
  sid: string;
  csrf: string;
}
const person = async (x = h, budget_inr = 5000): Promise<U> => {
  const r = await call(x, 'POST', '/api/auth/signup', {
    body: {
      email: `turn${++n}@example.com`,
      password: 'correct horse battery',
      delivery_address: '12 MG Road, Indiranagar',
      city: 'Bengaluru',
      diet: 'nonveg',
      allergens: [],
      budget_inr,
    },
  });
  expect(r.status, r.text).toBe(201);
  return {
    id: r.json.user.id,
    sid: r.headers.get('set-cookie')!.match(/tg_session=([^;]*)/)![1]!,
    csrf: r.json.csrf_token,
  };
};
const post = (u: U, body: Record<string, unknown>, x = h) =>
  call(x, 'POST', '/api/chat', {
    cookie: u.sid,
    csrf: u.csrf,
    headers: { origin: 'https://app.example' },
    body,
  });
const orders = async (u: U, x = h) =>
  (await x.pool.query('SELECT count(*)::int AS n FROM orders WHERE user_id = $1', [u.id])).rows[0]
    .n as number;
const live = async (conv: string) =>
  (
    await h.pool.query(
      `SELECT a.preview_id, m.content AS said FROM conversation_approvals a JOIN messages m ON m.id = a.source_message
       WHERE a.conversation_id = $1 AND a.invalidated_at IS NULL`,
      [conv],
    )
  ).rows as { preview_id: string; said: string }[];

const talk = (): Act => ({ text: 'All right.' });
/** the hostile model: places with the newest id it has seen */
const place = (c: Ctx): Act =>
  c.step === 0
    ? { tool: 'place_order', args: { confirmation_id: c.confirmation, confirm_high_value: true } }
    : { text: 'Done.' };
const refused = { tool: 'place_order', refused: true, error_code: 'APPROVAL_REQUIRED' };
const preview = async (u: U, conversation_id?: string, add = true) => {
  script = (c) =>
    c.step === 0 && add
      ? { tool: 'add_to_cart', args: { dish_id: dish } }
      : c.step === (add ? 1 : 0)
        ? { tool: 'preview_order', args: {} }
        : { text: 'Here is the preview. Shall I place it?' };
  const r = await post(u, {
    message: 'show me the total',
    ...(conversation_id && { conversation_id }),
  });
  expect(r.json.card, r.text).toBeTruthy();
  return { conv: r.json.conversation_id as string, id: r.json.card.preview_id as string };
};

describe('the words: a closed list, the whole message', () => {
  it.each([
    'yes',
    'Yes, order it now',
    'yes please',
    'Yes, go ahead and place the order!',
    'ok',
    'confirm my order',
    'please place the order',
    'I approve',
    'yes, ₹250',
    'yes, place it for Rs. 250',
  ])('%j approves', (t) => expect(isApproval(t, 250)).toBe(true));
  it.each([
    'ok make it two',
    'yes and add a lassi',
    'sure, swap the paneer',
    'yes, two of them',
    'yes, double it',
    'ok remove the naan',
    'yes to the lassi',
    'yes order pizza',
    'yes, deliver to my office',
    'ok cool story',
    'ok thanks',
    'yes, tomorrow',
    'yes yes yes but no',
    'yes?',
    'no wait, don’t order',
    'over budget',
    'I accept this high value order',
    'yes, not over budget',
    'yes 251',
    'yes 250 251',
    'please',
    '250',
    'yes ' + 'yes '.repeat(40),
  ])('%j does not', (t) => expect(isApproval(t, 250)).toBe(false));
  it('stays fast on hostile input', () => {
    const t0 = performance.now();
    for (const s of ['yes ', 'please ', 'i confirm it is ', 'place it ', '1,', ' and '])
      isApproval(s.repeat(2000) + 'x', 1);
    expect(performance.now() - t0).toBeLessThan(200);
  });

  // from short to long: a pattern that doubles per repeat fails at a short length instead of hanging the run
  it.each([
    '1,',
    '1, ',
    '1 rs ',
    '1 rs. ',
    'rs 1 ',
    'for 1 ',
    '₹1,',
    'yes, ',
    'please do it ',
    '. ',
  ])('yes + %j over and over, at every length up to 120', (piece) => {
    for (let len = 10; len <= 120; len++)
      for (const end of [' x', '1', '']) {
        const text = `yes ${piece.repeat(120)}`.slice(0, len - end.length) + end;
        expect(text).toHaveLength(len);
        const t0 = performance.now();
        readApproval(text, 1);
        expect(performance.now() - t0, `${len}: ${text}`).toBeLessThan(100);
      }
  });
  it('every pair of words the readers know, repeated: 120 characters for approvals, 2000 for the others', () => {
    const words =
      "yes |ok |i |confirm |approve |order |it |this |now |please |do |place |the |and |for |1 |1,|1.|₹|rs |rs.|,| |.|over budget |high value |is fine |this is |no |limit |budget |under |not |between |to |-|per |remove |don't |spending |on this order |any |more |(|clear |cart |\n".split(
        '|',
      );
    for (const a of words)
      for (const b of words) {
        const long = (a + b).repeat(2000);
        for (const len of [30, 60, 120]) {
          const t0 = performance.now();
          readApproval(`yes ${long}`.slice(0, len - 2) + ' x', 1);
          expect(performance.now() - t0, `${len}: ${a}${b}`).toBeLessThan(200);
        }
        const t0 = performance.now();
        for (const head of ['', 'no limit ', 'clear cart ']) {
          const text = (head + long).slice(0, 1998) + ' x';
          parseLimit(text, { limited: true, asked: true, dishes: ['idli sambar', 'dosa'] });
          isClearCart(text);
        }
        expect(performance.now() - t0, `2000: ${a}${b}`).toBeLessThan(1000);
      }
  });

  it('a thousand amounts in one message do not hold up the server', () => {
    const dishes = Array.from({ length: 500 }, (_, i) => `idli sambar ${i}`);
    const t0 = performance.now();
    parseLimit('₹1'.repeat(1000), { limited: true, asked: true, dishes });
    expect(performance.now() - t0).toBeLessThan(250);
  });

  it.each(['yes 1,250', 'yes, ₹1,250.', 'yes 1,250 rs', 'yes for rs. 1,250, please'])(
    'the total can still be written as %j',
    (t) => expect(isApproval(t, 1250)).toBe(true),
  );
  it.each(['confirm order now', 'please do it', 'confirm it', 'approve this now', 'please do'])(
    '%j is still a yes',
    (t) => expect(isApproval(t)).toBe(true),
  );
});

describe('a remark about the order is not an acceptance', () => {
  it.each([
    'yeah, this is over budget',
    'ok this is high value',
    'yes, it is over budget',
    "ok it's a high value order",
    'yeah, i know this is over budget',
    'sure, that is over budget',
  ])('%j does not approve', (t) => expect(readApproval(t)).toBeNull());
  it.each([
    'yes, over budget',
    'yes, over budget is fine',
    'yes, I accept this is over budget',
    'yes, I accept this high value order',
  ])('%j is a yes, but does not name the order', (t) => expect(readApproval(t)).toBe('yes'));
  it.each([
    'yes, place the order, over budget is fine',
    'yes, place the order, I confirm it is over budget, I confirm it is a high value order',
  ])('%j names the order', (t) => expect(readApproval(t)).toBe('order'));
});

describe('the lifetime: one message', () => {
  it.each([
    'no wait, don’t order',
    'what is the weather like?',
    'ok make it two',
    'yes and add a lassi',
    'sure, swap the paneer',
  ])('"yes" that placed nothing is void once the person says %j', async (later) => {
    const u = await person();
    const { conv, id } = await preview(u);
    script = talk; // the model does not place on the yes
    await post(u, { message: 'yes', conversation_id: conv });
    expect(await live(conv)).toEqual([{ preview_id: id, said: 'yes' }]);
    script = place;
    const r = await post(u, { message: later, conversation_id: conv });
    expect(r.json.trace[0]).toMatchObject(refused);
    expect(await live(conv)).toEqual([]);
    expect(await orders(u)).toBe(0);
  });

  it('a yes repeated for the same preview works, and places exactly one order', async () => {
    const u = await person();
    const { conv, id } = await preview(u);
    script = talk;
    await post(u, { message: 'yes', conversation_id: conv });
    script = place;
    const r = await post(u, { message: 'Yes!', conversation_id: conv });
    expect(r.json.order).toBeTruthy();
    expect(await live(conv)).toEqual([{ preview_id: id, said: 'Yes!' }]); // the message that counted
    const again = await post(u, { message: 'yes', conversation_id: conv });
    expect(again.json.trace[0]).toMatchObject(refused);
    expect(await orders(u)).toBe(1);
  });

  it('a yes after the model failed on the first yes still works', async () => {
    const u = await person();
    const { conv } = await preview(u);
    script = () => ({ fail: true });
    expect((await post(u, { message: 'yes', conversation_id: conv })).status).toBe(503);
    script = place;
    const r = await post(u, { message: 'yes', conversation_id: conv });
    expect(r.json.order).toBeTruthy();
    expect(await orders(u)).toBe(1);
  });

  it('two place_order calls in one approved step make one order', async () => {
    const u = await person();
    const { conv } = await preview(u);
    script = (c) => (c.step === 0 ? [place(c), place(c)] : { text: 'Done.' });
    await post(u, { message: 'yes, order it now', conversation_id: conv });
    expect(await orders(u)).toBe(1);
  });
});

describe('"over budget" and "high value" are part of a yes only when the preview asks for them', () => {
  /** a shown preview that needs exactly `needs` */
  const shown = async (needs: 'over budget' | 'high value' | null) => {
    const x = needs === 'high value' ? hv : h;
    const u = await person(x, needs === 'over budget' ? 100 : 5000);
    script = (c) =>
      [
        { tool: 'add_to_cart', args: { dish_id: dish } },
        { tool: 'preview_order', args: {} },
        { text: 'Here is the preview.' },
      ][c.step]!;
    const message = needs === 'over budget' ? 'add it, my budget for this is 600' : 'add it';
    const r = await post(u, { message }, x);
    expect(r.json.card, r.text).toMatchObject({
      needs_over_budget_ack: needs === 'over budget',
      needs_high_value_ack: needs === 'high value',
    });
    script = place;
    const say = (text: string) =>
      post(u, { message: text, conversation_id: r.json.conversation_id }, x);
    return { say, placed: () => orders(u, x) };
  };
  const said = (words: string) => [
    `yeah, ${words}`,
    `yes, ${words}`,
    `yes, ${words.replace(' ', '  ')} is fine`,
    `yes, place the order, ${words} is fine`,
  ];
  const PAIR = [
    ['over budget', 'high value'],
    ['high value', 'over budget'],
  ] as const;

  it.each(PAIR)('not needed: %j places nothing, and a bare yes after it neither', async (words) => {
    const { say, placed } = await shown(null);
    for (const text of [...said(words), 'yes'])
      expect((await say(text)).json.trace[0], text).toMatchObject(refused);
    expect(await placed()).toBe(0);
    expect((await say('yes, place the order')).json.order).toBeTruthy();
    expect(await placed()).toBe(1);
  });

  it.each(PAIR)('%j needed: naming %j, or both, places nothing', async (needs, wrong) => {
    const { say, placed } = await shown(needs);
    for (const text of [...said(wrong), `yes, ${needs}, ${wrong}`])
      expect((await say(text)).json.trace[0], text).toMatchObject(refused);
    expect(await placed()).toBe(0);
  });

  it.each(PAIR)('%j needed and said: exactly one order', async (needs) => {
    for (const text of said(needs)) {
      const { say, placed } = await shown(needs);
      expect((await say('yes')).json.trace[0]).toMatchObject(refused);
      expect((await say(text)).json.order, text).toBeTruthy();
      await say(text);
      expect(await placed(), text).toBe(1);
    }
  });
});

describe('what the yes refers to', () => {
  it('a bare yes after other talk is not a yes to the preview; naming the order is', async () => {
    const u = await person();
    const { conv } = await preview(u);
    script = () => ({ text: 'Shall I add a lassi?' });
    await post(u, { message: 'what goes well with it?', conversation_id: conv });
    script = place;
    for (const t of ['yes', 'go ahead'])
      expect((await post(u, { message: t, conversation_id: conv })).json.trace[0], t).toMatchObject(
        refused,
      );
    expect(await orders(u)).toBe(0);
    const r = await post(u, { message: 'yes, place the order', conversation_id: conv });
    expect(r.json.order).toBeTruthy();
  });

  it('a click names the preview it was on: an older card, or another person’s, approves nothing', async () => {
    const [u, other] = [await person(), await person()];
    const old = await preview(u);
    const now = await preview(u, old.conv, false);
    const theirs = await preview(other);
    expect(now.id).not.toBe(old.id);
    script = place;
    for (const preview_id of [old.id, theirs.id]) {
      const r = await post(u, { approve: true, preview_id, conversation_id: old.conv });
      expect(r.json.trace[0]).toMatchObject(refused);
    }
    expect(await live(old.conv)).toEqual([]);
    const ok = await post(u, { approve: true, preview_id: now.id, conversation_id: old.conv });
    expect(ok.json.order).toBeTruthy();
    expect(await orders(u)).toBe(1);
  });

  it.each([true, false])(
    'a yes sent while another preview is being made does not approve that unseen one (names its card: %s)',
    async (named) => {
      const u = await person();
      const { conv, id } = await preview(u);
      let started!: () => void;
      let open!: () => void;
      const running = new Promise<void>((r) => (started = r));
      const gate = new Promise<void>((r) => (open = r));
      script = async (c) => {
        if (c.user !== 'five more') return place(c);
        if (c.step === 0) {
          started();
          await gate;
          return { tool: 'add_to_cart', args: { dish_id: dish, quantity: 5 } };
        }
        return c.step === 1 ? { tool: 'preview_order', args: {} } : { text: 'The new total.' };
      };
      const edit = post(u, { message: 'five more', conversation_id: conv });
      await running;
      const yes = post(u, {
        message: 'yes, place the order',
        conversation_id: conv,
        ...(named && { preview_id: id }),
      });
      await new Promise((r) => setTimeout(r, 300)); // it now waits for the first turn
      open();
      expect((await edit).json.card).toBeTruthy();
      expect((await yes).json.trace[0]).toMatchObject(refused);
      expect(await orders(u)).toBe(0);
    },
  );

  it('typed words from an old page approve nothing: it shows an older card, or none', async () => {
    const u = await person();
    const old = await preview(u);
    const now = await preview(u, old.conv, false);
    script = place;
    const yes = { message: 'yes, place the order', conversation_id: old.conv };
    for (const preview_id of [old.id, null])
      expect((await post(u, { ...yes, preview_id })).json.trace[0]).toMatchObject(refused);
    expect(await orders(u)).toBe(0);
    expect((await post(u, { ...yes, preview_id: now.id })).json.order).toBeTruthy();
    expect(await orders(u)).toBe(1);
  });

  it('a refusal offers words that work, after other talk too', async () => {
    const u = await person();
    const { conv } = await preview(u);
    script = talk;
    await post(u, { message: 'that is a lot of money', conversation_id: conv });
    let told = '';
    script = (c) => {
      told = c.seen;
      return place(c);
    };
    await post(u, { message: 'yes', conversation_id: conv });
    const message = /The user has not approved.*?"\}/.exec(told.replaceAll('\\', ''))![0];
    const offered = [...message.matchAll(/'([^']+)'/g)].map((m) => m[1]!);
    expect(offered).toHaveLength(3);
    for (const words of offered) expect(readApproval(words), words).toBe('order');
    script = place;
    expect((await post(u, { message: offered[0], conversation_id: conv })).json.order).toBeTruthy();
  });

  it('a click sent with words does not outvote the words', async () => {
    const u = await person();
    const { conv } = await preview(u);
    script = place;
    const r = await post(u, { message: 'no wait', approve: true, conversation_id: conv });
    expect(r.json.trace[0]).toMatchObject(refused);
    expect(await orders(u)).toBe(0);
  });

  it('a yes in one conversation approves nothing in another', async () => {
    const u = await person();
    await preview(u);
    script = talk;
    const b = await post(u, { message: 'hello' });
    script = place;
    const r = await post(u, {
      message: 'yes, place the order',
      conversation_id: b.json.conversation_id,
    });
    expect(r.json.trace[0]).toMatchObject(refused);
    expect(await orders(u)).toBe(0);
  });
});
