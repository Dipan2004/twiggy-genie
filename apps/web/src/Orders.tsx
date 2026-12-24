import { useCallback, useEffect, useState } from 'react';
import { api, inr, type OrderSummary } from './api.ts';
import { human, OrderCardView } from './cards.tsx';

const when = (iso: string) =>
  new Date(iso).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' });

/** The signed-in person's orders, newest first, as the server lists them. Tracking opens in place, so focus is never lost. */
export function Orders() {
  const [orders, setOrders] = useState<OrderSummary[] | null>(null);
  const [err, setErr] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      setOrders((await api<{ orders: OrderSummary[] }>('GET', '/api/web/orders')).orders);
      setErr('');
    } catch (e) {
      setErr((e as Error).message);
    }
  }, []);
  useEffect(() => void load(), [load]);

  if (err)
    return (
      <p role="alert" className="form-error">
        Could not load your orders: {err}{' '}
        <button type="button" className="btn small" onClick={() => void load()}>
          Retry
        </button>
      </p>
    );
  if (!orders) return <p className="note">Loading</p>;
  if (!orders.length) return <p className="note">You have no orders yet</p>;
  return (
    <ul className="orders" aria-label="Orders">
      {orders.map((o) => {
        const tracking = open === o.order_id;
        return (
          <li key={o.order_id}>
            <div className="rest-head">
              <h4>
                <span className="rname">{o.restaurant_name}</span>
                <span className="meta">{when(o.placed_at)}</span>
              </h4>
              <button
                type="button"
                className="btn small"
                aria-expanded={tracking}
                aria-label={`${tracking ? 'Hide' : 'Track'} order from ${o.restaurant_name}, ${when(o.placed_at)}`}
                onClick={() => {
                  setOpen(tracking ? null : o.order_id);
                  if (tracking) void load(); // the status may have moved on while it was open
                }}
              >
                {tracking ? 'Hide' : 'Track'}
              </button>
            </div>
            {!tracking && (
              <p className="status-line">
                <b className={o.status === 'CANCELLED' ? 'bad' : ''}>{human(o.status)}</b>
              </p>
            )}
            <ul className="lines">
              {o.items.map((i, k) => (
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
              <b className="amt">{inr(o.total_inr)}</b>
            </p>
            {tracking && <OrderCardView card={{ ...o, kind: 'order' }} />}
          </li>
        );
      })}
    </ul>
  );
}
