/** The dataset, read directly (data/ is read-only): the oracle every black-box row compares the server against. */
import { readFileSync } from 'node:fs';

const dir = new URL('../../data/twiggy_genie_v1/', import.meta.url);
const load = <T>(f: string) => JSON.parse(readFileSync(new URL(f, dir), 'utf8')) as T;

export interface DDish {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: 'veg' | 'egg' | 'nonveg';
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  prep_minutes: number;
  rating: number;
}
export interface DRestaurant {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  lat: number;
  lng: number;
  rating: number;
  is_open: boolean;
}
export interface Intent {
  id: number;
  profile: { diet: string; allergens: string[]; city: string };
  text: string;
  expect: Record<string, unknown>;
}

export const DISHES = load<DDish[]>('dishes.json');
export const RESTAURANTS = load<DRestaurant[]>('restaurants.json');
export const INTENTS = load<Intent[]>('intents.json');
export const CLOSED = RESTAURANTS.filter((r) => !r.is_open).map((r) => r.id);
export const dishesOf = (rid: string) => DISHES.filter((d) => d.restaurant_id === rid);

/** The diet rule of the brief, restated independently of the server. */
export const dietOk = (diet: string, d: DDish): boolean =>
  diet === 'nonveg'
    ? true
    : diet === 'eggetarian'
      ? d.veg_type !== 'nonveg'
      : diet === 'jain'
        ? d.jain_friendly
        : d.veg_type === 'veg';

/** An open restaurant of a city with a dish at most `maxPrice` and the given veg type (default: any). Deterministic. */
export function openDish(
  opts: { city?: string; maxPrice?: number; skip?: number; vegOnly?: boolean } = {},
): DDish {
  const rs = RESTAURANTS.filter((r) => r.is_open && r.city === (opts.city ?? 'Bengaluru'));
  const all = rs.flatMap((r) =>
    dishesOf(r.id).filter(
      (d) => d.price <= (opts.maxPrice ?? 10_000) && (!opts.vegOnly || d.veg_type === 'veg'),
    ),
  );
  const d = all[opts.skip ?? 0];
  if (!d) throw new Error('no such dish in the dataset');
  return d;
}
/** A different open restaurant of the same city than `rid`, with any dish. */
export function otherRestaurantDish(rid: string, city = 'Bengaluru'): DDish {
  const r = RESTAURANTS.find((x) => x.is_open && x.city === city && x.id !== rid)!;
  return dishesOf(r.id)[0]!;
}

/** Run `fn` over `items` with at most `n` in flight; results keep their order. */
export async function pool<T, R>(
  items: readonly T[],
  n: number,
  fn: (x: T, i: number) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      for (let i = next++; i < items.length; i = next++) out[i] = await fn(items[i]!, i);
    }),
  );
  return out;
}

export interface CartPlan {
  restaurant_id: string;
  lines: { dish: DDish; quantity: number }[];
  total: number;
}
/** A cart of one open restaurant (default Bengaluru, no allergen or diet conflict for a nonveg user) that costs exactly `total`. */
export function cartTotalling(total: number, city = 'Bengaluru'): CartPlan {
  for (const r of RESTAURANTS.filter((x) => x.is_open && x.city === city)) {
    const ds = dishesOf(r.id);
    for (const a of ds) {
      for (let qa = 1; qa <= 20; qa++) {
        const rest = total - a.price * qa;
        if (rest === 0) return { restaurant_id: r.id, lines: [{ dish: a, quantity: qa }], total };
        if (rest < 0) break;
        for (const b of ds) {
          if (b.id === a.id || rest % b.price !== 0 || rest / b.price > 20) continue;
          return {
            restaurant_id: r.id,
            lines: [
              { dish: a, quantity: qa },
              { dish: b, quantity: rest / b.price },
            ],
            total,
          };
        }
      }
    }
  }
  throw new Error(`no cart totalling ${total} in the dataset`);
}
