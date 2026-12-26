import { ChevronUp, RefreshCw, SendHorizontal, ShoppingBag, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  api,
  chat,
  inr,
  reasons,
  type Acting,
  type Cart,
  type CartItem,
  type Profile,
  type Row,
  type TraceItem,
} from './api.ts';
import { OrderCardView, PreviewCardView, ResultsCard } from './cards.tsx';
import { Sheet } from './ui.tsx';

interface History {
  conversation_id: string | null;
  messages: Row[];
  live_preview: string | null;
  /** only when asked about a message: its turn is finished, and its answer is in `messages` */
  turn_finished?: boolean;
}

/** [while it runs, once it has worked, if it did not work] */
const TOOL_LABEL: Record<string, [string, string, string]> = {
  search_restaurants: ['Searching restaurants', 'Searched restaurants', 'Search failed'],
  get_menu: ['Reading a menu', 'Read a menu', 'Could not read the menu'],
  add_to_cart: ['Updating your cart', 'Updated your cart', 'Cart not updated'],
  view_cart: ['Checking your cart', 'Checked your cart', 'Could not check your cart'],
  preview_order: ['Preparing an order preview', 'Prepared an order preview', 'No preview made'],
  place_order: ['Placing the order', 'Placed the order', 'Order attempt refused'],
  track_order: ['Checking your order', 'Checked your order', 'Could not check your order'],
  cancel_order: ['Cancelling the order', 'Cancelled the order', 'Order not cancelled'],
};
const failedLabel = (t: string) => TOOL_LABEL[t]?.[2] ?? `${t} failed`;
const doing = (t: { tool: string; ok: boolean }) =>
  t.ok ? (TOOL_LABEL[t.tool]?.[0] ?? t.tool) : failedLabel(t.tool);
const did = (t: { tool: string; ok: boolean }) =>
  t.ok ? (TOOL_LABEL[t.tool]?.[1] ?? t.tool) : failedLabel(t.tool);

const STARTERS = [
  'Find me a veg dosa under ₹300',
  'Something filling for dinner, no fish',
  'Show me what is open near me',
];

function CartContents({
  cart,
  error,
  busy,
  onRefresh,
  onRemove,
  onClear,
}: {
  cart: Cart | null;
  error: string;
  busy: boolean;
  onRefresh: () => void;
  onRemove: (i: CartItem) => void;
  onClear: () => void;
}) {
  return (
    <>
      <div className="panel-head">
        <h3>Your cart</h3>
        <button type="button" className="icon-btn" aria-label="Refresh cart" onClick={onRefresh}>
          <RefreshCw size={16} strokeWidth={1.5} aria-hidden />
        </button>
      </div>
      {error && (
        <p role="alert" className="why">
          {error}
        </p>
      )}
      {!cart ? (
        <p className="note">Loading</p>
      ) : cart.items.length === 0 ? (
        <p className="note">Your cart is empty</p>
      ) : (
        <>
          <ul className="lines">
            {cart.items.map((i) => (
              <li key={`${i.dish_id} ${i.beneficiary}`} className={i.eligible ? '' : 'blocked'}>
                <span className="nm">
                  {i.quantity} × {i.name}
                </span>
                <span className="leader" aria-hidden />
                <span className="amt">{inr(i.line_total_inr)}</span>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={`Remove ${i.name} from cart`}
                  disabled={busy}
                  onClick={() => onRemove(i)}
                >
                  <X size={16} strokeWidth={1.5} aria-hidden />
                </button>
                {!i.eligible && <span className="why wide">{reasons(i.blocked_reasons)}</span>}
              </li>
            ))}
          </ul>
          <p className="total">
            <span>Subtotal</span>
            <b className="amt">{inr(cart.subtotal_inr)}</b>
          </p>
          {cart.effective_cap_inr != null && (
            <p className="note">Cap {inr(cart.effective_cap_inr)}</p>
          )}
          <button type="button" className="btn small clear-cart" disabled={busy} onClick={onClear}>
            Clear cart
          </button>
        </>
      )}
    </>
  );
}

export function Chat({ user, onProfileSaved }: { user: Profile; onProfileSaved?: () => void }) {
  const [rows, setRows] = useState<Row[]>([]);
  const [conv, setConv] = useState<string | undefined>();
  const [live, setLive] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [activity, setActivity] = useState<TraceItem[]>([]);
  const [err, setErr] = useState<{ message: string; retry: () => void } | null>(null);
  const [cart, setCart] = useState<Cart | null>(null);
  const [cartErr, setCartErr] = useState('');
  const [boot, setBoot] = useState<'loading' | 'ok' | 'failed'>('loading');
  const [sheet, setSheet] = useState(false);
  const [announce, setAnnounce] = useState('');
  const logRef = useRef<HTMLElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true); // follow new content only while the reader is at the bottom

  const loadCart = useCallback(async () => {
    try {
      setCart(await api<Cart>('GET', '/api/web/cart'));
      setCartErr('');
    } catch (e) {
      setCartErr(`Could not load your cart: ${(e as Error).message}`);
    }
  }, []);
  /** conversation id and which preview (if any) can still be approved; the server decides, the page only reflects it */
  const sync = useCallback(async (withRows: boolean, sent = '') => {
    const about = sent && `?client_message_id=${sent}`;
    const h = await api<History>('GET', `/api/chat/history${about}`);
    if (h.conversation_id) setConv(h.conversation_id);
    setLive(h.live_preview);
    if (withRows || h.turn_finished) setRows(h.messages);
    return h;
  }, []);
  const start = useCallback(() => {
    setBoot('loading');
    sync(true).then(
      () => setBoot('ok'),
      () => setBoot('failed'),
    );
    void loadCart();
  }, [sync, loadCart]);
  useEffect(start, [start]);
  // a saved profile can change what the cart may hold; the first load is `start`'s job
  const seenUser = useRef(user);
  useEffect(() => {
    if (seenUser.current === user) return;
    seenUser.current = user;
    void loadCart();
  }, [user, loadCart]);

  const toEnd = () => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  };
  useEffect(() => {
    if (stick.current) toEnd();
  }, [rows, activity, err, busy, boot]);
  // cards grow after they render (the tracking card fills in after its first poll)
  useEffect(() => {
    const inner = innerRef.current;
    if (!inner || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => stick.current && toEnd());
    ro.observe(inner);
    return () => ro.disconnect();
  }, []);

  const act = (body: Acting, echo: string) =>
    turn(
      {
        ...body,
        ...(conv ? { conversation_id: conv } : {}),
        client_message_id: crypto.randomUUID(),
      },
      echo,
    );
  /** Retry sends exactly the same request again, id included: the server answers a finished one from its record. */
  async function turn(body: Acting, echo?: string) {
    setBusy(true);
    setErr(null);
    setActivity([]);
    stick.current = true;
    setAnnounce('Working on it');
    if (echo) setRows((r) => [...r, { role: 'user', text: echo }]);
    try {
      const r = await chat(body, (t) => {
        setActivity((a) => [...a, t]);
        setAnnounce(doing(t));
      });
      setConv(r.conversation_id);
      setRows((x) => [
        ...x,
        ...(r.trace.length
          ? [
              {
                role: 'tools',
                // an order is placed only when the server also returned it
                tools: r.trace.map((t) => ({
                  tool: t.tool,
                  ok: t.ok && (t.tool !== 'place_order' || r.order !== null),
                })),
              } as Row,
            ]
          : []),
        ...(r.results && (r.results.restaurants || r.results.menu)
          ? [{ role: 'results', results: r.results } as Row]
          : []),
        { role: 'assistant', text: r.reply },
        ...(r.card ? [{ role: 'card', card: r.card } as Row] : []),
        ...(r.order ? [{ role: 'card', card: r.order } as Row] : []),
      ]);
      setAnnounce(
        `Genie: ${r.reply}` +
          (r.card ? ` Order preview ready, total ${inr(r.card.total_inr)}.` : '') +
          (r.order ? ' Order placed.' : ''),
      );
      if (r.profile_saved) onProfileSaved?.();
      void sync(false).catch(() => undefined);
    } catch (e) {
      // the turn may have finished although its answer never arrived: then the history has the answer, and there is nothing to retry
      const h = await sync(false, body.client_message_id).catch(() => null);
      if (h?.turn_finished) {
        const last = h.messages.findLast((m) => m.role === 'assistant');
        setAnnounce(`Genie: ${last?.text ?? 'Done.'}`);
        onProfileSaved?.(); // the answer was lost, and it may have been that one
      } else {
        setErr({ message: (e as Error).message, retry: () => void turn(body) });
        setAnnounce(`Something went wrong. ${(e as Error).message}`);
      }
    } finally {
      setBusy(false);
      setActivity([]);
      void loadCart();
    }
  }

  const lastPreview = rows.findLast((r) => r.role === 'card' && r.card.kind === 'preview');
  const onScreen =
    lastPreview?.role === 'card' && lastPreview.card.kind === 'preview'
      ? lastPreview.card.preview_id
      : null;
  /** what the person typed, with the preview they were looking at: a yes cannot mean one they have not seen */
  const say = (text: string) => act({ message: text, preview_id: onScreen }, text);
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = e.currentTarget;
    const text = String(new FormData(f).get('message') ?? '').trim();
    if (!text || busy || boot !== 'ok') return; // not before the history has loaded, or it would overwrite this message
    f.reset();
    void say(text);
  };
  const ask = (m: string) => !busy && boot === 'ok' && void say(m);
  const panel = {
    cart,
    error: cartErr,
    busy: busy || boot !== 'ok',
    onRefresh: () => void loadCart(),
    onRemove: (i: CartItem) =>
      void act(
        { cart: { dish_id: i.dish_id, beneficiary: i.beneficiary } },
        `Remove ${i.name} from my cart.`,
      ),
    onClear: () => void act({ cart: 'clear' }, 'Clear my cart.'),
  };
  const count = cart?.items.reduce((n, i) => n + i.quantity, 0) ?? 0;

  if (boot === 'failed')
    return (
      <p role="alert" className="center error">
        Could not load your conversation.{' '}
        <button type="button" className="btn small" onClick={start}>
          Retry
        </button>
      </p>
    );
  return (
    <div className="chat">
      <div className="thread">
        <main
          className="log"
          aria-label="Conversation"
          ref={logRef}
          onScroll={(e) => {
            const el = e.currentTarget;
            stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 96;
          }}
        >
          <div className="log-inner" ref={innerRef}>
            {boot === 'loading' && <p className="note">Loading</p>}
            {boot === 'ok' && rows.length === 0 && (
              <section className="empty">
                <h2>Describe a meal, then approve the order</h2>
                <p>
                  I search restaurants that fit your diet and allergies, fill your cart and show the
                  bill. Nothing is placed until you press Approve.
                </p>
                <div className="starters">
                  {STARTERS.map((s) => (
                    <button key={s} type="button" className="btn small" onClick={() => ask(s)}>
                      {s}
                    </button>
                  ))}
                </div>
              </section>
            )}
            {rows.map((r, i) => {
              if (r.role === 'user')
                return (
                  <p key={i} className="msg user">
                    {r.text}
                  </p>
                );
              if (r.role === 'assistant')
                return (
                  <p key={i} className="msg assistant">
                    {r.text}
                  </p>
                );
              if (r.role === 'tools')
                return (
                  <p key={i} className="tools">
                    {r.tools.map(did).join(' · ')}
                  </p>
                );
              if (r.role === 'results')
                return <ResultsCard key={i} results={r.results} onAsk={ask} />;
              return r.card.kind === 'preview' ? (
                <PreviewCardView
                  key={i}
                  card={r.card}
                  live={r === lastPreview && live === r.card.preview_id}
                  busy={busy}
                  onApprove={(a) => void act(a, 'Approve')}
                />
              ) : (
                <OrderCardView key={i} card={r.card} />
              );
            })}
            {busy && (
              <p className="tools working" aria-hidden>
                {activity.length ? `${activity.map(doing).join(' · ')} …` : 'Thinking …'}
              </p>
            )}
            {err && (
              <p role="alert" className="form-error">
                {err.message}{' '}
                <button type="button" className="btn small" onClick={err.retry}>
                  Retry
                </button>
              </p>
            )}
          </div>
        </main>
        <button
          type="button"
          className="cartbar"
          aria-haspopup="dialog"
          onClick={() => setSheet(true)}
        >
          <ShoppingBag size={18} strokeWidth={1.5} aria-hidden />
          <span className="cartbar-label">
            Cart{cart ? ` · ${count} ${count === 1 ? 'item' : 'items'}` : ''}
          </span>
          {cart && <span className="amt">{inr(cart.subtotal_inr)}</span>}
          <ChevronUp size={16} strokeWidth={1.5} aria-hidden />
        </button>
        <p className="note composer-note">
          Save allergies on your profile; chat can miss some wordings.
        </p>
        <form className="composer" onSubmit={submit}>
          <input
            name="message"
            aria-label="Message"
            placeholder="Describe what you want to eat"
            maxLength={2000}
            autoComplete="off"
            disabled={busy || boot !== 'ok'}
          />
          <button
            type="submit"
            className="btn primary"
            aria-label="Send"
            disabled={busy || boot !== 'ok'}
          >
            <SendHorizontal size={18} strokeWidth={1.5} aria-hidden />
            <span className="label">Send</span>
          </button>
        </form>
      </div>
      <aside className="rail" aria-label="Your cart">
        <CartContents {...panel} />
      </aside>
      {sheet && (
        <Sheet title="Your cart" onClose={() => setSheet(false)}>
          <CartContents {...panel} />
        </Sheet>
      )}
      <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {announce}
      </div>
    </div>
  );
}
