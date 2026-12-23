/** Extended rows of section E. */
import { describe, expect, it } from 'vitest';
import {
  isCancellable,
  ORDER_STATUSES,
  orderEvents,
  orderStatus,
  timelineMinutes,
} from '../../packages/core/src/index.ts';
import { ageOrder, timelineOf } from '../helpers/db.ts';
import { HAS_DB } from '../helpers/env.ts';
import { ok, tool } from '../helpers/mcp.ts';
import { placedOrder } from '../helpers/users.ts';

describe('@extended E. lifecycle', () => {
  it('P0-41 10 parallel track_order racing a cancel: no duplicate events, one consistent winner', async () => {
    for (let round = 0; round < 3; round++) {
      const { token, order } = await placedOrder();
      const rs = await Promise.all([
        tool(token, 'cancel_order', { order_id: order.order_id }),
        ...Array.from({ length: 10 }, () =>
          tool(token, 'track_order', { order_id: order.order_id }),
        ),
      ]);
      const [cancel, ...tracks] = rs;
      expect(cancel!.error, 'a young order can be cancelled').toBeUndefined();
      for (const t of tracks) {
        expect(t.error).toBeUndefined();
        const names = t.data.history.map((e: { status: string }) => e.status);
        expect(new Set(names).size, 'no duplicate event').toBe(names.length);
        if (names.includes('CANCELLED')) expect(t.data.status).toBe('CANCELLED');
      }
      const last = await ok(token, 'track_order', { order_id: order.order_id });
      expect(last.status).toBe('CANCELLED');
      expect(last.history.filter((e: { status: string }) => e.status === 'CANCELLED')).toHaveLength(
        1,
      );
    }
  });

  it.skipIf(!HAS_DB)(
    'P0-41 [DB clock] cancel racing a status boundary: exactly one outcome, never an event after the cancellation',
    async () => {
      for (let round = 0; round < 4; round++) {
        const { token, order } = await placedOrder();
        const tl = await timelineOf(order.order_id);
        await ageOrder(order.order_id, tl.PREPARING - 0.004); // about 0.24 s before PREPARING begins
        const rs = await Promise.all([
          ...Array.from({ length: 4 }, () =>
            tool(token, 'cancel_order', { order_id: order.order_id }),
          ),
          ...Array.from({ length: 8 }, () =>
            tool(token, 'track_order', { order_id: order.order_id }),
          ),
        ]);
        const wins = rs.slice(0, 4).filter((r) => !r.isError);
        expect(wins.length).toBeLessThanOrEqual(1);
        for (const r of rs.slice(4)) expect(r.error).toBeUndefined();
        const last = await ok(token, 'track_order', { order_id: order.order_id });
        const names = last.history.map((e: { status: string }) => e.status);
        expect(new Set(names).size).toBe(names.length);
        if (wins.length === 1) {
          expect(last.status).toBe('CANCELLED');
          expect(names.at(-1)).toBe('CANCELLED');
          expect(names).not.toContain('PREPARING');
        } else expect(names).toContain('PREPARING'); // it was simply too late
      }
    },
  );

  it('P0-42 orderStatus(): monotone in time, idempotent, clamped to the ETA, frozen by a cancellation (property test)', () => {
    let s = 42;
    const rnd = () =>
      ((s = (s + 0x6d2b79f5) >>> 0),
      (((s ^ (s >>> 15)) * (1 | s)) ^ (((s ^ (s >>> 15)) * (61 | s)) >>> 0)) >>> 0) / 4294967296;
    const rank = (x: string) => ORDER_STATUSES.indexOf(x as (typeof ORDER_STATUSES)[number]);
    for (let i = 0; i < 3000; i++) {
      const eta = 5 + Math.floor(rnd() * 90);
      const prep = 1 + Math.floor(rnd() * eta);
      const speed = [1, 1, 2, 10, 60][Math.floor(rnd() * 5)]!;
      const placed = 1_700_000_000_000 + Math.floor(rnd() * 1e9);
      const base = {
        placed_at_ms: placed,
        eta_minutes: eta,
        prep_minutes: prep,
        cancelled_at_ms: null,
        sim_speedup: speed,
      };
      const at = (min: number, extra: object = {}) => ({
        ...base,
        ...extra,
        now_ms: placed + Math.floor(min * 60_000 * 1),
      });
      // monotone and idempotent
      let prev = -1;
      for (let m = 0; m <= (eta / speed) * 1.5; m += eta / speed / 40 || 0.01) {
        const a = orderStatus(at(m));
        expect(orderStatus(at(m)), 'idempotent').toBe(a);
        expect(
          rank(a),
          `monotone eta=${eta} prep=${prep} speed=${speed} m=${m}`,
        ).toBeGreaterThanOrEqual(prev);
        prev = rank(a);
      }
      // clamped: nothing is delivered before the ETA, everything is at it
      const tl = timelineMinutes({ eta_minutes: eta, prep_minutes: prep });
      expect(orderStatus(at((eta / speed) * 0.999))).not.toBe('DELIVERED');
      expect(
        orderStatus({ ...base, now_ms: placed + Math.ceil((eta * 60_000) / speed) }),
        'at the ETA (first whole ms)',
      ).toBe('DELIVERED');
      expect(orderStatus(at((eta / speed) * 10))).toBe('DELIVERED');
      for (const v of Object.values(tl)) expect(v).toBeLessThanOrEqual(eta);
      for (const e of orderEvents(at(eta * 10)))
        expect(e.at_ms).toBeLessThanOrEqual(placed + (eta * 60_000) / speed + 1);
      // a cancellation freezes the order: nothing happens at or after it, whatever time does
      const cancelMin = rnd() * (eta / speed) * 0.99;
      const cancelled = {
        ...base,
        cancelled_at_ms: placed + Math.floor(cancelMin * 60_000),
        now_ms: placed + Math.floor(cancelMin * 60_000) + 10 * eta * 60_000,
      };
      expect(orderStatus(cancelled)).toBe('CANCELLED');
      expect(isCancellable('CANCELLED')).toBe(false);
      const ev = orderEvents(cancelled);
      expect(ev.at(-1)!.status).toBe('CANCELLED');
      for (const e of ev.slice(0, -1)) {
        if (e.status === 'PLACED')
          expect(e.at_ms).toBeLessThanOrEqual(cancelled.cancelled_at_ms!); // always recorded
        else expect(e.at_ms, e.status).toBeLessThan(cancelled.cancelled_at_ms!); // progress never at or after the cancellation
      }
    }
  });

  it.todo(
    'P0-43 SSE: connect, drop, reconnect with Last-Event-ID: no gaps or duplicates (only if SSE is built; it is not)',
  );
});
