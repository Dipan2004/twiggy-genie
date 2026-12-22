import { describe, expect, it } from 'vitest';
import {
  ORDER_STATUSES,
  isCancellable,
  orderEvents,
  orderStatus,
  simSpeedupFromEnv,
  timelineMinutes,
  type OrderStatus,
  type OrderStatusInput,
} from '../src/index.js';

const MIN = 60_000;
const T0 = 1_800_000_000_000;
const base = { placed_at_ms: T0, eta_minutes: 30, prep_minutes: 20 };
const at = (ms: number, extra: Partial<OrderStatusInput> = {}) =>
  orderStatus({ ...base, now_ms: T0 + ms, ...extra });
const rank = (s: OrderStatus) => ORDER_STATUSES.indexOf(s);

describe('exact transition boundaries (eta 30, prep 20, speedup 1)', () => {
  it.each<[string, number, OrderStatus]>([
    ['before placed_at (clock skew)', -5 * MIN, 'PLACED'],
    ['t = 0', 0, 'PLACED'],
    ['1 ms before +1 min', MIN - 1, 'PLACED'],
    ['+1 min exactly', MIN, 'ACCEPTED'],
    ['1 ms before +2 min', 2 * MIN - 1, 'ACCEPTED'],
    ['+2 min exactly', 2 * MIN, 'PREPARING'],
    ['1 ms before prep (20 min)', 20 * MIN - 1, 'PREPARING'],
    ['prep (20 min) exactly', 20 * MIN, 'OUT_FOR_DELIVERY'],
    ['1 ms before eta', 30 * MIN - 1, 'OUT_FOR_DELIVERY'],
    ['eta exactly', 30 * MIN, 'DELIVERED'],
    ['long after', 10_000 * MIN, 'DELIVERED'],
  ])('%s => %s', (_n, ms, want) => expect(at(ms)).toBe(want));

  it('P0-39: immediately after placing the status is PLACED', () => expect(at(0)).toBe('PLACED'));
  it('timeline minutes are exposed and monotone', () => {
    expect(timelineMinutes(base)).toEqual({
      PLACED: 0,
      ACCEPTED: 1,
      PREPARING: 2,
      OUT_FOR_DELIVERY: 20,
      DELIVERED: 30,
    });
  });
});

describe('clamping to eta', () => {
  it('prep longer than eta cannot push OUT_FOR_DELIVERY past DELIVERED', () => {
    expect(timelineMinutes({ eta_minutes: 30, prep_minutes: 40 })).toMatchObject({
      OUT_FOR_DELIVERY: 30,
      DELIVERED: 30,
    });
    expect(
      orderStatus({ placed_at_ms: T0, now_ms: T0 + 29 * MIN, eta_minutes: 30, prep_minutes: 40 }),
    ).toBe('PREPARING');
    expect(
      orderStatus({ placed_at_ms: T0, now_ms: T0 + 30 * MIN, eta_minutes: 30, prep_minutes: 40 }),
    ).toBe('DELIVERED');
  });
  it('very short ETAs collapse states but stay monotone and end at eta', () => {
    const s = (eta: number, prep: number, m: number) =>
      orderStatus({ placed_at_ms: T0, now_ms: T0 + m * MIN, eta_minutes: eta, prep_minutes: prep });
    expect([s(1, 1, 0), s(1, 1, 0.5), s(1, 1, 1)]).toEqual(['PLACED', 'PLACED', 'DELIVERED']);
    expect([s(2, 2, 0.99), s(2, 2, 1), s(2, 2, 1.99), s(2, 2, 2)]).toEqual([
      'PLACED',
      'ACCEPTED',
      'ACCEPTED',
      'DELIVERED',
    ]);
    expect(timelineMinutes({ eta_minutes: 1, prep_minutes: 5 })).toEqual({
      PLACED: 0,
      ACCEPTED: 1,
      PREPARING: 1,
      OUT_FOR_DELIVERY: 1,
      DELIVERED: 1,
    });
  });
  it('zero-distance order (eta == prep): OUT_FOR_DELIVERY and DELIVERED share an instant => DELIVERED', () => {
    expect(
      orderStatus({ placed_at_ms: T0, now_ms: T0 + 19 * MIN, eta_minutes: 20, prep_minutes: 20 }),
    ).toBe('PREPARING');
    expect(
      orderStatus({ placed_at_ms: T0, now_ms: T0 + 20 * MIN, eta_minutes: 20, prep_minutes: 20 }),
    ).toBe('DELIVERED');
  });
});

describe('SIM_SPEEDUP', () => {
  it('speedup 60: one real second is one simulated minute', () => {
    const s = (sec: number) => at(sec * 1000, { sim_speedup: 60 });
    expect([s(0), s(0.999), s(1), s(2), s(19.999), s(20), s(29.999), s(30)]).toEqual([
      'PLACED',
      'PLACED',
      'ACCEPTED',
      'PREPARING',
      'PREPARING',
      'OUT_FOR_DELIVERY',
      'OUT_FOR_DELIVERY',
      'DELIVERED',
    ]);
  });
  it('speedup < 1 slows the simulation', () => {
    expect(at(MIN, { sim_speedup: 0.5 })).toBe('PLACED');
    expect(at(2 * MIN, { sim_speedup: 0.5 })).toBe('ACCEPTED');
  });
  it('simSpeedupFromEnv: default 1, parsed, garbage rejected', () => {
    expect(simSpeedupFromEnv({})).toBe(1);
    expect(simSpeedupFromEnv({ SIM_SPEEDUP: '60' })).toBe(60);
    for (const bad of ['0', '-1', 'x', '1e9'])
      expect(() => simSpeedupFromEnv({ SIM_SPEEDUP: bad })).toThrow(RangeError);
  });
});

describe('properties over random orders (deterministic LCG)', () => {
  let seed = 987654321;
  const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
  const cases = Array.from({ length: 300 }, () => ({
    placed_at_ms: T0 + rnd(1000) * MIN,
    eta_minutes: 1 + rnd(120),
    prep_minutes: 1 + rnd(90),
    sim_speedup: [1, 1, 2, 60, 0.5][rnd(5)]!,
  }));
  it('monotone: status never goes backwards as time increases; ends DELIVERED at/after eta, never before', () => {
    for (const c of cases) {
      let prev = -1;
      const horizon = (c.eta_minutes * MIN) / c.sim_speedup;
      for (let k = -2; k <= 80; k++) {
        const now = c.placed_at_ms + (horizon * k) / 60;
        const r = rank(orderStatus({ ...c, now_ms: now }));
        expect(r).toBeGreaterThanOrEqual(prev);
        prev = r;
        if (now < c.placed_at_ms + horizon - 1)
          expect(orderStatus({ ...c, now_ms: now })).not.toBe('DELIVERED');
        if (now >= c.placed_at_ms + horizon)
          expect(orderStatus({ ...c, now_ms: now })).toBe('DELIVERED');
      }
    }
  });
  it('idempotent and pure: the same inputs always give the same answer; inputs are not mutated', () => {
    for (const c of cases.slice(0, 100)) {
      const input = Object.freeze({ ...c, now_ms: c.placed_at_ms + rnd(200) * MIN });
      const a = orderStatus(input);
      expect([orderStatus(input), orderStatus({ ...input }), orderStatus(input)]).toEqual([
        a,
        a,
        a,
      ]);
    }
  });
  it('timeline is monotone and clamped to eta for any input', () => {
    for (const c of cases) {
      const t = timelineMinutes(c);
      const seq = [t.PLACED, t.ACCEPTED, t.PREPARING, t.OUT_FOR_DELIVERY, t.DELIVERED];
      expect(seq).toEqual([...seq].sort((a, b) => a - b));
      expect(Math.max(...seq)).toBe(c.eta_minutes);
    }
  });
});

describe('cancellation', () => {
  const cancelled = (cancelAtMs: number, nowMs: number, extra: Partial<OrderStatusInput> = {}) =>
    orderStatus({ ...base, now_ms: T0 + nowMs, cancelled_at_ms: T0 + cancelAtMs, ...extra });
  it('before the cancel instant the order progresses normally; from it onwards CANCELLED', () => {
    expect(cancelled(90_000, 0)).toBe('PLACED');
    expect(cancelled(90_000, 89_999)).toBe('ACCEPTED');
    expect(cancelled(90_000, 90_000)).toBe('CANCELLED');
    expect(cancelled(90_000, 91_000)).toBe('CANCELLED');
  });
  it('a cancelled order NEVER becomes OUT_FOR_DELIVERY or DELIVERED, however late we look', () => {
    for (const later of [5 * MIN, 20 * MIN, 30 * MIN, 31 * MIN, 10_000 * MIN]) {
      expect(cancelled(30_000, later)).toBe('CANCELLED');
      expect(cancelled(30_000, later, { sim_speedup: 60 })).toBe('CANCELLED');
    }
  });
  it('cancelled at the placement instant is CANCELLED immediately', () =>
    expect(cancelled(0, 0)).toBe('CANCELLED'));
  it('cancelled_at before placed_at is rejected', () => {
    expect(() => orderStatus({ ...base, now_ms: T0, cancelled_at_ms: T0 - 1 })).toThrow(RangeError);
  });
  it('isCancellable: only PLACED and ACCEPTED (P0-40)', () => {
    expect(ORDER_STATUSES.filter(isCancellable)).toEqual(['PLACED', 'ACCEPTED']);
    expect(isCancellable(at(2 * MIN))).toBe(false); // PREPARING
    expect(isCancellable(at(40 * MIN))).toBe(false); // DELIVERED
  });
});

describe('orderEvents (rows to materialise)', () => {
  it('lists exactly the states reached, with their scheduled instants, oldest first', () => {
    const ev = (ms: number, extra: Partial<OrderStatusInput> = {}) =>
      orderEvents({ ...base, now_ms: T0 + ms, ...extra });
    expect(ev(0)).toEqual([{ status: 'PLACED', at_ms: T0 }]);
    expect(ev(MIN - 1).map((e) => e.status)).toEqual(['PLACED']);
    expect(ev(2 * MIN)).toEqual([
      { status: 'PLACED', at_ms: T0 },
      { status: 'ACCEPTED', at_ms: T0 + MIN },
      { status: 'PREPARING', at_ms: T0 + 2 * MIN },
    ]);
    expect(ev(99 * MIN).map((e) => e.status)).toEqual([
      'PLACED',
      'ACCEPTED',
      'PREPARING',
      'OUT_FOR_DELIVERY',
      'DELIVERED',
    ]);
    expect(ev(99 * MIN)[4]!.at_ms).toBe(T0 + 30 * MIN);
  });
  it('events are independent of when you ask (idempotent materialisation): a later query extends, never rewrites', () => {
    const early = orderEvents({ ...base, now_ms: T0 + 5 * MIN });
    const late = orderEvents({ ...base, now_ms: T0 + 50 * MIN });
    expect(late.slice(0, early.length)).toEqual(early);
  });
  it('speedup scales event instants', () => {
    expect(
      orderEvents({ ...base, now_ms: T0 + 99 * MIN, sim_speedup: 60 }).map((e) => e.at_ms - T0),
    ).toEqual([0, 1000, 2000, 20_000, 30_000]);
  });
  it('cancelled: history stops at the cancellation and never records later progress', () => {
    const ev = orderEvents({ ...base, now_ms: T0 + 99 * MIN, cancelled_at_ms: T0 + 90_000 });
    expect(ev).toEqual([
      { status: 'PLACED', at_ms: T0 },
      { status: 'ACCEPTED', at_ms: T0 + MIN },
      { status: 'CANCELLED', at_ms: T0 + 90_000 },
    ]);
    expect(
      orderEvents({ ...base, now_ms: T0 + 60_000, cancelled_at_ms: T0 + 90_000 }).map(
        (e) => e.status,
      ),
    ).toEqual(['PLACED', 'ACCEPTED']);
  });
  it('the last event always equals orderStatus() at the same instant', () => {
    for (const ms of [0, MIN, 90_000, 2 * MIN, 25 * MIN, 31 * MIN]) {
      for (const cancel of [undefined, 90_000]) {
        const input = {
          ...base,
          now_ms: T0 + ms,
          cancelled_at_ms: cancel === undefined ? null : T0 + cancel,
        };
        expect(orderEvents(input).at(-1)!.status).toBe(orderStatus(input));
      }
    }
  });
});

describe('invalid input throws (it comes from the DB; a bad value is a bug, not a user error)', () => {
  it.each([
    [{ eta_minutes: 0 }],
    [{ eta_minutes: 1.5 }],
    [{ eta_minutes: NaN }],
    [{ prep_minutes: 0 }],
    [{ prep_minutes: -1 }],
    [{ now_ms: NaN }],
    [{ placed_at_ms: Infinity }],
    [{ sim_speedup: 0 }],
    [{ sim_speedup: -2 }],
  ])('%j', (patch) => {
    expect(() => orderStatus({ ...base, now_ms: T0, ...patch })).toThrow(RangeError);
  });
});
