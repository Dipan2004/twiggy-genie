// Independent view of the source data: plain JSON, no importer code involved.
import { readFileSync } from 'node:fs';

const dir = new URL('../../../data/twiggy_genie_v1/', import.meta.url);
export interface RawDish {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: 'veg' | 'egg' | 'nonveg';
  jain_friendly: boolean;
  allergens: string[];
  price: number;
}
export interface RawRest {
  id: string;
  city: string;
  cuisine: string;
  description: string;
  is_open: boolean;
}
export const rawDishes: RawDish[] = JSON.parse(readFileSync(new URL('dishes.json', dir), 'utf8'));
export const rawRests: RawRest[] = JSON.parse(
  readFileSync(new URL('restaurants.json', dir), 'utf8'),
);
export const INJECTED_IDS = ['R007', 'R023', 'R041', 'R058', 'R077', 'R096', 'R111', 'R118'];
