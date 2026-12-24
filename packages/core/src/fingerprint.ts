/**
 * Preview fingerprint (HANDOFF §6): SHA-256 over a canonical serialisation of everything that can
 * change what the user was shown. place_order recomputes it; any difference => CART_STALE.
 * The state is picked field by field: unknown properties (tokens, hashes, …) can never leak in,
 * and `undefined` anywhere is an error (JSON would silently drop it).
 * Diet/allergens are deliberately NOT part of it: they are revalidated by policy at place time (P0-17).
 */
import { createHash } from 'node:crypto';
import type { EtaBasis } from './eta.js';

export const FINGERPRINT_VERSION = 2; // 2: the profile city

export interface FingerprintLine {
  dish_id: string;
  quantity: number;
  unit_price_inr: number;
}
export interface PreviewState {
  restaurant: { id: string; is_open: boolean };
  lines: readonly FingerprintLine[];
  total_inr: number;
  eta_minutes: number;
  eta_basis: EtaBasis;
  caps: {
    profile_budget_inr: number | null;
    order_cap_inr: number | null;
    effective_cap_inr: number | null;
    high_value_threshold_inr: number;
  };
  needs_over_budget_ok: boolean;
  needs_high_value_ok: boolean;
  /** users.city. Explicit because a saved location keeps the ETA basis the same when the city changes (A18). */
  city: string | null;
  /** users.delivery_address text (NULL for eval users). Display text, never geocoded, but order-relevant. */
  delivery_address: string | null;
  delivery_point: { lat: number; lng: number; source: string };
}

/** Deterministic JSON: object keys sorted recursively, arrays in order, strict about undefined/NaN/Infinity. */
export function canonicalJson(value: unknown, path = '$'): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return JSON.stringify(value);
    case 'number':
      if (!Number.isFinite(value)) throw new RangeError(`non-finite number at ${path}`);
      return JSON.stringify(Object.is(value, -0) ? 0 : value);
    case 'object': {
      if (Array.isArray(value))
        return `[${value.map((v, i) => canonicalJson(v, `${path}[${i}]`)).join(',')}]`;
      const obj = value as Record<string, unknown>;
      return `{${Object.keys(obj)
        .sort()
        .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k], `${path}.${k}`)}`)
        .join(',')}}`;
    }
    default:
      throw new TypeError(`unsupported ${typeof value} at ${path}`);
  }
}

const int = (v: unknown, what: string, min = 0): number => {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min)
    throw new RangeError(`${what} must be an integer >= ${min}`);
  return v;
};
const str = (v: unknown, what: string): string => {
  if (typeof v !== 'string') throw new TypeError(`${what} must be a string`);
  return v;
};
const bool = (v: unknown, what: string): boolean => {
  if (typeof v !== 'boolean') throw new TypeError(`${what} must be a boolean`);
  return v;
};
const nullableInt = (v: unknown, what: string) => (v === null ? null : int(v, what, 1));

/** The exact object that is hashed (also useful for debugging a CART_STALE). Contains no secrets. */
export function fingerprintInput(s: PreviewState): Record<string, unknown> {
  if (!s.lines.length) throw new RangeError('a preview needs at least one line');
  const lines = s.lines
    .map((l) => ({
      dish_id: str(l.dish_id, 'dish_id'),
      quantity: int(l.quantity, 'quantity', 1),
      unit_price_inr: int(l.unit_price_inr, 'unit_price_inr', 1),
    }))
    .sort((a, b) => (a.dish_id < b.dish_id ? -1 : a.dish_id > b.dish_id ? 1 : 0));
  if (new Set(lines.map((l) => l.dish_id)).size !== lines.length)
    throw new RangeError('duplicate dish_id in lines');
  const b = s.eta_basis;
  return {
    v: FINGERPRINT_VERSION,
    restaurant: {
      id: str(s.restaurant.id, 'restaurant.id'),
      is_open: bool(s.restaurant.is_open, 'restaurant.is_open'),
    },
    lines,
    total_inr: int(s.total_inr, 'total_inr'),
    eta_minutes: int(s.eta_minutes, 'eta_minutes', 1),
    eta_basis: {
      formula: b.formula,
      prep_mode: b.prep_mode,
      prep_minutes: b.prep_minutes,
      speed_kmh: b.speed_kmh,
      road_factor: b.road_factor,
      buffer_min: b.buffer_min,
      distance_km: b.distance_km,
      travel_minutes: b.travel_minutes,
      restaurant_point: { lat: b.restaurant_point.lat, lng: b.restaurant_point.lng },
      delivery_point: {
        lat: b.delivery_point.lat,
        lng: b.delivery_point.lng,
        source: b.delivery_point.source,
      },
    },
    caps: {
      profile_budget_inr: nullableInt(s.caps.profile_budget_inr, 'profile_budget_inr'),
      order_cap_inr: nullableInt(s.caps.order_cap_inr, 'order_cap_inr'),
      effective_cap_inr: nullableInt(s.caps.effective_cap_inr, 'effective_cap_inr'),
      high_value_threshold_inr: int(s.caps.high_value_threshold_inr, 'high_value_threshold_inr', 1),
    },
    needs_over_budget_ok: bool(s.needs_over_budget_ok, 'needs_over_budget_ok'),
    needs_high_value_ok: bool(s.needs_high_value_ok, 'needs_high_value_ok'),
    city: s.city === null ? null : str(s.city, 'city'),
    delivery_address:
      s.delivery_address === null ? null : str(s.delivery_address, 'delivery_address'),
    delivery_point: {
      lat: s.delivery_point.lat,
      lng: s.delivery_point.lng,
      source: str(s.delivery_point.source, 'delivery_point.source'),
    },
  };
}

/** Lower-case hex SHA-256 (store as bytea via Buffer.from(hex, 'hex')). */
export function previewFingerprint(s: PreviewState): string {
  return createHash('sha256')
    .update(canonicalJson(fingerprintInput(s)))
    .digest('hex');
}
