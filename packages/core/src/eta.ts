/**
 * THE ETA function (HANDOFF §5.4): one implementation for filtering and reporting.
 *   eta = ceil( prep + haversine_km × road_factor / speed_kmh × 60 + buffer )
 * The operation order below is identical to evidence/eta_bench.py so results agree bit for bit.
 * All constants are configurable assumptions (A2–A5); nothing is hidden: they are echoed in `eta_basis`.
 */

export type PrepMode = 'max' | 'sum';
export interface EtaConfig {
  prep_mode: PrepMode;
  speed_kmh: number;
  road_factor: number;
  buffer_min: number;
}
export const DEFAULT_ETA_CONFIG: Readonly<EtaConfig> = {
  prep_mode: 'max',
  speed_kmh: 30,
  road_factor: 1.0,
  buffer_min: 0,
};

/** ETA_PREP_MODE, ETA_SPEED_KMH, ETA_ROAD_FACTOR, ETA_BUFFER_MIN; throws RangeError on a bad value. */
export function etaConfigFromEnv(env: Record<string, string | undefined> = process.env): EtaConfig {
  const num = (key: string, dflt: number, ok: (n: number) => boolean, what: string) => {
    const raw = env[key]?.trim();
    if (!raw) return dflt;
    const n = Number(raw);
    if (!Number.isFinite(n) || !ok(n)) throw new RangeError(`${key} must be ${what}`);
    return n;
  };
  const mode = env.ETA_PREP_MODE?.trim() || DEFAULT_ETA_CONFIG.prep_mode;
  if (mode !== 'max' && mode !== 'sum')
    throw new RangeError('ETA_PREP_MODE must be "max" or "sum"');
  return {
    prep_mode: mode,
    speed_kmh: num('ETA_SPEED_KMH', DEFAULT_ETA_CONFIG.speed_kmh, (n) => n > 0, 'a number > 0'),
    road_factor: num(
      'ETA_ROAD_FACTOR',
      DEFAULT_ETA_CONFIG.road_factor,
      (n) => n > 0,
      'a number > 0',
    ),
    buffer_min: num(
      'ETA_BUFFER_MIN',
      DEFAULT_ETA_CONFIG.buffer_min,
      (n) => n >= 0,
      'a number >= 0',
    ),
  };
}

export interface GeoPoint {
  lat: number;
  lng: number;
}
export const isGeoPoint = (p: unknown): p is GeoPoint =>
  p !== null &&
  typeof p === 'object' &&
  Number.isFinite((p as GeoPoint).lat) &&
  Number.isFinite((p as GeoPoint).lng) &&
  Math.abs((p as GeoPoint).lat) <= 90 &&
  Math.abs((p as GeoPoint).lng) <= 180;

/** Great-circle distance in km (mean Earth radius 6371 km; 12742 = 2R, as in eta_bench.py). */
export function haversineKm(a: GeoPoint, b: GeoPoint): number {
  const p = Math.PI / 180;
  const x =
    Math.sin(((b.lat - a.lat) * p) / 2) ** 2 +
    Math.cos(a.lat * p) * Math.cos(b.lat * p) * Math.sin(((b.lng - a.lng) * p) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(x));
}

/** City centroid = arithmetic mean of the points (the city's restaurant coordinates). null when empty/invalid. */
export function centroid(points: readonly GeoPoint[]): GeoPoint | null {
  if (!points.length || !points.every(isGeoPoint)) return null;
  return {
    lat: points.reduce((s, p) => s + p.lat, 0) / points.length,
    lng: points.reduce((s, p) => s + p.lng, 0) / points.length,
  };
}

export interface EtaBasis {
  formula: 'ceil(prep + haversine_km * road_factor / speed_kmh * 60 + buffer_min)';
  prep_mode: PrepMode;
  prep_minutes: number;
  speed_kmh: number;
  road_factor: number;
  buffer_min: number;
  distance_km: number;
  travel_minutes: number;
  restaurant_point: GeoPoint;
  /** `profile` = the user's saved lat/lng; `city_centroid` = fallback (address text is never geocoded). */
  delivery_point: GeoPoint & { source: 'profile' | 'city_centroid' };
}
export type EtaResult =
  | { ok: true; eta_minutes: number; eta_basis: EtaBasis }
  | { ok: false; code: 'VALIDATION' | 'NO_DELIVERY_POINT'; message: string };

export interface EtaInput {
  /** prep_minutes of each cart line (a single dish when filtering). */
  prep_minutes: readonly number[];
  restaurant: GeoPoint;
  /** User's saved lat/lng, if any. */
  delivery?: GeoPoint | null;
  /** Fallback when `delivery` is absent: centroid of the user's city. */
  city_centroid?: GeoPoint | null;
}

export function computeEta(input: EtaInput, config: EtaConfig = DEFAULT_ETA_CONFIG): EtaResult {
  const bad = (message: string): EtaResult => ({ ok: false, code: 'VALIDATION', message });
  if (
    !(config.speed_kmh > 0) ||
    !(config.road_factor > 0) ||
    !(config.buffer_min >= 0) ||
    !Number.isFinite(config.speed_kmh + config.road_factor + config.buffer_min) ||
    (config.prep_mode !== 'max' && config.prep_mode !== 'sum')
  )
    return bad('invalid ETA configuration');
  const { prep_minutes } = input;
  if (
    !Array.isArray(prep_minutes) ||
    prep_minutes.length === 0 ||
    !prep_minutes.every((m) => Number.isSafeInteger(m) && m > 0)
  )
    return bad('prep_minutes must be a non-empty list of positive integers');
  if (!isGeoPoint(input.restaurant)) return bad('restaurant coordinates are invalid');
  if (input.delivery != null && !isGeoPoint(input.delivery))
    return bad('delivery coordinates are invalid');
  if (input.city_centroid != null && !isGeoPoint(input.city_centroid))
    return bad('city centroid is invalid');

  let delivery_point: EtaBasis['delivery_point'];
  if (input.delivery)
    delivery_point = { lat: input.delivery.lat, lng: input.delivery.lng, source: 'profile' };
  else if (input.city_centroid)
    delivery_point = {
      lat: input.city_centroid.lat,
      lng: input.city_centroid.lng,
      source: 'city_centroid',
    };
  else
    return {
      ok: false,
      code: 'NO_DELIVERY_POINT',
      message: 'no saved location and no city centroid to deliver to',
    };

  const prep =
    config.prep_mode === 'max'
      ? Math.max(...prep_minutes)
      : prep_minutes.reduce((a, b) => a + b, 0);
  const distance_km = haversineKm(input.restaurant, delivery_point);
  const travel_minutes = ((distance_km * config.road_factor) / config.speed_kmh) * 60;
  const eta_minutes = Math.ceil(prep + travel_minutes + config.buffer_min);
  return {
    ok: true,
    eta_minutes,
    eta_basis: {
      formula: 'ceil(prep + haversine_km * road_factor / speed_kmh * 60 + buffer_min)',
      prep_mode: config.prep_mode,
      prep_minutes: prep,
      speed_kmh: config.speed_kmh,
      road_factor: config.road_factor,
      buffer_min: config.buffer_min,
      distance_km,
      travel_minutes,
      restaurant_point: { lat: input.restaurant.lat, lng: input.restaurant.lng },
      delivery_point,
    },
  };
}
