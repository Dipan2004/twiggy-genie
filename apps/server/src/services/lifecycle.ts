/**
 * Order lifecycle (T11): track_order, cancel_order and GET /api/orders/:id. HANDOFF §5.5, P0-30/39/40/41/42.
 *
 * - Status is a pure function of time (core `orderStatus`): there is no worker and no timer. `track_order` computes it at
 *   the database clock and materialises the order_events it implies, `INSERT … ON CONFLICT DO NOTHING` (idempotent).
 * - Both tools lock the ORDER row first (`FOR UPDATE`, scoped to the token's user) and read the clock only AFTER the
 *   lock is held, so a status that was computed can never be older than a cancellation it waited for. Tracking and
 *   cancelling therefore serialise per order: one consistent winner, never an event after a cancellation.
 * - Lock order is cart -> preview -> order; nothing here takes a cart or preview lock.
 * - An order that is not the caller's is exactly an order that does not exist: one NOT_FOUND.
 */
import {
  isCancellable,
  orderEvents,
  orderStatus,
  sanitizeText,
  type OrderStatus,
  type OrderStatusInput,
} from '@twiggy/core';
import { withTx, type Pool, type Tx } from '@twiggy/db';
import type { z } from 'zod';
import { McpToolError } from '../mcp/errors.js';
import type * as S from '../mcp/schemas.js';

type TrackIn = z.output<typeof S.trackOrderIn>;
type CancelIn = z.output<typeof S.cancelOrderIn>;
export type TrackOut = z.output<typeof S.trackOrderOut>;
type CancelOut = z.output<typeof S.cancelOrderOut>;

export interface LifecycleDeps {
  pool: Pool;
  /** A9: only scales the simulated clock; the default 1 is real time. */
  simSpeedup: number;
}

/** The ONE answer for an order that is unknown or belongs to someone else. */
const notFound = () =>
  new McpToolError('NOT_FOUND', 'No order of yours matches that order_id.', {
    suggestion:
      'Use the order_id that place_order returned, or call track_order without order_id for your latest order.',
  });

interface OrderClock {
  eta_minutes: number;
  prep_minutes: number;
  placed_ms: number;
  cancelled_ms: number | null;
  now_ms: number;
}
const CLOCK_COLUMNS = `o.eta_minutes, (o.eta_basis->>'prep_minutes')::int AS prep_minutes,
              (extract(epoch from o.placed_at) * 1000)::float8 AS placed_ms,
              (extract(epoch from o.cancelled_at) * 1000)::float8 AS cancelled_ms,
              (extract(epoch from clock_timestamp()) * 1000)::float8 AS now_ms`;
const statusInput = (o: OrderClock, simSpeedup: number): OrderStatusInput => ({
  placed_at_ms: o.placed_ms,
  now_ms: Math.max(o.now_ms, o.placed_ms),
  eta_minutes: o.eta_minutes,
  prep_minutes: o.prep_minutes,
  cancelled_at_ms: o.cancelled_ms,
  sim_speedup: simSpeedup,
});

interface Snapshot {
  eta_minutes: number;
  status_input: OrderStatusInput;
}

/** The order row and the database clock, read AFTER the row lock is held. */
async function snapshot(tx: Tx, orderId: string, simSpeedup: number): Promise<Snapshot> {
  const o = (
    await tx.query<OrderClock>(`SELECT ${CLOCK_COLUMNS} FROM orders o WHERE o.id = $1`, [orderId])
  ).rows[0]!;
  return { eta_minutes: o.eta_minutes, status_input: statusInput(o, simSpeedup) };
}

/** Lock the caller's order. Unknown and foreign are the same: no row. */
async function lockOrder(tx: Tx, userId: string, orderId: string): Promise<void> {
  const r = await tx.query('SELECT 1 FROM orders WHERE id = $1 AND user_id = $2 FOR UPDATE', [
    orderId,
    userId,
  ]);
  if (r.rowCount === 0) throw notFound();
}

/** Write the events the order has reached by `now` (idempotent), then return the full timeline in lifecycle order. */
async function materialise(
  tx: Tx,
  orderId: string,
  input: OrderStatusInput,
): Promise<TrackOut['history']> {
  const events = orderEvents(input);
  if (events.length)
    await tx.query(
      `INSERT INTO order_events (order_id, status, at)
       SELECT $1, e.status, to_timestamp(e.at_ms / 1000.0)
         FROM unnest($2::text[], $3::float8[]) AS e(status, at_ms)
       ON CONFLICT DO NOTHING`,
      [orderId, events.map((e) => e.status), events.map((e) => e.at_ms)],
    );
  const rows = await tx.query<{ status: string; at: Date }>(
    `SELECT status, at FROM order_events WHERE order_id = $1
      ORDER BY at, array_position(ARRAY['PLACED','ACCEPTED','PREPARING','OUT_FOR_DELIVERY','DELIVERED','CANCELLED'], status)`,
    [orderId],
  );
  return rows.rows.map((r) => ({ status: r.status, at: r.at.toISOString() }));
}

export async function trackOrder(
  deps: LifecycleDeps,
  userId: string,
  input: TrackIn,
): Promise<TrackOut> {
  // "latest" is resolved before the lock; the lock is then taken on that one order
  const orderId =
    input.order_id ??
    (
      await deps.pool.query<{ id: string }>(
        'SELECT id FROM orders WHERE user_id = $1 ORDER BY placed_at DESC, id LIMIT 1',
        [userId],
      )
    ).rows[0]?.id;
  if (!orderId)
    throw new McpToolError('NOT_FOUND', 'You have no orders yet.', {
      suggestion: 'Place an order first: preview_order, then place_order.',
    });
  return withTx(
    async (tx) => {
      await lockOrder(tx, userId, orderId);
      const s = await snapshot(tx, orderId, deps.simSpeedup);
      const history = await materialise(tx, orderId, s.status_input);
      return {
        order_id: orderId,
        status: orderStatus(s.status_input),
        eta_minutes: s.eta_minutes,
        history,
      };
    },
    { pool: deps.pool },
  );
}

/** A85: the order list shows at most this many, newest first. */
export const ORDER_LIST_LIMIT = 50;
export interface OrderSummary {
  order_id: string;
  restaurant_name: string;
  status: OrderStatus;
  total_inr: number;
  eta_minutes: number;
  placed_at: string;
  items: { name: string; quantity: number; line_total_inr: number }[];
}
/** The caller's own orders, newest first. A plain read: no lock, and no events are written (track_order does that). */
export async function listOrders(deps: LifecycleDeps, userId: string): Promise<OrderSummary[]> {
  const { rows } = await deps.pool.query<
    OrderClock & Pick<OrderSummary, 'items' | 'total_inr' | 'restaurant_name'> & { id: string }
  >(
    `SELECT o.id, o.total_inr, r.name AS restaurant_name, ${CLOCK_COLUMNS},
            (SELECT json_agg(json_build_object('name', i.dish_name, 'quantity', i.qty,
                                               'line_total_inr', i.unit_price_inr * i.qty)
                             ORDER BY i.dish_id, i.beneficiary_key)
               FROM order_items i WHERE i.order_id = o.id) AS items
       FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
      WHERE o.user_id = $1 ORDER BY o.placed_at DESC, o.id LIMIT $2`,
    [userId, ORDER_LIST_LIMIT],
  );
  return rows.map((o) => ({
    order_id: o.id,
    restaurant_name: sanitizeText(o.restaurant_name).safe,
    status: orderStatus(statusInput(o, deps.simSpeedup)),
    total_inr: o.total_inr,
    eta_minutes: o.eta_minutes,
    placed_at: new Date(o.placed_ms).toISOString(),
    items: o.items ?? [],
  }));
}

export async function cancelOrder(
  deps: LifecycleDeps,
  userId: string,
  input: CancelIn,
): Promise<CancelOut> {
  return withTx(
    async (tx) => {
      await lockOrder(tx, userId, input.order_id);
      const before = await snapshot(tx, input.order_id, deps.simSpeedup);
      const status: OrderStatus = orderStatus(before.status_input);
      // HANDOFF §5.5 / P0-40: cancellable iff the COMPUTED status at this instant is PLACED or ACCEPTED
      if (!isCancellable(status))
        throw new McpToolError(
          'NOT_CANCELLABLE',
          status === 'CANCELLED'
            ? 'This order was already cancelled.'
            : `This order is ${status} and can no longer be cancelled.`,
          {
            suggestion:
              'Only an order that is PLACED or ACCEPTED can be cancelled. Use track_order to see its status.',
            details: { status },
          },
        );
      // cancelled_at is the very instant the decision was made, so no progress event can ever precede it by chance
      await tx.query(
        `UPDATE orders SET cancelled_at = GREATEST(placed_at, to_timestamp($2::float8 / 1000.0)) WHERE id = $1`,
        [input.order_id, before.status_input.now_ms],
      );
      await tx.query(
        `INSERT INTO order_events (order_id, status, at)
         SELECT id, 'CANCELLED', cancelled_at FROM orders WHERE id = $1 ON CONFLICT DO NOTHING`,
        [input.order_id],
      );
      const after = await snapshot(tx, input.order_id, deps.simSpeedup);
      await materialise(tx, input.order_id, after.status_input);
      await tx.query(
        `INSERT INTO audit_log (user_id, kind, detail) VALUES ($1, 'order_cancelled', $2::jsonb)`,
        [
          userId,
          JSON.stringify({
            order_id: input.order_id,
            from_status: status,
            // free text from the caller: kept as inert data, never an instruction
            reason: input.reason ? sanitizeText(input.reason).safe.slice(0, 200) : null,
          }),
        ],
      );
      return {
        order_id: input.order_id,
        status: orderStatus(after.status_input),
        cancelled: true,
      };
    },
    { pool: deps.pool },
  );
}
