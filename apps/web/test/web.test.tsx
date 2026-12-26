// @vitest-environment jsdom
/**
 * T16: the web app against the server's contract. fetch is a scripted stand-in for the server (the real server is exercised
 * by apps/server/test/genie.test.ts); these tests prove what the page does with what the server says.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App.tsx';
import {
  chat,
  formatEta,
  hiddenNote,
  inr,
  parseSse,
  setCsrf,
  type PreviewCard,
} from '../src/api.ts';
import { OrderCardView, PreviewCardView } from '../src/cards.tsx';

type Handler = (req: {
  body: Record<string, unknown> | null;
  headers: Headers;
}) => Response | Promise<Response>;
const calls: { key: string; body: Record<string, unknown> | null; headers: Headers }[] = [];
let routes: Record<string, Handler> = {};
const json = (v: unknown, status = 200) =>
  new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });
const sse = (...events: [string, unknown][]) =>
  new Response(events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });

beforeEach(() => {
  calls.length = 0;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const key = `${init.method ?? 'GET'} ${url.split('?')[0]}`;
    const headers = new Headers(init.headers);
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    calls.push({ key, body, headers });
    const h = routes[key];
    if (!h) return json({ error: { code: 'NOT_FOUND', message: `unscripted ${key}` } }, 404);
    return h({ body, headers });
  });
  setCsrf('');
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const user = {
  id: 'u1',
  email: 'a@b.co',
  display_name: null,
  diet: 'any',
  allergens: [],
  city: 'Pune',
  delivery_address: '12 MG Road',
  budget_inr: 500,
};
const emptyCart = { items: [], subtotal_inr: 0, order_cap_inr: null, effective_cap_inr: null };
const signedIn = (extra: Record<string, Handler> = {}) => {
  routes = {
    'POST /api/auth/csrf': () => json({ csrf_token: 'csrf-1' }),
    'GET /api/profile': () => json({ user }),
    'GET /api/chat/history': () =>
      json({ conversation_id: null, messages: [], live_preview: null }),
    'GET /api/web/cart': () => json(emptyCart),
    ...extra,
  };
};
const preview = {
  kind: 'preview',
  preview_id: 'p1',
  total_inr: 420,
  eta_minutes: 35,
  delivery_address: '12 MG Road',
  items: [{ name: 'Masala Dosa', quantity: 1, line_total_inr: 380 }],
  needs_over_budget_ack: false,
  needs_high_value_ack: false,
};
/** types and sends once the composer is enabled (it stays disabled until the history has loaded) */
const type = async (box: HTMLElement, text: string) => {
  await waitFor(() => expect((box as HTMLInputElement).disabled).toBe(false));
  fireEvent.change(box, { target: { value: text } });
  fireEvent.submit(box.closest('form')!);
};

describe('the preview card says which limit applied (A75)', () => {
  const show = (x: object) =>
    render(
      <PreviewCardView
        card={{ ...preview, ...x } as PreviewCard}
        live
        busy={false}
        onApprove={() => undefined}
      />,
    );
  it.each([
    [{ order_cap_inr: 500, effective_cap_inr: 500 }, 'Limit for this order: ₹500'],
    [{ order_cap_inr: null, effective_cap_inr: 800 }, 'Limit: ₹800 (your profile budget)'],
    [{ order_cap_inr: null, effective_cap_inr: null }, 'No limit applied'],
  ])('%j', (x, text) => {
    show(x);
    expect(screen.getByText(text)).toBeTruthy();
  });
  it('shows the allergies and diet applied above Approve (T5)', () => {
    show({ safety: 'No allergies or diet are applied to this order.' });
    const line = screen.getByText(/No allergies or diet are applied/);
    const approve = screen.getByRole('button', { name: /approve/i });
    expect(line.compareDocumentPosition(approve)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });
  it('a card stored before limits were recorded claims nothing', () => {
    show({});
    expect(screen.queryByText(/limit/i)).toBeNull();
  });
});

describe('sse parsing', () => {
  it('returns complete events and keeps the unfinished tail', () => {
    expect(parseSse('event: tool\ndata: {"a":1}\n\nevent: do')).toEqual({
      events: [{ event: 'tool', data: '{"a":1}' }],
      rest: 'event: do',
    });
  });
  it('a stream that ends without done is an error the person can retry', async () => {
    routes = { 'POST /api/chat': () => sse(['tool', { tool: 'search_restaurants', ok: true }]) };
    const seen: string[] = [];
    await expect(chat({ message: 'hi' }, (t) => seen.push(t.tool))).rejects.toMatchObject({
      code: 'STREAM_ENDED',
    });
    expect(seen).toEqual(['search_restaurants']);
  });
});

describe('sign-in gate and signup', () => {
  it('shows the sign-in form without a session, and signup sends the address and keeps the csrf token for later calls', async () => {
    routes = {
      'POST /api/auth/csrf': () => json({ error: { code: 'UNAUTHENTICATED', message: 'no' } }, 401),
    };
    render(<App />);
    await screen.findByRole('form', { name: 'Sign in' });
    fireEvent.click(screen.getByText('Create an account'));
    const form = screen.getByRole('form', { name: 'Sign up' });
    expect((within(form).getByLabelText(/Delivery address/) as HTMLInputElement).required).toBe(
      true,
    );
    expect((within(form).getByLabelText(/Delivery address/) as HTMLInputElement).maxLength).toBe(
      300,
    );

    signedIn({ 'POST /api/auth/signup': () => json({ user, csrf_token: 'csrf-signup' }, 201) });
    fireEvent.change(within(form).getByLabelText('Email'), { target: { value: 'a@b.co' } });
    fireEvent.change(within(form).getByLabelText('Password'), {
      target: { value: 'correct horse battery' },
    });
    fireEvent.change(within(form).getByLabelText(/Delivery address/), {
      target: { value: '12 MG Road' },
    });
    fireEvent.submit(form);
    await screen.findByLabelText('Conversation');
    expect(calls.find((c) => c.key === 'POST /api/auth/signup')?.body).toMatchObject({
      delivery_address: '12 MG Road',
    });
    await waitFor(() => expect(calls.find((c) => c.key === 'GET /api/web/cart')).toBeTruthy());
  });

  it("a server refusal is shown as the server's own words", async () => {
    routes = {
      'POST /api/auth/csrf': () => json({}, 401),
      'POST /api/auth/login': () =>
        json(
          { error: { code: 'INVALID_CREDENTIALS', message: 'Email or password is incorrect' } },
          401,
        ),
    };
    render(<App />);
    const form = await screen.findByRole('form', { name: 'Sign in' });
    fireEvent.submit(form);
    expect((await screen.findByRole('alert')).textContent).toBe('Email or password is incorrect');
  });

  it('the profile editor keeps the address required and sends the change with the csrf header', async () => {
    signedIn({
      'PUT /api/profile': ({ body }) =>
        json({ user: { ...user, delivery_address: String(body?.delivery_address) } }),
    });
    render(<App />);
    await screen.findByLabelText('Conversation');
    fireEvent.click(screen.getByText('Profile'));
    const form = screen.getByRole('form', { name: 'Profile' });
    const box = within(form).getByLabelText(/Delivery address/) as HTMLInputElement;
    expect(box.required).toBe(true);
    fireEvent.change(box, { target: { value: '5 Park Street' } });
    fireEvent.submit(form);
    await waitFor(() => expect(screen.getByText(/5 Park Street/)).toBeTruthy());
    expect(calls.find((c) => c.key === 'PUT /api/profile')?.headers.get('x-csrf-token')).toBe(
      'csrf-1',
    );
  });
});

describe('chat', () => {
  it('restores history, shows tool activity, results, the preview, and Approve sends only the approve request', async () => {
    signedIn({
      'GET /api/chat/history': () =>
        json({
          conversation_id: 'c1',
          live_preview: null,
          messages: [
            { role: 'user', text: 'earlier hello' },
            { role: 'assistant', text: 'earlier hi' },
          ],
        }),
    });
    render(<App />);
    await screen.findByText('earlier hello');
    const hostile = '<img src=x onerror="window.pwned=1">Dosa';
    routes['POST /api/chat'] = () =>
      sse(
        ['tool', { tool: 'search_restaurants', ok: true, ms: 5 }],
        ['tool', { tool: 'preview_order', ok: true, ms: 7 }],
        [
          'done',
          {
            conversation_id: 'c1',
            reply: 'Here is your preview.',
            trace: [
              { tool: 'search_restaurants', ok: true },
              { tool: 'preview_order', ok: true },
            ],
            order: null,
            card: preview,
            results: {
              restaurants: [
                {
                  restaurant_id: 'R1',
                  name: hostile,
                  city: 'Pune',
                  eligible: true,
                  blocked_reasons: [],
                  dishes: [
                    {
                      dish_id: 'D1',
                      name: 'Masala Dosa',
                      price_inr: 380,
                      eligible: true,
                      blocked_reasons: [],
                    },
                    {
                      dish_id: 'D2',
                      name: 'Fish Fry',
                      price_inr: 300,
                      eligible: false,
                      blocked_reasons: ['fish allergy'],
                    },
                  ],
                },
              ],
              menu: null,
              hidden: null,
            },
          },
        ],
      );
    routes['GET /api/chat/history'] = () =>
      json({ conversation_id: 'c1', live_preview: 'p1', messages: [] });
    await type(screen.getByLabelText('Message'), 'dosa please');
    await screen.findByText('Here is your preview.');
    expect(calls.find((c) => c.key === 'POST /api/chat')?.headers.get('x-csrf-token')).toBe(
      'csrf-1',
    );
    expect(calls.find((c) => c.key === 'POST /api/chat')?.body).toEqual({
      message: 'dosa please',
      conversation_id: 'c1',
      preview_id: null,
      client_message_id: expect.any(String),
    });
    expect(screen.getByText(/Searched restaurants · Prepared an order preview/)).toBeTruthy();
    // catalogue text is text, never markup
    expect(screen.getByText(hostile)).toBeTruthy();
    expect(document.querySelector('img')).toBeNull();
    // the blocked dish shows the server's reason and offers no Add button
    expect(screen.getByText(/fish allergy/)).toBeTruthy();
    expect(screen.getAllByText('Add')).toHaveLength(1);
    // the live preview can be approved; the request carries no id, only the intent
    const approve = await screen.findByText('Approve and place order');
    routes['POST /api/chat'] = () =>
      sse([
        'done',
        {
          conversation_id: 'c1',
          reply: 'Placed!',
          trace: [{ tool: 'place_order', ok: true }],
          card: null,
          results: null,
          order: {
            kind: 'order',
            order_id: 'o1',
            status: 'PLACED',
            total_inr: 420,
            eta_minutes: 35,
          },
        },
      ]);
    routes['GET /api/web/orders/o1'] = () =>
      json({
        order_id: 'o1',
        status: 'PLACED',
        eta_minutes: 35,
        history: [{ status: 'PLACED', at: '2026-12-23T10:00:00Z' }],
      });
    fireEvent.click(approve);
    await screen.findByText('Placed!');
    expect(calls.filter((c) => c.key === 'POST /api/chat').at(-1)?.body).toEqual({
      approve: true,
      preview_id: 'p1',
      acknowledge: [],
      conversation_id: 'c1',
      client_message_id: expect.any(String),
    });
    expect((await screen.findByTestId('status')).textContent).toBe('Placed');
    expect(JSON.stringify(calls.map((c) => c.body))).not.toMatch(/tgc_|confirmation/);
  });

  it('over-budget and high-value approvals need their boxes ticked, and carry exactly what was ticked', async () => {
    const hard = { ...preview, needs_over_budget_ack: true, needs_high_value_ack: true };
    signedIn({
      'GET /api/chat/history': () =>
        json({
          conversation_id: 'c1',
          live_preview: 'p1',
          messages: [{ role: 'card', card: hard }],
        }),
    });
    render(<App />);
    const approve = (await screen.findByText('Approve and place order')) as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText(/over my budget/));
    expect(approve.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText(/high-value/));
    expect(approve.disabled).toBe(false);
    routes['POST /api/chat'] = () =>
      sse([
        'done',
        { conversation_id: 'c1', reply: 'ok', trace: [], card: null, order: null, results: null },
      ]);
    fireEvent.click(approve);
    await screen.findByText('ok');
    expect(calls.filter((c) => c.key === 'POST /api/chat').at(-1)?.body).toMatchObject({
      approve: true,
      acknowledge: ['over_budget', 'high_value'],
    });
  });

  it('a typed message names the preview card on the screen: the newest one, live or not', async () => {
    const card = (preview_id: string) => ({ role: 'card', card: { ...preview, preview_id } });
    signedIn({
      'GET /api/chat/history': () =>
        json({ conversation_id: 'c1', live_preview: null, messages: [card('p1'), card('p2')] }),
    });
    render(<App />);
    await screen.findByLabelText('Conversation');
    await type(screen.getByLabelText('Message'), 'yes');
    await waitFor(() =>
      expect(calls.find((c) => c.key === 'POST /api/chat')?.body).toMatchObject({
        message: 'yes',
        preview_id: 'p2',
      }),
    );
  });

  it('a stale preview offers no Approve button', async () => {
    signedIn({
      'GET /api/chat/history': () =>
        json({
          conversation_id: 'c1',
          live_preview: null,
          messages: [{ role: 'card', card: preview }],
        }),
    });
    render(<App />);
    await screen.findByText(/no longer active/);
    expect(screen.queryByText('Approve and place order')).toBeNull();
  });

  it('a failed turn shows an error with Retry, and Retry sends the same request again without a second echo', async () => {
    signedIn();
    render(<App />);
    await screen.findByLabelText('Conversation');
    routes['POST /api/chat'] = () =>
      json(
        {
          error: {
            code: 'BUSY',
            message: 'The assistant is busy right now. Please try again in a few seconds.',
          },
        },
        503,
      );
    await type(screen.getByLabelText('Message'), 'hello genie');
    expect((await screen.findByRole('alert')).textContent).toContain('busy right now');
    routes['POST /api/chat'] = () =>
      sse([
        'done',
        {
          conversation_id: 'c9',
          reply: 'Hi there',
          trace: [],
          card: null,
          order: null,
          results: null,
        },
      ]);
    fireEvent.click(screen.getByText('Retry'));
    await screen.findByText('Hi there');
    expect(document.querySelectorAll('.msg.user')).toHaveLength(1); // Retry adds no second echo
    const posts = calls.filter((c) => c.key === 'POST /api/chat');
    const client_message_id = posts[0]!.body!.client_message_id;
    expect(client_message_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(posts.map((p) => p.body)).toEqual([
      { message: 'hello genie', preview_id: null, client_message_id },
      { message: 'hello genie', preview_id: null, client_message_id },
    ]);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  /** the connection drops after a tool ran; then the page asks the history about the message it sent */
  const drop = async (finished: boolean) => {
    signedIn();
    render(<App />);
    // the page's own first history request comes before the ones counted here
    await waitFor(async () =>
      expect((await screen.findByLabelText<HTMLInputElement>('Message')).disabled).toBe(false),
    );
    const asked: (string | null)[] = [];
    const plain = globalThis.fetch;
    vi.stubGlobal('fetch', (url: string, init: RequestInit = {}) => {
      if (url.startsWith('/api/chat/history')) {
        // Retry is not offered while the answer may still be there
        expect(screen.queryByText('Retry')).toBeNull();
        asked.push(new URL(url, 'https://x').searchParams.get('client_message_id'));
      }
      return plain(url, init);
    });
    routes['POST /api/chat'] = () => sse(['tool', { tool: 'add_to_cart', ok: true }]);
    routes['GET /api/chat/history'] = () =>
      json({
        conversation_id: finished ? 'c7' : null,
        live_preview: finished ? 'p1' : null,
        turn_finished: finished,
        messages: finished
          ? [
              { role: 'user', text: 'one dosa' },
              { role: 'assistant', text: 'Added one dosa.' },
              { role: 'card', card: preview },
            ]
          : [],
      });
    await type(screen.getByLabelText('Message'), 'one dosa');
    return asked;
  };
  const sentIds = () =>
    calls.filter((c) => c.key === 'POST /api/chat').map((c) => c.body!.client_message_id);

  it('a dropped connection whose turn finished: the saved answer is shown, live card included, and there is no Retry', async () => {
    const asked = await drop(true);
    await screen.findByText('Added one dosa.');
    await screen.findByText('Approve and place order');
    expect(asked).toEqual(sentIds());
    expect(screen.queryByText('Retry')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(document.querySelectorAll('.msg.user')).toHaveLength(1);
    // the next message is a new one, in the conversation the server named
    routes['POST /api/chat'] = () => json({ error: { code: 'BUSY', message: 'busy' } }, 503);
    await type(screen.getByLabelText('Message'), 'one dosa');
    await waitFor(() => expect(sentIds()).toHaveLength(2));
    expect(new Set(sentIds()).size).toBe(2);
    expect(calls.filter((c) => c.key === 'POST /api/chat').at(-1)?.body?.conversation_id).toBe(
      'c7',
    );
  });

  it('a dropped connection whose turn did not finish: Retry comes after the history was asked, with the same id', async () => {
    const asked = await drop(false);
    fireEvent.click(await screen.findByText('Retry'));
    await waitFor(() => expect(sentIds()).toHaveLength(2));
    expect(sentIds()[1]).toBe(sentIds()[0]);
    expect(asked[0]).toBe(sentIds()[0]);
    expect(document.querySelectorAll('.msg.user')).toHaveLength(1);
  });

  it('no connection at all: the history cannot be asked either, and Retry is offered', async () => {
    signedIn();
    render(<App />);
    await screen.findByLabelText('Conversation');
    const down = () => {
      throw new TypeError('Failed to fetch');
    };
    routes['POST /api/chat'] = down;
    routes['GET /api/chat/history'] = down;
    await type(screen.getByLabelText('Message'), 'one dosa');
    expect(await screen.findByText('Retry')).toBeTruthy();
  });

  it('the cart panel shows the server cart, including a blocked line and its reason, and refreshes after each turn', async () => {
    let cart: unknown = { ...emptyCart };
    signedIn({ 'GET /api/web/cart': () => json(cart) });
    render(<App />);
    await screen.findByText('Your cart is empty');
    cart = {
      items: [
        {
          dish_id: 'D2',
          name: 'Fish Fry',
          quantity: 2,
          line_total_inr: 600,
          eligible: false,
          blocked_reasons: ['fish allergy'],
        },
      ],
      subtotal_inr: 600,
      order_cap_inr: null,
      effective_cap_inr: 500,
    };
    routes['POST /api/chat'] = () =>
      sse([
        'done',
        {
          conversation_id: 'c1',
          reply: 'Added.',
          trace: [],
          card: null,
          order: null,
          results: null,
        },
      ]);
    await type(screen.getByLabelText('Message'), 'add fish fry');
    await screen.findByText(/2 × Fish Fry/);
    expect(screen.getByText(/fish allergy/)).toBeTruthy();
    expect(screen.getByText('Cap ₹500')).toBeTruthy();
  });
});

describe('tool labels tell what happened', () => {
  const order = {
    kind: 'order',
    order_id: 'o1',
    status: 'PLACED',
    total_inr: 420,
    eta_minutes: 35,
  };
  const placed = 'Placed the order';
  it.each([
    ['placed', { tool: 'place_order', ok: true }, order, placed],
    ['refused', { tool: 'place_order', ok: false }, null, 'Order attempt refused'],
    ['no order came back', { tool: 'place_order', ok: true }, null, 'Order attempt refused'],
    ['cart refused', { tool: 'add_to_cart', ok: false }, null, 'Cart not updated'],
    ['preview refused', { tool: 'preview_order', ok: false }, null, 'No preview made'],
    ['unknown tool', { tool: 'new_tool', ok: false }, null, 'new_tool failed'],
  ])('live turn: %s', async (_n, t, o, label) => {
    signedIn({
      'GET /api/web/orders/o1': () =>
        json({ order_id: 'o1', status: 'PLACED', eta_minutes: 35, history: [] }),
    });
    render(<App />);
    await screen.findByLabelText('Conversation');
    routes['POST /api/chat'] = () =>
      sse([
        'done',
        { conversation_id: 'c1', reply: 'ok', trace: [t], card: null, order: o, results: null },
      ]);
    await type(screen.getByLabelText('Message'), 'go');
    expect(await screen.findByText(label)).toBeTruthy();
    if (label !== placed) expect(screen.queryByText(placed)).toBeNull();
  });
  it('after a reload the history keeps the same labels', async () => {
    signedIn({
      'GET /api/chat/history': () =>
        json({
          conversation_id: 'c1',
          live_preview: null,
          messages: [
            { role: 'tools', tools: [{ tool: 'place_order', ok: false }] },
            { role: 'tools', tools: [{ tool: 'search_restaurants', ok: true }] },
          ],
        }),
    });
    render(<App />);
    expect(await screen.findByText('Order attempt refused')).toBeTruthy();
    expect(screen.getByText('Searched restaurants')).toBeTruthy();
    expect(screen.queryByText(placed)).toBeNull();
  });
});

describe('cart panel actions', () => {
  const line = (dish_id: string, name: string, blocked: string[] = []) => ({
    dish_id,
    beneficiary: 'self',
    name,
    quantity: 1,
    line_total_inr: 100,
    eligible: !blocked.length,
    blocked_reasons: blocked,
  });
  const cartWith = (...items: unknown[]) => ({
    items,
    subtotal_inr: 100 * items.length,
    order_cap_inr: null,
    effective_cap_inr: null,
  });
  const reply = (text: string) =>
    sse([
      'done',
      { conversation_id: 'c1', reply: text, trace: [], card: null, order: null, results: null },
    ]);
  const lastBody = () => calls.filter((c) => c.key === 'POST /api/chat').at(-1)?.body;

  it('Remove and Clear send the action, show the new cart, and end the preview; reasons are words, not codes', async () => {
    let cart = cartWith(line('D1', 'Idli'), line('D2', 'Lemon Rice', ['CITY_UNSUPPORTED']));
    let live: string | null = 'p1';
    signedIn({
      'GET /api/web/cart': () => json(cart),
      'GET /api/chat/history': () =>
        json({
          conversation_id: 'c1',
          live_preview: live,
          messages: [{ role: 'card', card: preview }],
        }),
    });
    render(<App />);
    await screen.findByText('Approve and place order');
    expect(await screen.findByText('Does not deliver to your city')).toBeTruthy();
    expect(document.body.textContent).not.toContain('CITY_UNSUPPORTED');

    routes['POST /api/chat'] = () => {
      cart = cartWith(line('D1', 'Idli'));
      live = null;
      return reply('Removed Lemon Rice.');
    };
    fireEvent.click(screen.getByLabelText('Remove Lemon Rice from cart'));
    await screen.findByText('Removed Lemon Rice.');
    expect(lastBody()).toEqual({
      cart: { dish_id: 'D2', beneficiary: 'self' },
      conversation_id: 'c1',
      client_message_id: expect.any(String),
    });
    await waitFor(() => expect(screen.queryByLabelText('Remove Lemon Rice from cart')).toBeNull());
    await waitFor(() => expect(screen.queryByText('Approve and place order')).toBeNull());

    routes['POST /api/chat'] = () => {
      cart = cartWith();
      return reply('Your cart is empty now.');
    };
    fireEvent.click(screen.getByText('Clear cart'));
    await screen.findByText('Your cart is empty');
    expect(lastBody()).toEqual({
      cart: 'clear',
      conversation_id: 'c1',
      client_message_id: expect.any(String),
    });
    expect(screen.queryByText('Clear cart')).toBeNull();
  });

  it('saving the profile reloads the cart, so newly blocked lines show at once', async () => {
    let cart = cartWith(line('D1', 'Idli'));
    signedIn({
      'GET /api/web/cart': () => json(cart),
      'PUT /api/profile': () => {
        cart = cartWith(line('D1', 'Idli', ['CITY_UNSUPPORTED']));
        return json({ user: { ...user, city: 'Kolkata' } });
      },
    });
    render(<App />);
    await screen.findByText(/1 × Idli/);
    fireEvent.click(screen.getByText('Profile'));
    fireEvent.submit(screen.getByRole('form', { name: 'Profile' }));
    expect(await screen.findByText('Does not deliver to your city')).toBeTruthy();
  });

  it('after the chat saved an allergy, the profile form opens with it instead of saving the old one back', async () => {
    let now = user;
    signedIn({
      'GET /api/web/cart': () => json(cartWith()),
      'GET /api/profile': () => json({ user: now }),
      'POST /api/chat': () => {
        now = { ...user, allergens: ['dairy' as never] };
        return sse([
          'done',
          {
            conversation_id: 'c1',
            reply: 'Saved to your profile: nothing with dairy.',
            trace: [],
            card: null,
            order: null,
            results: null,
            profile_saved: true,
          },
        ]);
      },
    });
    render(<App />);
    await screen.findByText('Your cart is empty');
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'save it' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await screen.findByText(/^Saved to your profile/);
    fireEvent.click(screen.getByText('Profile'));
    await waitFor(() =>
      expect((screen.getByLabelText(/^Allergies/) as HTMLInputElement).defaultValue).toBe('dairy'),
    );
  });

  it('the search note keeps the counts and drops the agent wording', () => {
    expect(
      hiddenNote(
        '5 dishes hidden because they are not orderable for this user (3 CITY_UNSUPPORTED, 2 ALLERGEN_BLOCKED). Pass include_ineligible=true to see them. CITY_UNSUPPORTED: x.',
      ),
    ).toBe(
      'Some dishes are not shown. Does not deliver to your city: 3 · Contains an allergen you avoid: 2',
    );
    expect(hiddenNote('No dishes were hidden.')).toBe('No dishes were hidden.');
  });
});

describe('tracking card', () => {
  const card = {
    kind: 'order',
    order_id: 'o1',
    status: 'PLACED',
    total_inr: 420,
    eta_minutes: 35,
  } as const;
  it('polls every 3 seconds, shows the server status, and stops once delivered', async () => {
    vi.useFakeTimers();
    const seq = ['PLACED', 'PREPARING', 'DELIVERED', 'DELIVERED'];
    let n = 0;
    routes = {
      'GET /api/web/orders/o1': () =>
        json({ order_id: 'o1', status: seq[n++]!, eta_minutes: 10, history: [] }),
    };
    render(<OrderCardView card={card} />);
    const polls = () => calls.filter((c) => c.key === 'GET /api/web/orders/o1').length;
    await act(() => vi.advanceTimersByTimeAsync(10));
    expect(polls()).toBe(1);
    expect(screen.getByTestId('status').textContent).toBe('Placed');
    await act(() => vi.advanceTimersByTimeAsync(2900));
    expect(polls()).toBe(1); // not before 3 s
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(polls()).toBe(2);
    expect(screen.getByTestId('status').textContent).toBe('Preparing');
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(screen.getByTestId('status').textContent).toBe('Delivered');
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(polls()).toBe(3); // finished: no more polling
  });

  it('a failed poll shows a quiet notice and keeps trying', async () => {
    vi.useFakeTimers();
    let n = 0;
    routes = {
      'GET /api/web/orders/o1': () =>
        n++ === 0
          ? json({ error: { code: 'X', message: 'boom' } }, 503)
          : json({ order_id: 'o1', status: 'ACCEPTED', eta_minutes: 5, history: [] }),
    };
    render(<OrderCardView card={card} />);
    await act(() => vi.advanceTimersByTimeAsync(10));
    expect(screen.getByRole('alert').textContent).toContain('boom');
    await act(() => vi.advanceTimersByTimeAsync(3100));
    expect(screen.getByTestId('status').textContent).toBe('Accepted');
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('order history', () => {
  const past = {
    order_id: 'o1',
    restaurant_name: 'Dosa House',
    status: 'OUT_FOR_DELIVERY',
    total_inr: 1420,
    eta_minutes: 35,
    placed_at: '2026-12-20T07:30:00.000Z',
    items: [{ name: 'Masala Dosa', quantity: 2, line_total_inr: 1420 }],
  };
  const openOrders = async () => {
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Orders' }));
    return screen.findByRole('dialog', { name: 'Your orders' });
  };

  it('shows date, status, items and total as the server sent them, and tracking opens and closes in place', async () => {
    signedIn({
      'GET /api/web/orders': () =>
        json({
          orders: [
            past,
            { ...past, order_id: 'o0', restaurant_name: 'Old Place', status: 'CANCELLED' },
          ],
        }),
      'GET /api/web/orders/o1': () =>
        json({ order_id: 'o1', status: 'DELIVERED', eta_minutes: 35, history: [] }),
    });
    const dialog = await openOrders();
    const list = await within(dialog).findByRole('list', { name: 'Orders' });
    const [first, second] = [...list.children] as HTMLElement[];
    for (const t of ['Dosa House', 'Out for delivery', '2 × Masala Dosa'])
      expect(within(first!).getByText(t)).toBeTruthy();
    expect(within(first!).getAllByText('₹1,420')).toHaveLength(2); // the line and the total
    expect(first!.textContent).toMatch(/20 Dec 2026/);
    expect(within(second!).getByText('Cancelled')).toBeTruthy();
    expect(calls.some((c) => c.key === 'GET /api/web/orders/o1')).toBe(false); // nothing polls until asked

    const track = within(first!).getByRole('button', { name: /Track order from Dosa House/ });
    track.focus();
    fireEvent.click(track);
    expect((await within(first!).findByTestId('status')).textContent).toBeTruthy();
    await waitFor(() => expect(within(first!).getByTestId('status').textContent).toBe('Delivered'));
    expect(document.activeElement).toBe(track);
    expect(track.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(track);
    expect(within(first!).queryByTestId('status')).toBeNull();
    await waitFor(() =>
      expect(calls.filter((c) => c.key === 'GET /api/web/orders')).toHaveLength(2),
    );
  });

  it('says so when there are none, and a failure can be retried', async () => {
    let n = 0;
    signedIn({
      'GET /api/web/orders': () =>
        n++ === 0 ? json({ error: { code: 'X', message: 'boom' } }, 503) : json({ orders: [] }),
    });
    const dialog = await openOrders();
    expect((await within(dialog).findByRole('alert')).textContent).toContain('boom');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Retry' }));
    expect(await within(dialog).findByText('You have no orders yet')).toBeTruthy();
  });
});

describe('history loading', () => {
  it('the composer stays disabled until the history has loaded, so a message cannot be wiped by a late history response', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    signedIn({
      'GET /api/chat/history': async () => {
        await gate;
        return json({
          conversation_id: 'c1',
          live_preview: null,
          messages: [{ role: 'user', text: 'earlier hello' }],
        });
      },
    });
    render(<App />);
    const box = (await screen.findByLabelText('Message')) as HTMLInputElement;
    expect(box.disabled).toBe(true);
    fireEvent.change(box, { target: { value: 'too early' } });
    fireEvent.submit(box.closest('form')!);
    expect(calls.some((c) => c.key === 'POST /api/chat')).toBe(false);
    release();
    await screen.findByText('earlier hello');
    await waitFor(() => expect(box.disabled).toBe(false));
  });
});

describe('redesign behaviour', () => {
  it('delivery estimates are formatted but never hidden or capped: long ones keep the exact minutes the server sent', () => {
    expect(formatEta(45)).toBe('45 min');
    expect(formatEta(90)).toBe('1 h 30 min');
    expect(formatEta(120)).toBe('2 h (120 min)');
    expect(formatEta(1038)).toBe('17 h 18 min (1,038 min)');
    expect(inr(1234567)).toBe('₹12,34,567');
  });

  it("signup shows the server's own field messages next to the fields, tied to them for assistive technology", async () => {
    routes = {
      'POST /api/auth/csrf': () => json({}, 401),
      'POST /api/auth/signup': () =>
        json(
          {
            error: {
              code: 'VALIDATION',
              message: 'Invalid request',
              issues: [
                { path: 'delivery_address', message: 'delivery_address must not be blank' },
                { path: 'allergens.1', message: 'too long' },
              ],
            },
          },
          400,
        ),
    };
    render(<App />);
    await screen.findByRole('form', { name: 'Sign in' });
    fireEvent.click(screen.getByText('Create an account'));
    const form = screen.getByRole('form', { name: 'Sign up' });
    fireEvent.submit(form);
    const box = within(form).getByLabelText(/Delivery address/);
    await waitFor(() => expect(box.getAttribute('aria-invalid')).toBe('true'));
    const note = document.getElementById(box.getAttribute('aria-describedby')!);
    expect(note?.textContent).toBe('delivery_address must not be blank');
    expect(within(form).getByLabelText('Allergies').getAttribute('aria-invalid')).toBe('true'); // list items map to their field
    expect(within(form).getByLabelText('Email').getAttribute('aria-invalid')).toBeNull();
    expect(screen.getByRole('alert').textContent).toBe('Check the fields marked below');
    await waitFor(() => expect(document.activeElement).toBe(box)); // focus goes to the first field with a problem
  });

  it('on a small screen the cart opens as a dialog: focus moves in, Escape closes it, focus returns, the page behind is inert', async () => {
    const root = document.createElement('div');
    root.id = 'root';
    document.body.append(root);
    signedIn({
      'GET /api/web/cart': () =>
        json({
          items: [
            {
              dish_id: 'D1',
              name: 'Dosa',
              quantity: 2,
              line_total_inr: 600,
              eligible: true,
              blocked_reasons: [],
            },
          ],
          subtotal_inr: 600,
          order_cap_inr: null,
          effective_cap_inr: null,
        }),
    });
    render(<App />, { container: root });
    const bar = (await screen.findByText(/Cart · 2 items/)).closest('button') as HTMLButtonElement;
    expect(within(bar).getByText('₹600')).toBeTruthy(); // the server's subtotal, not a sum made here
    bar.focus();
    fireEvent.click(bar);
    const dialog = await screen.findByRole('dialog', { name: 'Your cart' });
    expect(root.hasAttribute('inert')).toBe(true);
    expect(dialog.contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(root.hasAttribute('inert')).toBe(false);
    expect(document.activeElement).toBe(bar);
    root.remove();
  });

  it('the profile opens as a dialog with the address field focused', async () => {
    signedIn();
    render(<App />);
    await screen.findByLabelText('Conversation');
    fireEvent.click(screen.getByText('Profile'));
    const dialog = await screen.findByRole('dialog', { name: 'Your profile' });
    expect(document.activeElement).toBe(within(dialog).getByLabelText(/Delivery address/));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close your profile' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('a new reply is announced through a polite live region, once', async () => {
    signedIn();
    render(<App />);
    await screen.findByLabelText('Conversation');
    routes['POST /api/chat'] = () =>
      sse([
        'done',
        {
          conversation_id: 'c1',
          reply: 'Found three places.',
          trace: [],
          card: null,
          order: null,
          results: null,
        },
      ]);
    await type(screen.getByLabelText('Message'), 'dosa');
    const live = document.querySelector('[aria-live="polite"]')!;
    await waitFor(() => expect(live.textContent).toBe('Genie: Found three places.'));
    expect(live.getAttribute('role')).toBe('status');
  });

  it('dishes carry a veg or non-veg mark only when the server said which; blocked dishes keep their reason and have no Add', async () => {
    signedIn();
    render(<App />);
    await screen.findByLabelText('Conversation');
    const d = (id: string, name: string, veg_type?: string, ok = true) => ({
      dish_id: id,
      name,
      price_inr: 100,
      ...(veg_type ? { veg_type } : {}),
      eligible: ok,
      blocked_reasons: ok ? [] : ['fish allergy'],
    });
    routes['POST /api/chat'] = () =>
      sse([
        'done',
        {
          conversation_id: 'c1',
          reply: 'ok',
          trace: [],
          card: null,
          order: null,
          results: {
            restaurants: [
              {
                restaurant_id: 'R1',
                name: 'Place',
                city: 'Pune',
                eta_minutes: 1038,
                eligible: true,
                blocked_reasons: [],
                dishes: [
                  d('D1', 'Paneer', 'veg'),
                  d('D2', 'Kebab', 'nonveg'),
                  d('D3', 'Mystery'),
                  d('D4', 'Fish Fry', 'nonveg', false),
                ],
              },
            ],
            menu: null,
            hidden: null,
          },
        },
      ]);
    await type(screen.getByLabelText('Message'), 'food');
    await screen.findByText('Paneer');
    expect(screen.getAllByRole('img', { name: 'Vegetarian' })).toHaveLength(1);
    expect(screen.getAllByRole('img', { name: 'Non-vegetarian' })).toHaveLength(2);
    expect(screen.getByText('17 h 18 min (1,038 min)')).toBeTruthy(); // long estimates are shown in full
    expect(screen.getAllByRole('button', { name: /^Add / })).toHaveLength(3);
    expect(screen.getByText(/Not available for you: fish allergy/)).toBeTruthy();
  });

  it('the route marks the server-reported stage as current, and a cancelled order lists what happened instead', async () => {
    routes = {
      'GET /api/web/orders/o1': () =>
        json({
          order_id: 'o1',
          status: 'PREPARING',
          eta_minutes: 20,
          history: [
            { status: 'PLACED', at: '2026-12-23T10:00:00Z' },
            { status: 'ACCEPTED', at: '2026-12-23T10:02:00Z' },
          ],
        }),
    };
    const card = {
      kind: 'order',
      order_id: 'o1',
      status: 'PLACED',
      total_inr: 420,
      eta_minutes: 35,
    } as const;
    const { unmount } = render(<OrderCardView card={card} />);
    await waitFor(() => expect(screen.getByTestId('status').textContent).toBe('Preparing'));
    const now = document.querySelector('[aria-current="step"]')!;
    expect(now.textContent).toContain('Preparing');
    expect(document.querySelectorAll('.route li.done')).toHaveLength(2);
    unmount();
    routes = {
      'GET /api/web/orders/o1': () =>
        json({
          order_id: 'o1',
          status: 'CANCELLED',
          eta_minutes: null,
          history: [
            { status: 'PLACED', at: '2026-12-23T10:00:00Z' },
            { status: 'CANCELLED', at: '2026-12-23T10:05:00Z' },
          ],
        }),
    };
    render(<OrderCardView card={card} />);
    await waitFor(() => expect(screen.getByTestId('status').textContent).toBe('Cancelled'));
    expect(document.querySelector('[aria-current="step"]')).toBeNull();
    expect(document.querySelectorAll('.route.plain li')).toHaveLength(2);
  });
});
