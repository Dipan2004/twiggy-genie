import { http } from './http.ts';
import { ok, tool } from './mcp.ts';
import { openDish, type DDish } from './data.ts';

export interface Profile {
  diet?: string;
  allergens?: string[];
  city?: string;
  budget?: number;
  address?: string;
}

/** A fresh eval user through the public contract. Returns the bearer token. */
export async function mint(p: Profile = {}): Promise<string> {
  const r = await http('POST', '/api/eval/token', {
    body: { diet: 'nonveg', allergens: [], city: 'Bengaluru', ...p },
  });
  if (r.status !== 200 || typeof r.json?.token !== 'string')
    throw new Error(`eval token failed: ${r.status} ${r.text}`);
  return r.json.token;
}

/** add_to_cart + preview_order for a dish; returns the confirmation id and the preview. */
export async function previewFor(
  token: string,
  dish: DDish = openDish(),
  quantity = 1,
  extra: Record<string, unknown> = {},
) {
  await ok(token, 'add_to_cart', { dish_id: dish.id, quantity });
  const p = await ok(token, 'preview_order', extra);
  return { id: p.confirmation_id as string, preview: p };
}

/** A user with a placed order. */
export async function placedOrder(p: Profile = {}, dish: DDish = openDish()) {
  const token = await mint(p);
  const { id } = await previewFor(token, dish);
  const o = await ok(token, 'place_order', { confirmation_id: id });
  return {
    token,
    order: o as { order_id: string; status: string; eta_minutes: number },
    confirmation: id,
  };
}

export { tool };
