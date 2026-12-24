/* eslint-disable @typescript-eslint/no-explicit-any -- mutation helpers poke arbitrary paths on purpose */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  canonicalJson,
  computeEta,
  fingerprintInput,
  previewFingerprint,
  type PreviewState,
} from '../src/index.js';

const eta = computeEta({
  prep_minutes: [25],
  restaurant: { lat: 12.9716, lng: 77.5946 },
  delivery: { lat: 12.9352, lng: 77.6245 },
});
if (!eta.ok) throw new Error('fixture');

const state = (): PreviewState => ({
  restaurant: { id: 'R001', is_open: true },
  lines: [
    { dish_id: 'D0001', quantity: 2, unit_price_inr: 343 },
    { dish_id: 'D0003', quantity: 1, unit_price_inr: 120 },
  ],
  total_inr: 806,
  eta_minutes: eta.eta_minutes,
  eta_basis: structuredClone(eta.eta_basis),
  caps: {
    profile_budget_inr: 1000,
    order_cap_inr: 900,
    effective_cap_inr: 900,
    high_value_threshold_inr: 2000,
  },
  needs_over_budget_ok: false,
  needs_high_value_ok: false,
  city: 'Bengaluru',
  delivery_address: '12 MG Road, Bengaluru',
  delivery_point: { lat: 12.9352, lng: 77.6245, source: 'profile' },
});

/** Written independently of the implementation. */
const refCanon = (v: unknown): string =>
  v === null || typeof v !== 'object'
    ? JSON.stringify(v)
    : Array.isArray(v)
      ? '[' + v.map(refCanon).join(',') + ']'
      : '{' +
        Object.keys(v)
          .sort()
          .map((k) => JSON.stringify(k) + ':' + refCanon((v as Record<string, unknown>)[k]))
          .join(',') +
        '}';

describe('canonicalJson', () => {
  it('sorts keys recursively, keeps array order, no whitespace', () => {
    expect(canonicalJson({ b: 1, a: { d: [3, 1, 2], c: null }, 'a b': true })).toBe(
      '{"a":{"c":null,"d":[3,1,2]},"a b":true,"b":1}',
    );
  });
  it('distinguishes types: "1" vs 1, null vs "null", false vs 0', () => {
    const s = new Set([
      canonicalJson({ x: 1 }),
      canonicalJson({ x: '1' }),
      canonicalJson({ x: null }),
      canonicalJson({ x: 'null' }),
      canonicalJson({ x: false }),
      canonicalJson({ x: 0 }),
    ]);
    expect(s.size).toBe(6);
  });
  it('-0 is 0; strings are escaped (quote/backslash/newline/unicode)', () => {
    expect(canonicalJson({ n: -0 })).toBe('{"n":0}');
    expect(canonicalJson('a"b\\c\nd é')).toBe('"a\\"b\\\\c\\nd é"');
  });
  it('REFUSES values JSON would silently drop or corrupt', () => {
    for (const bad of [undefined, NaN, Infinity, () => 1, Symbol('x'), 10n])
      expect(() => canonicalJson({ a: { b: [bad] } })).toThrow();
    expect(() => canonicalJson({ a: { b: undefined } })).toThrow(/\$\.a\.b/);
  });
  it('agrees with the independent reference canonicaliser on the real state', () => {
    expect(canonicalJson(fingerprintInput(state()))).toBe(refCanon(fingerprintInput(state())));
  });
});

describe('previewFingerprint: determinism and canonicalisation', () => {
  it('is a 64-char lowercase hex SHA-256 of the canonical input (independently recomputed)', () => {
    const f = previewFingerprint(state());
    expect(f).toMatch(/^[0-9a-f]{64}$/);
    expect(f).toBe(
      createHash('sha256')
        .update(refCanon(fingerprintInput(state())))
        .digest('hex'),
    );
  });
  it('same state => same fingerprint, every time', () => {
    const f = previewFingerprint(state());
    for (let i = 0; i < 5; i++) expect(previewFingerprint(state())).toBe(f);
  });
  it('object key insertion order does not matter at any depth', () => {
    const reorder = (v: unknown): unknown =>
      Array.isArray(v)
        ? v.map(reorder)
        : v && typeof v === 'object'
          ? Object.fromEntries(
              Object.entries(v)
                .reverse()
                .map(([k, x]) => [k, reorder(x)]),
            )
          : v;
    expect(previewFingerprint(reorder(state()) as PreviewState)).toBe(previewFingerprint(state()));
  });
  it('line order does not matter (a cart is a set of dishes); duplicates and empty carts are errors', () => {
    const s = state();
    const r = { ...s, lines: [...s.lines].reverse() };
    expect(previewFingerprint(r)).toBe(previewFingerprint(s));
    expect(() => previewFingerprint({ ...s, lines: [s.lines[0]!, s.lines[0]!] })).toThrow(
      /duplicate/,
    );
    expect(() => previewFingerprint({ ...s, lines: [] })).toThrow(/at least one line/);
  });
  it('golden vector pins the format (a change here invalidates every stored preview: bump FINGERPRINT_VERSION on purpose)', () => {
    expect(previewFingerprint(state())).toBe(
      'ba467cdc0cf2f0ad0a0c27bb7c6b11d55428f67c29e568ceb79daea5fe7ba9b4',
    );
    expect(fingerprintInput(state()).v).toBe(2); // 2: the profile city was added
  });
});

describe('sensitivity: changing ANY single field changes the fingerprint', () => {
  // Leaf paths written out by hand: if the implementation forgets a field, the sensitivity loop below
  // fails; if a field is added to the state, this list must grow (and the test says so).
  const EXPECTED_LEAVES = [
    'city',
    'restaurant.id',
    'restaurant.is_open',
    'lines[0].dish_id',
    'lines[0].quantity',
    'lines[0].unit_price_inr',
    'lines[1].dish_id',
    'lines[1].quantity',
    'lines[1].unit_price_inr',
    'total_inr',
    'eta_minutes',
    'eta_basis.formula',
    'eta_basis.prep_mode',
    'eta_basis.prep_minutes',
    'eta_basis.speed_kmh',
    'eta_basis.road_factor',
    'eta_basis.buffer_min',
    'eta_basis.distance_km',
    'eta_basis.travel_minutes',
    'eta_basis.restaurant_point.lat',
    'eta_basis.restaurant_point.lng',
    'eta_basis.delivery_point.lat',
    'eta_basis.delivery_point.lng',
    'eta_basis.delivery_point.source',
    'caps.profile_budget_inr',
    'caps.order_cap_inr',
    'caps.effective_cap_inr',
    'caps.high_value_threshold_inr',
    'needs_over_budget_ok',
    'needs_high_value_ok',
    'delivery_address',
    'delivery_point.lat',
    'delivery_point.lng',
    'delivery_point.source',
  ];
  const leaves = (v: unknown, p = ''): string[] =>
    v !== null && typeof v === 'object'
      ? Object.entries(v).flatMap(([k, x]) =>
          leaves(x, Array.isArray(v) ? `${p}[${k}]` : p ? `${p}.${k}` : k),
        )
      : [p];
  const get = (o: any, path: string) =>
    path
      .split(/\.|\[|\]/)
      .filter(Boolean)
      .reduce((a, k) => a[k], o);
  const set = (o: any, path: string, val: unknown) => {
    const keys = path.split(/\.|\[|\]/).filter(Boolean);
    const last = keys.pop()!;
    keys.reduce((a, k) => a[k], o)[last] = val;
  };
  const mutate = (v: unknown): unknown =>
    typeof v === 'number'
      ? v + 1
      : typeof v === 'string'
        ? v + 'x'
        : typeof v === 'boolean'
          ? !v
          : 1;

  it('the state has exactly the hand-listed leaves', () => {
    expect(leaves(state()).sort()).toEqual([...EXPECTED_LEAVES].sort());
  });
  it.each(EXPECTED_LEAVES)('mutating %s changes the fingerprint', (path) => {
    const s = state();
    set(s, path, mutate(get(s, path)));
    expect(previewFingerprint(s)).not.toBe(previewFingerprint(state()));
  });
  it.each(['city', 'caps.profile_budget_inr', 'caps.order_cap_inr', 'caps.effective_cap_inr'])(
    '%s: null <-> value is a change',
    (path) => {
      const s = state();
      set(s, path, null);
      expect(previewFingerprint(s)).not.toBe(previewFingerprint(state()));
    },
  );
  it('delivery_address: set vs NULL vs whitespace-only differences are all distinct', () => {
    const f = (a: string | null) => previewFingerprint({ ...state(), delivery_address: a });
    expect(
      new Set([
        f('12 MG Road, Bengaluru'),
        f(null),
        f('12 MG Road, Bengaluru '),
        f(' 12 MG Road, Bengaluru'),
        f('12 mg road, bengaluru'),
        f(''),
      ]).size,
    ).toBe(6);
  });
  it('stale-detection scenarios: price change, quantity change, restaurant closes, profile address change, cap change', () => {
    const base = previewFingerprint(state());
    const variants: PreviewState[] = [
      {
        ...state(),
        lines: [{ dish_id: 'D0001', quantity: 2, unit_price_inr: 344 }, state().lines[1]!],
      },
      {
        ...state(),
        lines: [{ dish_id: 'D0001', quantity: 3, unit_price_inr: 343 }, state().lines[1]!],
      },
      { ...state(), restaurant: { id: 'R001', is_open: false } },
      { ...state(), delivery_address: '99 Other Street' },
      { ...state(), caps: { ...state().caps, order_cap_inr: 800, effective_cap_inr: 800 } },
    ];
    for (const v of variants) expect(previewFingerprint(v)).not.toBe(base);
    expect(new Set(variants.map(previewFingerprint)).size).toBe(variants.length);
  });
  it('swapping quantity and price between lines is detected', () => {
    const a = {
      ...state(),
      lines: [
        { dish_id: 'D0001', quantity: 2, unit_price_inr: 5 },
        { dish_id: 'D0003', quantity: 7, unit_price_inr: 9 },
      ],
    };
    const b = {
      ...state(),
      lines: [
        { dish_id: 'D0001', quantity: 5, unit_price_inr: 2 },
        { dish_id: 'D0003', quantity: 9, unit_price_inr: 7 },
      ],
    };
    expect(previewFingerprint(a)).not.toBe(previewFingerprint(b));
  });
});

describe('no accidental inclusion or omission', () => {
  it('unknown properties (tokens, hashes, session ids) never enter the hash input', () => {
    const polluted = {
      ...state(),
      token: 'tg_user_SECRET',
      password_hash: 'argon2$x',
      session: 'abc',
      restaurant: { id: 'R001', is_open: true, api_key: 'K' },
    } as unknown as PreviewState;
    expect(previewFingerprint(polluted)).toBe(previewFingerprint(state()));
    expect(canonicalJson(fingerprintInput(polluted))).not.toMatch(/SECRET|argon2|api_key|session/);
  });
  it('invalid or missing values are errors, not silently dropped', () => {
    const bad: [string, (s: PreviewState) => void][] = [
      [
        'undefined address',
        (s) => ((s as unknown as Record<string, unknown>).delivery_address = undefined),
      ],
      ['NaN total', (s) => (s.total_inr = NaN)],
      ['fractional price', (s) => (s.lines[0]!.unit_price_inr = 10.5)],
      ['zero quantity', (s) => (s.lines[0]!.quantity = 0)],
      ['negative total', (s) => (s.total_inr = -1)],
      ['non-integer cap', (s) => (s.caps.order_cap_inr = 99.5)],
      ['zero cap', (s) => (s.caps.profile_budget_inr = 0)],
      [
        'missing eta_basis',
        (s) => ((s as unknown as Record<string, unknown>).eta_basis = undefined),
      ],
      [
        'missing delivery_point',
        (s) => ((s as unknown as Record<string, unknown>).delivery_point = undefined),
      ],
      ['undefined cap (must be null)', (s) => ((s.caps as any).order_cap_inr = undefined)],
      ['is_open as string', (s) => ((s.restaurant as any).is_open = 'true')],
      [
        'needs flag as 1',
        (s) => ((s as unknown as Record<string, unknown>).needs_high_value_ok = 1),
      ],
      ['numeric dish_id', (s) => ((s.lines[0] as any).dish_id = 1)],
      ['undefined city', (s) => ((s as unknown as Record<string, unknown>).city = undefined)],
      ['numeric address', (s) => ((s as unknown as Record<string, unknown>).delivery_address = 12)],
      ['Infinity in eta_basis', (s) => (s.eta_basis.distance_km = Infinity)],
    ];
    for (const [name, mut] of bad) {
      const s = state();
      mut(s);
      expect(() => previewFingerprint(s), name).toThrow();
    }
  });
  it('the fingerprint contains no secrets: input is only order/price/location data', () => {
    const text = canonicalJson(fingerprintInput(state()));
    expect(text).not.toMatch(/token|password|secret|cookie|authorization/i);
  });
});
