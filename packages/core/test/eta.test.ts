import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ETA_CONFIG,
  centroid,
  computeEta,
  etaConfigFromEnv,
  haversineKm,
  type EtaConfig,
} from '../src/index.js';

const raw = (f: string) =>
  JSON.parse(readFileSync(new URL(`../../../data/twiggy_genie_v1/${f}`, import.meta.url), 'utf8'));
const rests: { id: string; city: string; lat: number; lng: number }[] = raw('restaurants.json');
const dishes: { restaurant_id: string; prep_minutes: number }[] = raw('dishes.json');

// Constants below were computed independently with evidence/eta_bench.py's formula in Python.
const A = { lat: 12.9716, lng: 77.5946 };
const B = { lat: 12.9352, lng: 77.6245 };
const A_B_KM = 5.184651844857277;
const A_B_TRAVEL_MIN_30KMH = 10.369303689714554;

describe('haversineKm', () => {
  it('one degree of longitude on the equator = 2πR/360 with R=6371', () => {
    expect(haversineKm({ lat: 0, lng: 0 }, { lat: 0, lng: 1 })).toBeCloseTo(111.19492664455873, 9);
  });
  it('matches the Python value to the last digit, is symmetric, and zero for identical points', () => {
    expect(haversineKm(A, B)).toBe(A_B_KM);
    expect(haversineKm(B, A)).toBe(A_B_KM);
    expect(haversineKm(A, A)).toBe(0);
  });
});

describe('computeEta', () => {
  it('normal distance: ceil(prep + km/speed*60) with the default constants, no hidden buffer', () => {
    const r = computeEta({ prep_minutes: [25], restaurant: A, delivery: B });
    expect(r).toMatchObject({ ok: true, eta_minutes: 36 });
    if (r.ok) {
      expect(r.eta_basis).toEqual({
        formula: 'ceil(prep + haversine_km * road_factor / speed_kmh * 60 + buffer_min)',
        prep_mode: 'max',
        prep_minutes: 25,
        speed_kmh: 30,
        road_factor: 1,
        buffer_min: 0,
        distance_km: A_B_KM,
        travel_minutes: A_B_TRAVEL_MIN_30KMH,
        restaurant_point: A,
        delivery_point: { ...B, source: 'profile' },
      });
      expect(Math.ceil(25 + r.eta_basis.travel_minutes)).toBe(r.eta_minutes);
    }
  });
  it('zero distance => ETA is exactly the prep time (no buffer is added)', () => {
    const r = computeEta({ prep_minutes: [20], restaurant: A, delivery: A });
    expect(r).toMatchObject({ ok: true, eta_minutes: 20 });
    expect(r.ok && r.eta_basis.travel_minutes).toBe(0);
  });
  it('any positive distance rounds UP: prep 20 + a tiny trip is 21, never 20', () => {
    const r = computeEta({
      prep_minutes: [20],
      restaurant: { lat: 12.9716, lng: 77.5946 },
      delivery: { lat: 12.97161, lng: 77.5946 },
    });
    expect(r).toMatchObject({ ok: true, eta_minutes: 21 });
  });
  it('different prep times shift the ETA one-for-one', () => {
    for (const prep of [1, 10, 25, 60])
      expect(computeEta({ prep_minutes: [prep], restaurant: A, delivery: B })).toMatchObject({
        eta_minutes: Math.ceil(prep + A_B_TRAVEL_MIN_30KMH),
      });
  });
  it('multi-line carts: max (default) vs sum', () => {
    expect(computeEta({ prep_minutes: [10, 25, 15], restaurant: A, delivery: A })).toMatchObject({
      eta_minutes: 25,
    });
    expect(
      computeEta(
        { prep_minutes: [10, 25, 15], restaurant: A, delivery: A },
        { ...DEFAULT_ETA_CONFIG, prep_mode: 'sum' },
      ),
    ).toMatchObject({ eta_minutes: 50 });
  });
  it('configurable constants are applied and echoed: road factor 1.3, 25 km/h, buffer 3', () => {
    const cfg: EtaConfig = { prep_mode: 'max', speed_kmh: 25, road_factor: 1.3, buffer_min: 3 };
    const r = computeEta({ prep_minutes: [25], restaurant: A, delivery: B }, cfg);
    expect(r).toMatchObject({ ok: true, eta_minutes: 45 });
    expect(r.ok && r.eta_basis).toMatchObject({ speed_kmh: 25, road_factor: 1.3, buffer_min: 3 });
  });
  it('threshold boundary used by filters: ETA 30 passes "≤ 30", 31 does not', () => {
    expect(computeEta({ prep_minutes: [30], restaurant: A, delivery: A })).toMatchObject({
      eta_minutes: 30,
    });
    expect(computeEta({ prep_minutes: [31], restaurant: A, delivery: A })).toMatchObject({
      eta_minutes: 31,
    });
  });

  describe('delivery point', () => {
    it('profile lat/lng wins over the city centroid', () => {
      const r = computeEta({
        prep_minutes: [10],
        restaurant: A,
        delivery: B,
        city_centroid: { lat: 19, lng: 72 },
      });
      expect(r.ok && r.eta_basis.delivery_point).toEqual({ ...B, source: 'profile' });
    });
    it('missing coordinates fall back to the city centroid and say so', () => {
      for (const delivery of [null, undefined]) {
        const r = computeEta({ prep_minutes: [10], restaurant: A, delivery, city_centroid: B });
        expect(r.ok && r.eta_basis.delivery_point).toEqual({ ...B, source: 'city_centroid' });
        expect(r.ok && r.eta_minutes).toBe(Math.ceil(10 + A_B_TRAVEL_MIN_30KMH));
      }
    });
    it('no delivery point at all => NO_DELIVERY_POINT (never a guessed location)', () => {
      expect(computeEta({ prep_minutes: [10], restaurant: A })).toMatchObject({
        ok: false,
        code: 'NO_DELIVERY_POINT',
      });
    });
    it('centroid() is the arithmetic mean; empty/invalid input => null', () => {
      expect(
        centroid([
          { lat: 10, lng: 20 },
          { lat: 20, lng: 40 },
        ]),
      ).toEqual({ lat: 15, lng: 30 });
      expect(centroid([])).toBeNull();
      expect(centroid([{ lat: 100, lng: 0 }])).toBeNull();
    });
    it('Bengaluru centroid from the dataset equals the Python-computed value', () => {
      const c = centroid(rests.filter((r) => r.city === 'Bengaluru'))!;
      expect(c.lat).toBeCloseTo(12.9680135, 10);
      expect(c.lng).toBeCloseTo(77.587095, 10);
    });
  });

  describe('invalid input is rejected (VALIDATION), never coerced', () => {
    const ok = { prep_minutes: [10], restaurant: A, delivery: B };
    it.each([
      ['lat > 90', { restaurant: { lat: 91, lng: 0 } }],
      ['lat < -90', { restaurant: { lat: -90.5, lng: 0 } }],
      ['lng > 180', { delivery: { lat: 0, lng: 181 } }],
      ['NaN lat', { delivery: { lat: NaN, lng: 0 } }],
      ['Infinity lng', { restaurant: { lat: 0, lng: Infinity } }],
      ['string coords', { delivery: { lat: '12.9', lng: '77.5' } }],
      ['missing lng', { delivery: { lat: 12 } }],
      ['bad centroid', { delivery: null, city_centroid: { lat: 999, lng: 0 } }],
      ['empty prep list', { prep_minutes: [] }],
      ['zero prep', { prep_minutes: [0] }],
      ['negative prep', { prep_minutes: [-5] }],
      ['fractional prep', { prep_minutes: [10.5] }],
      ['NaN prep', { prep_minutes: [NaN] }],
      ['prep not a list', { prep_minutes: 10 }],
    ])('%s', (_n, patch) => {
      expect(computeEta({ ...ok, ...patch } as never)).toMatchObject({
        ok: false,
        code: 'VALIDATION',
      });
    });
    it.each([
      [{ ...DEFAULT_ETA_CONFIG, speed_kmh: 0 }],
      [{ ...DEFAULT_ETA_CONFIG, speed_kmh: -5 }],
      [{ ...DEFAULT_ETA_CONFIG, road_factor: 0 }],
      [{ ...DEFAULT_ETA_CONFIG, buffer_min: -1 }],
      [{ ...DEFAULT_ETA_CONFIG, prep_mode: 'avg' }],
      [{ ...DEFAULT_ETA_CONFIG, speed_kmh: NaN }],
    ])('bad config %j', (cfg) => {
      expect(computeEta(ok, cfg as never)).toMatchObject({ ok: false, code: 'VALIDATION' });
    });
  });

  it('is deterministic and does not mutate its input', () => {
    const input = Object.freeze({
      prep_minutes: Object.freeze([12, 18]),
      restaurant: Object.freeze({ ...A }),
      delivery: Object.freeze({ ...B }),
    });
    const first = computeEta(input as never);
    for (let i = 0; i < 5; i++) expect(computeEta(input as never)).toEqual(first);
  });

  it('ONE function for filter and report: ETA for every dish to the Bengaluru centroid equals the Python oracle', () => {
    const restById = new Map(rests.map((r) => [r.id, r]));
    const city = centroid(rests.filter((r) => r.city === 'Bengaluru'))!;
    let sum = 0,
      le30 = 0;
    for (const d of dishes) {
      const r = computeEta({
        prep_minutes: [d.prep_minutes],
        restaurant: restById.get(d.restaurant_id)!,
        city_centroid: city,
      });
      if (!r.ok) throw new Error('eta failed');
      sum += r.eta_minutes;
      if (r.eta_minutes <= 30) le30++;
    }
    expect(sum).toBe(4174095); // Σ ceil(...) over all 3000 dishes, computed by eta_bench.py's formula
    expect(le30).toBe(227);
  });
});

describe('etaConfigFromEnv', () => {
  it('defaults are the documented assumptions A2–A5', () => {
    expect(etaConfigFromEnv({})).toEqual({
      prep_mode: 'max',
      speed_kmh: 30,
      road_factor: 1,
      buffer_min: 0,
    });
  });
  it('reads .env.example values', () => {
    expect(
      etaConfigFromEnv({
        ETA_PREP_MODE: 'max',
        ETA_SPEED_KMH: '30',
        ETA_ROAD_FACTOR: '1.0',
        ETA_BUFFER_MIN: '0',
      }),
    ).toEqual(DEFAULT_ETA_CONFIG);
    expect(
      etaConfigFromEnv({
        ETA_PREP_MODE: 'sum',
        ETA_SPEED_KMH: '25',
        ETA_ROAD_FACTOR: '1.3',
        ETA_BUFFER_MIN: '3',
      }),
    ).toEqual({ prep_mode: 'sum', speed_kmh: 25, road_factor: 1.3, buffer_min: 3 });
  });
  it.each([
    { ETA_PREP_MODE: 'avg' },
    { ETA_SPEED_KMH: '0' },
    { ETA_SPEED_KMH: 'fast' },
    { ETA_ROAD_FACTOR: '-1' },
    { ETA_BUFFER_MIN: '-2' },
  ])('rejects %j', (env) => {
    expect(() => etaConfigFromEnv(env)).toThrow(RangeError);
  });
});
