/**
 * Lazy order-status simulation (HANDOFF §5.5). A pure function of elapsed time: no worker, no timer,
 * no clock reads (the caller passes `now`, normally the DB's now()).
 * Timeline (assumption A9, simulated minutes since placed_at): PLACED 0 → ACCEPTED +1 → PREPARING +2 →
 * OUT_FOR_DELIVERY at max prep → DELIVERED at eta. Each time is clamped to be monotone and <= eta.
 */

export const ORDER_STATUSES = [
  'PLACED',
  'ACCEPTED',
  'PREPARING',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
  'CANCELLED',
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];
export type ProgressStatus = Exclude<OrderStatus, 'CANCELLED'>;

export interface OrderTimelineConfig {
  accepted_at_min: number;
  preparing_at_min: number;
}
export const DEFAULT_TIMELINE: Readonly<OrderTimelineConfig> = {
  accepted_at_min: 1,
  preparing_at_min: 2,
};

/** SIM_SPEEDUP: simulated minutes per real minute (default 1 = real time). */
export function simSpeedupFromEnv(env: Record<string, string | undefined> = process.env): number {
  const raw = env.SIM_SPEEDUP?.trim();
  if (!raw) return 1;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0 || n > 1_000_000)
    throw new RangeError('SIM_SPEEDUP must be a number in (0, 1000000]');
  return n;
}

export interface OrderStatusInput {
  /** Epoch milliseconds (DB timestamptz converted by the caller). */
  placed_at_ms: number;
  now_ms: number;
  eta_minutes: number;
  /** The order's maximum line prep time (minutes). */
  prep_minutes: number;
  /** Epoch ms when the order was cancelled, if it was. */
  cancelled_at_ms?: number | null;
  sim_speedup?: number;
  timeline?: OrderTimelineConfig;
}

const check = (i: OrderStatusInput) => {
  const f = (n: unknown) => typeof n === 'number' && Number.isFinite(n);
  if (!f(i.placed_at_ms) || !f(i.now_ms))
    throw new RangeError('placed_at_ms and now_ms must be finite numbers');
  if (!Number.isSafeInteger(i.eta_minutes) || i.eta_minutes <= 0)
    throw new RangeError('eta_minutes must be a positive integer');
  if (!Number.isSafeInteger(i.prep_minutes) || i.prep_minutes <= 0)
    throw new RangeError('prep_minutes must be a positive integer');
  if (i.cancelled_at_ms != null && (!f(i.cancelled_at_ms) || i.cancelled_at_ms < i.placed_at_ms))
    throw new RangeError('cancelled_at_ms must be a finite time at or after placed_at_ms');
  const s = i.sim_speedup ?? 1;
  if (!f(s) || s <= 0) throw new RangeError('sim_speedup must be a positive number');
};

/** Simulated minutes at which each progress state begins (monotone, all <= eta). */
export function timelineMinutes(
  i: Pick<OrderStatusInput, 'eta_minutes' | 'prep_minutes' | 'timeline'>,
): Record<ProgressStatus, number> {
  const t = i.timeline ?? DEFAULT_TIMELINE;
  const eta = i.eta_minutes;
  const accepted = Math.min(Math.max(t.accepted_at_min, 0), eta);
  const preparing = Math.min(Math.max(t.preparing_at_min, accepted), eta);
  const out = Math.min(Math.max(i.prep_minutes, preparing), eta);
  return {
    PLACED: 0,
    ACCEPTED: accepted,
    PREPARING: preparing,
    OUT_FOR_DELIVERY: out,
    DELIVERED: eta,
  };
}

const PROGRESS: readonly ProgressStatus[] = [
  'PLACED',
  'ACCEPTED',
  'PREPARING',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
];

/**
 * Status at `now_ms`. Latest progress state whose start time has been reached (so states that share an
 * instant collapse to the later one). A cancellation at or before `now` is terminal and never advances.
 */
export function orderStatus(i: OrderStatusInput): OrderStatus {
  check(i);
  if (i.cancelled_at_ms != null && i.now_ms >= i.cancelled_at_ms) return 'CANCELLED';
  const elapsed = (Math.max(0, i.now_ms - i.placed_at_ms) / 60_000) * (i.sim_speedup ?? 1);
  const t = timelineMinutes(i);
  let status: ProgressStatus = 'PLACED';
  for (const s of PROGRESS) if (elapsed >= t[s]) status = s;
  return status;
}

/** order_events rows the order has reached by `now` (for idempotent INSERT … ON CONFLICT DO NOTHING). */
export function orderEvents(i: OrderStatusInput): { status: OrderStatus; at_ms: number }[] {
  check(i);
  const speed = i.sim_speedup ?? 1;
  const t = timelineMinutes(i);
  const cancelled = i.cancelled_at_ms ?? null;
  const out: { status: OrderStatus; at_ms: number }[] = [];
  for (const s of PROGRESS) {
    const at = i.placed_at_ms + Math.round((t[s] * 60_000) / speed);
    if (at > i.now_ms) break;
    if (cancelled !== null && s !== 'PLACED' && at >= cancelled) break; // never record progress at/after a cancellation
    out.push({ status: s, at_ms: at });
  }
  if (cancelled !== null && i.now_ms >= cancelled)
    out.push({ status: 'CANCELLED', at_ms: cancelled });
  return out;
}

/** Cancel is allowed iff the COMPUTED status at that moment is PLACED or ACCEPTED (P0-40). */
export const isCancellable = (status: OrderStatus): boolean =>
  status === 'PLACED' || status === 'ACCEPTED';
