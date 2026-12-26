import { textsSinceQuestion, type Pool, type Tx } from '@twiggy/db';
import { formatInr } from '@twiggy/core';
import { retireForLimitQuestion, setStatedLimit, type CartView } from '../services/cart.js';
import { liftQuestion, limitQuestion, parseLimit } from './intent.js';

/** the lower-case dish names of the catalogue */
export const dishNames = async (db: Pool | Tx): Promise<string[]> =>
  (await db.query<{ n: string }>('SELECT DISTINCT lower(base_name) AS n FROM dishes')).rows.map(
    (r) => r.n,
  );

/** The server asked for a limit and no clear answer has come since. Read from the stored messages, never from the model. */
export async function limitStillOpen(db: Pool | Tx, userId: string): Promise<boolean> {
  const since = await textsSinceQuestion(db, userId, [limitQuestion, liftQuestion]);
  if (!since) return false;
  const dishes = await dishNames(db);
  return !since.texts.some((t) =>
    ['clear', 'lift'].includes(parseLimit(t, { asked: true, dishes }).kind),
  );
}

export type HeardLimit =
  | { kind: 'none' }
  /** set or dropped. `note`: what the server must tell the user about it, whatever the model says */
  | { kind: 'clear'; note?: string }
  | { kind: 'unclear'; question: string };

/**
 * Read a spending limit from the human's own message and, if it is clear, put it on their open cart (A73). Runs BEFORE the
 * model and in its own short transaction, so no cart lock is held while the model thinks. A failure is thrown, never swallowed:
 * a turn must not go on as if the limit were set.
 * `over`: the last answer said that the cart is over the limit (OVER_LIMIT).
 * `asked`: the limit question is still open. Then only a clear answer goes on; anything else is `unclear` and is asked again.
 */
export async function hearLimit(
  pool: Pool,
  userId: string,
  text: string,
  asked: boolean,
  over = false,
): Promise<HeardLimit> {
  const { rows } = await pool.query<{ limited: boolean; budget_inr: number | null }>(
    `SELECT u.budget_inr, c.order_cap_inr IS NOT NULL AS limited
     FROM users u LEFT JOIN carts c ON c.user_id = u.id AND c.status = 'OPEN' WHERE u.id = $1`,
    [userId],
  );
  const { limited, budget_inr } = rows[0]!;
  const limit = parseLimit(text, { limited, asked, over, dishes: await dishNames(pool) });
  if (limit.kind === 'clear') {
    await setStatedLimit(pool, userId, limit.inr, asked);
    return { kind: 'clear' };
  }
  if (limit.kind === 'lift') {
    await setStatedLimit(pool, userId, null, asked);
    return {
      kind: 'clear',
      note:
        budget_inr === null
          ? 'No spending limit applies to this order.'
          : `No extra limit for this order. The ${formatInr(budget_inr)} budget on your profile still applies.`,
    };
  }
  if (limit.kind === 'none' && !asked) return { kind: 'none' };
  await retireForLimitQuestion(pool, userId);
  const maybeProfile = limit.kind === 'lift_unsure' && budget_inr !== null;
  return { kind: 'unclear', question: maybeProfile ? liftQuestion : limitQuestion };
}

/**
 * The cart is above the limit that applies, or null. The server says this itself (A80): the model has told users that a
 * confirmation would let such an order through, and none can. "Over budget" accepts only a limit above the profile budget.
 */
export function overLimitText(cart: CartView, profileBudget: number | null): string | null {
  const { subtotal_inr: total, effective_cap_inr: cap, order_cap_inr: own } = cart;
  if (cap === null || total <= cap) return null;
  const over = `Your cart is ${cart.items.map((i) => `${i.quantity} × ${i.name}`).join(', ')}: ${formatInr(total)} in total. That is ${formatInr(total - cap)} over ${
    own === null
      ? `the ${formatInr(cap)} budget on your profile`
      : `your ${formatInr(cap)} limit for this order`
  }, so it cannot be ordered, and a yes does not change that.`;
  const ack =
    profileBudget !== null && total > profileBudget
      ? ` That is above your profile budget, so I will also ask you to say "over budget" with your yes.`
      : '';
  return `${over} To keep everything, tell me a higher limit for this order, for example "make it ${formatInr(total)}".${ack} Or ask me to remove something.`;
}
/** Recognises `overLimitText` in a reply. It sets nothing by itself: only an amount in the person's own next message does. */
export const OVER_LIMIT =
  /That is ₹[\d,]+ over (?:the ₹[\d,]+ budget on your profile|your ₹[\d,]+ limit for this order), so it cannot be ordered/;
/** Words that could be read as an offer to order it all the same. */
export const OFFERS =
  /over[\s-]?budget|anyway|proceed|go ahead|confirm|approv|place (?:it|the order)/i;
