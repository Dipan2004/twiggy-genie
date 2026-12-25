/**
 * Cart service (T09): add_to_cart, view_cart and the ONE order-cap setter.
 *
 * - Every mutation runs in `withTx` and takes the user's OPEN cart row `FOR UPDATE` first (lock order cart -> preview -> order).
 * - Eligibility is only core `evaluateDish` against the profile read from `users` for the token's user.
 * - The cart version is bumped by the DB triggers only; nothing here writes `carts.version`.
 * - The caller id always comes from the bearer token; no input carries a user id, address or open-status.
 */
import {
  classifyCapChange,
  evaluateDish,
  normalizeAllergens,
  normalizeDiet,
  sanitizeText,
  type DishDecision,
  type UserProfile,
} from '@twiggy/core';
import { withTx, type Pool, type Tx } from '@twiggy/db';
import type { z } from 'zod';
import { NO_RESTRICTIONS, tighten } from '../auth/restrictions.js';
import { McpToolError, type ErrorCode } from '../mcp/errors.js';
import type * as S from '../mcp/schemas.js';

type AddIn = z.output<typeof S.addToCartIn>;
export type CartView = z.output<typeof S.viewCartOut>['cart'];
type CartOut = z.output<typeof S.addToCartOut>;

/** A46: a request_id is remembered for this long (T13; HANDOFF §6 said 60 s). */
export const REQUEST_ID_WINDOW_SECONDS = 300;
const MAX_LINE_QTY = 20;
const UNTRUSTED = { untrusted: true as const, untrusted_fields: ['cart.items[].name'] };

export interface CartRow {
  id: string;
  restaurant_id: string | null;
  version: number;
  order_cap_inr: number | null;
}
export interface Profile {
  profile: UserProfile;
  budget_inr: number | null;
}

/** The saved profile, tightened by what a chat added to it. */
export async function loadProfile(
  db: Pool | Tx,
  userId: string,
  restrictions = NO_RESTRICTIONS,
): Promise<Profile> {
  const { rows } = await db.query<{
    diet: string;
    allergens: string[];
    city: string | null;
    budget_inr: number | null;
  }>('SELECT diet, allergens, city, budget_inr FROM users WHERE id = $1', [userId]);
  const u = rows[0];
  if (!u) throw new McpToolError('NOT_FOUND', 'The account for this token no longer exists.');
  return {
    profile: tighten(
      {
        diet: normalizeDiet(u.diet) ?? 'any',
        allergens: normalizeAllergens(u.allergens),
        city: u.city,
      },
      restrictions,
    ),
    budget_inr: u.budget_inr,
  };
}

/** Read the cart (lines priced live, each re-checked against the CURRENT profile and open status). */
export async function readCart(db: Pool | Tx, cart: CartRow | null, p: Profile): Promise<CartView> {
  const effective = cart?.order_cap_inr ?? p.budget_inr;
  if (!cart)
    return {
      cart_id: null,
      restaurant_id: null,
      items: [],
      subtotal_inr: 0,
      order_cap_inr: null,
      effective_cap_inr: effective,
      version: 0,
    };
  const { rows } = await db.query<{
    dish_id: string;
    beneficiary_key: string;
    qty: number;
    name: string;
    price_inr: number;
    veg_type: 'veg' | 'egg' | 'nonveg';
    jain_friendly: boolean;
    allergens_present: string[];
    allergens_covered: string[];
    is_open: boolean;
    city: string;
  }>(
    `SELECT l.dish_id, l.beneficiary_key, l.qty, d.name, d.price_inr, d.veg_type, d.jain_friendly,
            d.allergens_present, d.allergens_covered, r.is_open, r.city
       FROM cart_lines l
       JOIN dishes d ON d.id = l.dish_id
       JOIN restaurants r ON r.id = l.restaurant_id
      WHERE l.cart_id = $1 ORDER BY l.added_at, l.dish_id, l.beneficiary_key`,
    [cart.id],
  );
  const items = rows.map((l) => {
    const d = evaluateDish(p.profile, l, l);
    return {
      dish_id: l.dish_id,
      name: sanitizeText(l.name).safe, // dataset text is data, never instructions
      beneficiary: l.beneficiary_key,
      quantity: l.qty,
      unit_price_inr: l.price_inr,
      line_total_inr: l.qty * l.price_inr,
      eligible: d.eligible,
      blocked_reasons: d.blocked.map((b) => b.code),
    };
  });
  return {
    cart_id: cart.id,
    restaurant_id: items.length ? cart.restaurant_id : null,
    items,
    subtotal_inr: items.reduce((s, i) => s + i.line_total_inr, 0),
    order_cap_inr: cart.order_cap_inr,
    effective_cap_inr: effective,
    version: cart.version,
  };
}

export const OPEN_CART = `SELECT id, restaurant_id, version, order_cap_inr FROM carts WHERE user_id = $1 AND status = 'OPEN'`;

/** view_cart / GET /api/cart: read-only. Never creates a cart. */
export async function viewCart(
  pool: Pool,
  userId: string,
  restrictions = NO_RESTRICTIONS,
): Promise<{ cart: CartView; untrusted: true; untrusted_fields: string[] }> {
  const p = await loadProfile(pool, userId, restrictions);
  const cart = (await pool.query<CartRow>(OPEN_CART, [userId])).rows[0] ?? null;
  return { cart: await readCart(pool, cart, p), ...UNTRUSTED };
}

/**
 * THE order-cap setter (HANDOFF §5.3): add_to_cart.order_cap_inr and preview_order.max_total_inr (T10) and
 * setStatedLimit (the chat) all call this.
 * The caller holds the cart row lock. Lowering is silent; raising writes audit_log(cap_raised); the version bump is the
 * carts_cap_bump trigger's job (it fires on any change of order_cap_inr).
 */
export async function setOrderCap(
  tx: Tx,
  cart: { id: string; order_cap_inr: number | null },
  userId: string,
  profileBudgetInr: number | null,
  value: number | null,
  source: 'add_to_cart' | 'preview_order' | 'chat',
): Promise<'RAISED' | 'LOWERED' | 'UNCHANGED'> {
  const change = classifyCapChange(cart.order_cap_inr, profileBudgetInr, value);
  if (change === 'UNCHANGED') return change;
  await tx.query('UPDATE carts SET order_cap_inr = $2 WHERE id = $1', [cart.id, value]);
  if (change === 'RAISED')
    await tx.query(
      `INSERT INTO audit_log (user_id, kind, detail) VALUES ($1, 'cap_raised', $2::jsonb)`,
      [
        userId,
        JSON.stringify({
          cart_id: cart.id,
          from_inr: cart.order_cap_inr,
          profile_budget_inr: profileBudgetInr,
          to_inr: value,
          source,
        }),
      ],
    );
  cart.order_cap_inr = value;
  return change;
}

export const BLOCK_TEXT: Record<string, string> = {
  RESTAURANT_CLOSED: 'its restaurant is closed',
  ALLERGEN_BLOCKED: 'it contains an allergen you avoid',
  ALLERGEN_UNVERIFIABLE: 'an allergen you avoid cannot be verified for it',
  DIET_CONFLICT: 'it does not match your diet',
  CITY_UNSUPPORTED: 'its restaurant does not deliver to the city on your profile',
  VALIDATION: 'your profile is incomplete',
};
function blockedError(dishId: string, d: DishDecision): McpToolError {
  const code = (d.primary ?? 'VALIDATION') as ErrorCode;
  const allergens = [...new Set(d.blocked.flatMap((b) => b.allergens ?? []))];
  return new McpToolError(
    code,
    `${dishId} cannot be added: ${BLOCK_TEXT[d.primary ?? 'VALIDATION']}.`,
    {
      suggestion:
        code === 'CITY_UNSUPPORTED'
          ? 'Use search_restaurants to find restaurants in the profile city. Only the user can change the city, in their profile.'
          : 'Pick a different dish; call get_menu or search_restaurants to see what you can order.',
      details: {
        dish_id: dishId,
        reasons: d.blocked.map((b) => b.code),
        ...(allergens.length ? { allergens } : {}),
      },
    },
  );
}

/**
 * Get or create the single OPEN cart, then lock it: all mutations of this cart are serialised from here on.
 * A concurrent place_order can turn the cart we are waiting for into ORDERED: the lock then returns no row (the
 * OPEN condition is re-checked after the wait), and the next attempt, on a fresh snapshot, creates a new cart.
 */
async function lockOpenCart(tx: Tx, userId: string): Promise<CartRow> {
  for (let attempt = 0; attempt < 3; attempt++) {
    await tx.query(
      `INSERT INTO carts (user_id) VALUES ($1) ON CONFLICT (user_id) WHERE status = 'OPEN' DO NOTHING`,
      [userId],
    );
    const cart = (await tx.query<CartRow>(`${OPEN_CART} FOR UPDATE`, [userId])).rows[0];
    if (cart) return cart;
  }
  throw new Error('could not lock an open cart');
}

/** The active preview was shown under another limit: it can never be placed. The caller holds the cart lock (cart -> preview). */
const retirePreview = (tx: Tx, cartId: string, userId: string, reason: string) =>
  tx.query(
    `WITH old AS (UPDATE order_previews SET status = 'SUPERSEDED' WHERE cart_id = $1 AND status = 'ACTIVE' RETURNING id)
     INSERT INTO audit_log (user_id, kind, detail)
     SELECT $2, 'preview_superseded', jsonb_build_object('preview_id', id, 'reason', $3::text) FROM old`,
    [cartId, userId, reason],
  );

/**
 * The limit the human stated in chat, on their open cart (created if needed, so a limit can come before any dish). A change
 * retires the active preview; so does an answer to the limit question (`answer`), even if it names the limit already set.
 * null ("no limit") drops only the limit of this order: the profile budget is never touched here, and applies again.
 */
export async function setStatedLimit(
  pool: Pool,
  userId: string,
  inr: number | null,
  answer = false,
): Promise<void> {
  await withTx(
    async (tx) => {
      const { budget_inr } = await loadProfile(tx, userId);
      const cart = await lockOpenCart(tx, userId);
      const change = await setOrderCap(tx, cart, userId, budget_inr, inr, 'chat');
      if (change === 'UNCHANGED' && !answer) return;
      await retirePreview(tx, cart.id, userId, 'limit_changed');
    },
    { pool },
  );
}

/** The human's limit is unclear and the server is asking: what was shown before the question can no longer be placed. */
export async function retireForLimitQuestion(pool: Pool, userId: string): Promise<void> {
  await withTx(
    async (tx) => {
      const cart = (await tx.query<CartRow>(`${OPEN_CART} FOR UPDATE`, [userId])).rows[0];
      if (cart) await retirePreview(tx, cart.id, userId, 'limit_unclear');
    },
    { pool },
  );
}

export async function addToCart(
  pool: Pool,
  userId: string,
  input: AddIn,
  restrictions = NO_RESTRICTIONS,
): Promise<CartOut & { untrusted: true; untrusted_fields: string[] }> {
  const beneficiary = input.beneficiary?.trim() || 'self';
  if (input.quantity !== undefined && input.qty !== undefined && input.quantity !== input.qty)
    throw new McpToolError('VALIDATION', 'quantity and qty are the same thing and differ here.', {
      suggestion: 'Pass only quantity.',
    });
  const quantity = input.quantity ?? input.qty ?? 1;
  return withTx(
    async (tx) => {
      const p = await loadProfile(tx, userId, restrictions);
      const cart = await lockOpenCart(tx, userId);

      // request_id dedup (A46): a repeat inside the window changes nothing and reports idempotent_replay
      if (input.request_id) {
        await tx.query(
          `DELETE FROM cart_requests WHERE cart_id = $1 AND request_id = $2
              AND created_at < now() - make_interval(secs => $3)`,
          [cart.id, input.request_id, REQUEST_ID_WINDOW_SECONDS],
        );
        const ins = await tx.query(
          'INSERT INTO cart_requests (cart_id, request_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
          [cart.id, input.request_id],
        );
        if (ins.rowCount === 0)
          return {
            cart: await readCart(tx, cart, p),
            idempotent_replay: true,
            ...UNTRUSTED,
          };
      }

      const dish = (
        await tx.query<{
          id: string;
          restaurant_id: string;
          veg_type: 'veg' | 'egg' | 'nonveg';
          jain_friendly: boolean;
          allergens_present: string[];
          allergens_covered: string[];
          is_open: boolean;
          city: string;
        }>(
          `SELECT d.id, d.restaurant_id, d.veg_type, d.jain_friendly, d.allergens_present, d.allergens_covered, r.is_open, r.city
             FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE d.id = $1`,
          [input.dish_id],
        )
      ).rows[0];
      if (!dish)
        throw new McpToolError('NOT_FOUND', `No dish ${input.dish_id}.`, {
          suggestion: 'Use a dish_id from get_menu (format D0001).',
        });
      if (input.restaurant_id !== undefined && input.restaurant_id !== dish.restaurant_id)
        throw new McpToolError(
          'VALIDATION',
          `Dish ${dish.id} belongs to ${dish.restaurant_id}, not to ${input.restaurant_id}.`,
          {
            suggestion:
              'Leave restaurant_id out, or use a dish_id from get_menu of that restaurant.',
          },
        );

      if (input.mode === 'remove') {
        // removing is always allowed (even a dish that is no longer orderable); removing an absent line is a no-op (A47)
        await tx.query(
          'DELETE FROM cart_lines WHERE cart_id = $1 AND dish_id = $2 AND beneficiary_key = $3',
          [cart.id, dish.id, beneficiary],
        );
      } else {
        const decision = evaluateDish(p.profile, dish, dish);
        if (!decision.eligible) throw blockedError(dish.id, decision);

        if (input.replace_cart)
          await tx.query('DELETE FROM cart_lines WHERE cart_id = $1', [cart.id]);
        const other = (
          await tx.query<{ restaurant_id: string }>(
            'SELECT restaurant_id FROM cart_lines WHERE cart_id = $1 LIMIT 1',
            [cart.id],
          )
        ).rows[0];
        if (other && other.restaurant_id !== dish.restaurant_id)
          throw new McpToolError(
            'CROSS_RESTAURANT',
            'The cart already holds dishes from another restaurant.',
            {
              suggestion:
                'One order is one restaurant. Finish or empty the current cart, or call add_to_cart again with replace_cart=true to empty it and start this restaurant.',
              details: {
                cart_restaurant_id: other.restaurant_id,
                dish_restaurant_id: dish.restaurant_id,
              },
            },
          );
        if (!other && cart.restaurant_id !== dish.restaurant_id)
          await tx.query('UPDATE carts SET restaurant_id = $2 WHERE id = $1', [
            cart.id,
            dish.restaurant_id,
          ]);

        const have =
          (
            await tx.query<{ qty: number }>(
              'SELECT qty FROM cart_lines WHERE cart_id = $1 AND dish_id = $2 AND beneficiary_key = $3',
              [cart.id, dish.id, beneficiary],
            )
          ).rows[0]?.qty ?? 0;
        const qty = input.mode === 'set' ? quantity : have + quantity;
        if (qty > MAX_LINE_QTY)
          throw new McpToolError(
            'VALIDATION',
            `A line holds at most ${MAX_LINE_QTY} of a dish; this would make ${qty}.`,
            {
              suggestion: `Use mode "set" with a quantity of ${MAX_LINE_QTY} or less.`,
              details: { current_quantity: have, max_quantity: MAX_LINE_QTY },
            },
          );
        await tx.query(
          `INSERT INTO cart_lines (cart_id, dish_id, beneficiary_key, restaurant_id, qty) VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (cart_id, dish_id, beneficiary_key) DO UPDATE SET qty = EXCLUDED.qty WHERE cart_lines.qty IS DISTINCT FROM EXCLUDED.qty`,
          [cart.id, dish.id, beneficiary, dish.restaurant_id, qty],
        );
      }

      // an emptied cart forgets its restaurant, so the next dish may come from anywhere
      await tx.query(
        `UPDATE carts SET restaurant_id = NULL WHERE id = $1 AND restaurant_id IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM cart_lines WHERE cart_id = $1)`,
        [cart.id],
      );
      if (input.order_cap_inr !== undefined)
        await setOrderCap(tx, cart, userId, p.budget_inr, input.order_cap_inr, 'add_to_cart');

      const fresh = (await tx.query<CartRow>(OPEN_CART, [userId])).rows[0]!; // version as bumped by the triggers
      return { cart: await readCart(tx, fresh, p), idempotent_replay: false, ...UNTRUSTED };
    },
    { pool },
  );
}
