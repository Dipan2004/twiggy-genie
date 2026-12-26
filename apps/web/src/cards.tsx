import { Clock, MapPin, Plus, ShieldAlert, Wallet } from 'lucide-react';
import { useEffect, useState } from 'react';
import {
  api,
  formatEta,
  hiddenNote,
  inr,
  reasons,
  type Acting,
  type Dish,
  type OrderCard,
  type OrderStatus,
  type PreviewCard,
  type Results,
} from './api.ts';
import { VegMark } from './ui.tsx';

/** Everything below renders server data as plain text. Dish and restaurant names come from catalogue data and are never HTML. */

const Dishes = ({ dishes, onAsk }: { dishes: Dish[]; onAsk: (m: string) => void }) => (
  <ul className="dishes">
    {dishes.map((d) => (
      <li key={d.dish_id} className={d.eligible ? 'dish' : 'dish blocked'}>
        <VegMark type={d.veg_type} />
        <span className="dish-main">
          <span className="dish-name">{d.name}</span>
          {!d.eligible && (
            <span className="why">
              Not available for you: {reasons(d.blocked_reasons) || 'blocked'}
            </span>
          )}
        </span>
        <span className="amt">{inr(d.price_inr)}</span>
        {d.eligible ? (
          <button
            type="button"
            className="btn small"
            aria-label={`Add ${d.name} to cart`}
            onClick={() => onAsk(`Add dish ${d.dish_id} to my cart.`)}
          >
            <Plus size={16} strokeWidth={1.5} aria-hidden />
            Add
          </button>
        ) : (
          <span className="dish-spacer" aria-hidden />
        )}
      </li>
    ))}
  </ul>
);

export function ResultsCard({ results, onAsk }: { results: Results; onAsk: (m: string) => void }) {
  return (
    <section className="card results" aria-label="Search results">
      {results.restaurants?.map((r) => (
        <div className="rest" key={r.restaurant_id}>
          <div className="rest-head">
            <h4>
              <span className="rname">{r.name}</span>
              {r.city && <span className="meta">{r.city}</span>}
              {r.eta_minutes != null && <span className="meta">{formatEta(r.eta_minutes)}</span>}
            </h4>
            <button
              type="button"
              className="btn quiet small"
              onClick={() => onAsk(`Show me the menu of ${r.restaurant_id}.`)}
            >
              Full menu
            </button>
          </div>
          {!r.eligible && <p className="why">{reasons(r.blocked_reasons)}</p>}
          <Dishes dishes={r.dishes} onAsk={onAsk} />
        </div>
      ))}
      {results.menu && (
        <div className="rest">
          <div className="rest-head">
            <h4>
              <span className="rname">{results.menu.restaurant.name}</span>
              <span className="meta">Menu</span>
            </h4>
          </div>
          <Dishes dishes={results.menu.dishes} onAsk={onAsk} />
        </div>
      )}
      {results.hidden && <p className="note">{hiddenNote(results.hidden)}</p>}
    </section>
  );
}

/** Approve is a request to the server, which decides. The boxes only carry what the person ticked. Every amount is the server's. */
export function PreviewCardView({
  card,
  live,
  busy,
  onApprove,
}: {
  card: PreviewCard;
  live: boolean;
  busy: boolean;
  onApprove: (a: Acting) => void;
}) {
  const [over, setOver] = useState(false);
  const [high, setHigh] = useState(false);
  const ready = (!card.needs_over_budget_ack || over) && (!card.needs_high_value_ack || high);
  return (
    <section className="card bill" aria-label="Order preview">
      <h4>Order preview</h4>
      <ul className="lines">
        {card.items.map((i, k) => (
          <li key={k}>
            <span className="nm">
              {i.quantity} × {i.name}
            </span>
            <span className="leader" aria-hidden />
            <span className="amt">{inr(i.line_total_inr)}</span>
          </li>
        ))}
      </ul>
      <p className="total">
        <span>Total</span>
        <b className="amt">{inr(card.total_inr)}</b>
      </p>
      {card.effective_cap_inr !== undefined && (
        <p className="meta-line">
          <Wallet size={16} strokeWidth={1.5} aria-hidden />{' '}
          {card.effective_cap_inr === null
            ? 'No limit applied'
            : card.order_cap_inr != null
              ? `Limit for this order: ${inr(card.effective_cap_inr)}`
              : `Limit: ${inr(card.effective_cap_inr)} (your profile budget)`}
        </p>
      )}
      <p className="meta-line">
        <MapPin size={16} strokeWidth={1.5} aria-hidden /> To {card.delivery_address}
      </p>
      <p className="meta-line">
        <Clock size={16} strokeWidth={1.5} aria-hidden /> About {formatEta(card.eta_minutes)}
      </p>
      {card.safety && (
        <p className="meta-line safety">
          <ShieldAlert size={16} strokeWidth={1.5} aria-hidden /> {card.safety}
        </p>
      )}
      {live && card.needs_over_budget_ack && (
        <label className="check">
          <input type="checkbox" checked={over} onChange={(e) => setOver(e.target.checked)} /> I
          know{' '}
          {card.over_budget_by_inr === undefined
            ? 'the limit of this order is'
            : `this is ${inr(card.over_budget_by_inr)}`}{' '}
          over my budget. This is for this order only; my saved budget stays the same.
        </label>
      )}
      {live && card.needs_high_value_ack && (
        <label className="check">
          <input type="checkbox" checked={high} onChange={(e) => setHigh(e.target.checked)} /> I
          confirm this high-value order
        </label>
      )}
      {live ? (
        <button
          type="button"
          className="btn primary block"
          disabled={busy || !ready}
          onClick={() =>
            onApprove({
              approve: true,
              preview_id: card.preview_id,
              acknowledge: [
                ...(over ? (['over_budget'] as const) : []),
                ...(high ? (['high_value'] as const) : []),
              ],
            })
          }
        >
          Approve and place order
        </button>
      ) : (
        <p className="note">This preview is no longer active</p>
      )}
    </section>
  );
}

const DONE = new Set(['DELIVERED', 'CANCELLED']);
const STAGES: [string, string][] = [
  ['PLACED', 'Placed'],
  ['ACCEPTED', 'Accepted'],
  ['PREPARING', 'Preparing'],
  ['OUT_FOR_DELIVERY', 'Out for delivery'],
  ['DELIVERED', 'Delivered'],
];
export const human = (s: string) => {
  const t = s.toLowerCase().replace(/_/g, ' ');
  return t.charAt(0).toUpperCase() + t.slice(1);
};
const clock = (iso: string) =>
  new Date(iso).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });

/** Tracking card: polls the server every 3 seconds until the order is finished. The route only reflects the status the server reports. */
export function OrderCardView({ card }: { card: OrderCard }) {
  const [s, setS] = useState<OrderStatus | null>(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      try {
        const r = await api<OrderStatus>('GET', `/api/web/orders/${card.order_id}`);
        if (stop) return;
        setS(r);
        setErr('');
        if (DONE.has(r.status)) return;
      } catch (e) {
        if (stop) return;
        setErr((e as Error).message);
      }
      timer = setTimeout(tick, 3000);
    };
    void tick();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [card.order_id]);
  const status = s?.status ?? card.status;
  const at = new Map((s?.history ?? []).map((h) => [h.status, h.at]));
  const idx = STAGES.findIndex(([k]) => k === status);
  return (
    <section className="card order" aria-label="Order status">
      <h4>
        Order placed <span className="amt">{inr(card.total_inr)}</span>
      </h4>
      <p className="status-line">
        <b data-testid="status" className={status === 'CANCELLED' ? 'bad' : ''}>
          {human(status)}
        </b>
        {s?.eta_minutes != null && !DONE.has(status) ? (
          <span> · about {formatEta(s.eta_minutes)} left</span>
        ) : null}
      </p>
      {idx >= 0 ? (
        <ol className="route">
          {STAGES.map(([k, label], i) => (
            <li
              key={k}
              className={i < idx ? 'done' : i === idx ? 'now' : ''}
              {...(i === idx ? { 'aria-current': 'step' as const } : {})}
            >
              <span className="stage">{label}</span>
              <span className="when">{at.get(k) ? clock(at.get(k)!) : ''}</span>
            </li>
          ))}
        </ol>
      ) : (
        s && (
          <ol className="route plain">
            {s.history.map((h, i) => (
              <li key={i}>
                <span className="stage">{human(h.status)}</span>
                <span className="when">{clock(h.at)}</span>
              </li>
            ))}
          </ol>
        )
      )}
      {err && (
        <p className="why" role="alert">
          Could not refresh: {err}. Retrying
        </p>
      )}
    </section>
  );
}
