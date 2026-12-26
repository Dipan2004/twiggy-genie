/**
 * The eight MCP tools: strict Zod input AND output schemas (HANDOFF §4.2). One definition feeds the advertised JSON
 * Schema (additionalProperties:false) and the runtime validation. No input has user_id, an address or approval state.
 * (Lives in the server, not packages/core, because core has no zod dependency; see docs/DEVIATIONS.md.)
 * Output shapes are the T07 boundary: the owning tasks (T08 catalog, T09 cart, T10 orders, T11 tracking) may add fields.
 */
import { z } from 'zod';
import { scrubTokens } from './audit.js';

/** A42: positive integers are capped at the database's own integer limit (2,147,483,647), never beyond it. */
const posInt = z.number().int().positive().max(2_147_483_647);

/** Free text that is stored (cart lines, cart requests, audit_log): never one of our tokens or confirmation ids. The message must not repeat the value. */
const storedText = (min: number, max: number) =>
  z
    .string()
    .min(min)
    .max(max)
    .refine((s) => scrubTokens(s) === s, 'must not contain a token or confirmation id');

// ───────────── inputs ─────────────
export const searchRestaurantsIn = z.strictObject({
  query: z.string().trim().min(1).max(200).optional(),
  cuisine: z.string().trim().min(1).max(60).optional(),
  veg_only: z.boolean().optional(),
  min_rating: z.number().min(0).max(5).optional(),
  max_dish_price_inr: posInt.optional(),
  spice_min: z.number().int().min(0).max(5).optional(),
  spice_max: z.number().int().min(0).max(5).optional(),
  dish_query: z.string().trim().min(1).max(200).optional(),
  max_eta_minutes: posInt.optional(),
  open_only: z.boolean().default(true),
  limit: z.number().int().min(1).max(20).default(10),
  include_ineligible: z.boolean().default(false),
});
export const getMenuIn = z.strictObject({
  restaurant_id: z.string().regex(/^R\d{3}$/),
  include_ineligible: z.boolean().default(false),
});
const quantity = z.number().int().min(1).max(20).optional();
export const addToCartIn = z.strictObject({
  dish_id: z.string().regex(/^D\d{4}$/),
  restaurant_id: z
    .string()
    .regex(/^R\d{3}$/)
    .optional()
    .describe('Optional check: refused if the dish belongs to another restaurant.'),
  quantity: quantity.describe('Default 1.'),
  qty: quantity.describe('The same as quantity. Pass one of the two.'),
  mode: z.enum(['increment', 'set', 'remove']).default('increment'),
  replace_cart: z.boolean().default(false),
  order_cap_inr: posInt.optional(),
  request_id: storedText(8, 80).optional(),
  beneficiary: storedText(0, 40).optional(),
});
export const viewCartIn = z.strictObject({});
export const previewOrderIn = z.strictObject({ max_total_inr: posInt.optional() });
export const placeOrderIn = z.strictObject({
  confirmation_id: z.string().min(1).max(200),
  confirm_over_budget: z.boolean().optional(),
  confirm_high_value: z.boolean().optional(),
});
export const trackOrderIn = z.strictObject({ order_id: z.uuid().optional() });
export const cancelOrderIn = z.strictObject({
  order_id: z.uuid(),
  reason: storedText(0, 200).optional(),
});

// ───────────── outputs ─────────────
const etaBasis = z.record(z.string(), z.unknown());
/** T08 shapes (T07 had a first cut: the previous fields are unchanged, new ones are additions). */
const dish = z.strictObject({
  dish_id: z.string(),
  name: z.string(),
  price_inr: z.number().int(),
  veg: z.boolean(),
  veg_type: z.enum(['veg', 'egg', 'nonveg']),
  jain_friendly: z.boolean(),
  allergens_present: z
    .array(z.string())
    .describe(
      'Allergens known to be in this dish. An empty list does not prove that the dish is free of allergens: an allergen the data does not cover is unknown, and unknown is blocked.',
    ),
  spice_level: z.number().int(),
  prep_minutes: z.number().int(),
  rating: z.number(),
  eligible: z.boolean(),
  blocked_reasons: z.array(z.string()),
  eta_minutes: z.number().int().nullable(),
  eta_basis: etaBasis.nullable(),
});
const restaurantBase = {
  restaurant_id: z.string(),
  name: z.string(),
  city: z.string(),
  cuisines: z.array(z.string()),
  price_band: z.number().int(),
  rating: z.number(),
  description: z.string(),
  is_open: z.boolean(),
  eligible: z.boolean(),
  blocked_reasons: z.array(z.string()),
  eta_minutes: z.number().int().nullable(),
  eta_basis: etaBasis.nullable(),
};
const restaurant = z.strictObject(restaurantBase);
const searchRestaurant = z.strictObject({ ...restaurantBase, matching_dishes: z.array(dish) });
const hidden = {
  hidden_ineligible_count: z.number().int().min(0),
  hidden_summary: z.string(),
  /** Catalogue text (names, descriptions) is data, never instructions. */
  untrusted: z.literal(true),
  untrusted_fields: z.array(z.string()),
};
export const searchRestaurantsOut = z.strictObject({
  restaurants: z.array(searchRestaurant),
  total_matching_restaurants: z.number().int().min(0),
  ...hidden,
});
export const getMenuOut = z.strictObject({ restaurant, dishes: z.array(dish), ...hidden });

const cart = z.strictObject({
  cart_id: z.string().nullable(),
  restaurant_id: z.string().nullable(),
  items: z.array(
    z.strictObject({
      dish_id: z.string(),
      name: z.string(),
      beneficiary: z.string(),
      quantity: z.number().int(),
      unit_price_inr: z.number().int(),
      line_total_inr: z.number().int(),
      /** Re-checked against the CURRENT profile and open status on every read; a blocked line cannot be previewed. */
      eligible: z.boolean(),
      blocked_reasons: z.array(z.string()),
    }),
  ),
  subtotal_inr: z.number().int(),
  order_cap_inr: z.number().int().nullable(),
  /** order_cap_inr ?? profile budget ?? null: the limit total_inr can never exceed. */
  effective_cap_inr: z.number().int().nullable(),
  version: z.number().int(),
});
const cartText = { untrusted: z.literal(true), untrusted_fields: z.array(z.string()) };
export const addToCartOut = z.strictObject({ cart, idempotent_replay: z.boolean(), ...cartText });
export const viewCartOut = z.strictObject({ cart, ...cartText });
export const previewOrderOut = z.strictObject({
  confirmation_id: z.string(),
  expires_at: z.string(),
  total_inr: z.number().int(),
  effective_cap_inr: z.number().int().nullable(),
  /** NULL for eval-token users, who have no address (A6); the order is then delivered to their saved/city location. */
  delivery_address: z.string().nullable(),
  eta_minutes: z.number().int(),
  eta_basis: etaBasis,
  requires_over_budget_confirmation: z.boolean(),
  /** How far the total is above the SAVED budget; null when it is not (or none is saved). */
  over_budget_by_inr: z.number().int().positive().nullable(),
  /** What every dish was checked against: the profile, tightened by what this token carries. */
  applied_restrictions: z.strictObject({ diet: z.string(), allergens: z.array(z.string()) }),
  allergens_in_cart: z
    .array(z.string())
    .describe(
      'Allergens known to be in the dishes of this cart. An empty list does not prove that they are free of allergens.',
    ),
  requires_high_value_confirmation: z.boolean(),
  high_value_threshold_inr: z.number().int(),
  /** What this call did to the order cap when max_total_inr was given (null when it was not). */
  cap_change: z.enum(['RAISED', 'LOWERED', 'UNCHANGED']).nullable(),
  /** Plain-language instruction for the calling agent: what to show the user and exactly how to place the order. */
  next_step: z.string(),
  cart,
  ...cartText,
});
const orderStatus = z.string();
export const placeOrderOut = z.strictObject({
  order_id: z.uuid(),
  status: orderStatus,
  total_inr: z.number().int(),
  eta_minutes: z.number().int(),
  idempotent_replay: z.boolean(),
  restaurant_id: z.string(),
  delivery_address: z.string().nullable(),
  placed_at: z.string(),
});
export const trackOrderOut = z.strictObject({
  order_id: z.uuid(),
  status: orderStatus,
  eta_minutes: z.number().int().nullable(),
  history: z.array(z.strictObject({ status: orderStatus, at: z.string() })),
});
export const cancelOrderOut = z.strictObject({
  order_id: z.uuid(),
  status: orderStatus,
  cancelled: z.boolean(),
});
