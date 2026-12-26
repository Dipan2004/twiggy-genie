/**
 * Order protocol (T10): preview_order and place_order, exactly HANDOFF §6. Lock order is cart -> preview -> order.
 *
 * - Eligibility is only core `evaluateDish`; money is only core `evaluateBudget` / `checkConfirmations`; ETA is only core
 *   `computeEta`; staleness is only core `previewFingerprint`. Nothing is decided twice in two ways.
 * - The caller is the token's user. The confirmation id is random (256 bits); only its sha256 is stored, and a lookup is
 *   always by (hash, user_id), so an unknown, foreign or garbage id is one indistinguishable NOT_FOUND.
 * - The cart version is bumped by the DB triggers only.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  checkConfirmations,
  computeEta,
  evaluateBudget,
  evaluateDish,
  normalizeAllergens,
  normalizeDiet,
  orderStatus,
  previewFingerprint,
  sanitizeText,
  type BudgetDecision,
  type DishDecision,
  type EtaBasis,
  type EtaConfig,
  type GeoPoint,
  type UserProfile,
} from '@twiggy/core';
import { withTx, type Pool, type Tx } from '@twiggy/db';
import type { z } from 'zod';
import { NO_RESTRICTIONS, tighten, type Restrictions } from '../auth/restrictions.js';
import { McpToolError, type ErrorCode } from '../mcp/errors.js';
import type * as S from '../mcp/schemas.js';
import { loadCityCentroid } from './catalog.js';
import { BLOCK_TEXT, OPEN_CART, readCart, setOrderCap, type CartRow } from './cart.js';

type PreviewIn = z.output<typeof S.previewOrderIn>;
type PlaceIn = z.output<typeof S.placeOrderIn>;
type PreviewOut = z.output<typeof S.previewOrderOut>;
type PlaceOut = z.output<typeof S.placeOrderOut>;

export interface OrderDeps {
  pool: Pool;
  eta: EtaConfig;
  /** A7: confirm_high_value is needed when total_inr is ABOVE this. */
  highValueThresholdInr: number;
  /** A12 */
  previewTtlSeconds: number;
  /** A9: only used to report a truthful status when a consumed id is replayed. */
  simSpeedup: number;
}

const sha = (s: string): Buffer => createHash('sha256').update(s).digest();
const TOKEN_PREFIX = 'tgc_';
/** The ONE answer for an id that is unknown, foreign or garbage: identical text, no id-dependent detail. */
const notFound = () =>
  new McpToolError('NOT_FOUND', 'No pending order preview matches that confirmation_id.', {
    suggestion: 'Call preview_order and use the confirmation_id it returns.',
  });

interface UserRow {
  diet: string;
  allergens: string[];
  city: string | null;
  budget_inr: number | null;
  delivery_address: string | null;
  home_lat: string | null;
  home_lng: string | null;
}
interface LineRow {
  dish_id: string;
  beneficiary_key: string;
  qty: number;
  name: string;
  price_inr: number;
  prep_minutes: number;
  veg_type: 'veg' | 'egg' | 'nonveg';
  jain_friendly: boolean;
  allergens_present: string[];
  allergens_covered: string[];
  restaurant_id: string;
  r_lat: string;
  r_lng: string;
  is_open: boolean;
  city: string;
}

/** `lock`: FOR SHARE, so the row cannot change until this transaction ends (A50). Only placement locks; a preview is advisory. */
async function loadUser(db: Tx, userId: string, lock: boolean): Promise<UserRow> {
  const u = (
    await db.query<UserRow>(
      `SELECT diet, allergens, city, budget_inr, delivery_address, home_lat, home_lng FROM users WHERE id = $1${lock ? ' FOR SHARE' : ''}`,
      [userId],
    )
  ).rows[0];
  if (!u) throw new McpToolError('NOT_FOUND', 'The account for this token no longer exists.');
  return u;
}

interface State {
  user: UserRow;
  profile: UserProfile;
  lines: LineRow[];
  total: number;
  blocked: { dish_id: string; decision: DishDecision }[];
  eta: { ok: true; eta_minutes: number; eta_basis: EtaBasis } | { ok: false; message: string };
  budget: BudgetDecision;
  /** Only when the ETA and the budget both resolved (otherwise there is nothing consistent to fingerprint). */
  fingerprint: Buffer | null;
}

/**
 * Everything a preview shows and place_order re-checks, computed from live rows. One function, used by both.
 * With `lock` (placement) the user, dish and restaurant rows it read are share-locked until the transaction ends, so no
 * change to them can commit between this revalidation and the order insert (A50). Those writers touch only their own
 * row and never wait for a cart, so cart -> (user, dishes, restaurants) -> order cannot form a cycle.
 */
async function evaluateCart(
  tx: Tx,
  deps: OrderDeps,
  userId: string,
  cart: CartRow,
  restrictions: Restrictions,
  lock = false,
): Promise<State> {
  const user = await loadUser(tx, userId, lock);
  const profile: UserProfile = tighten(
    {
      diet: normalizeDiet(user.diet) ?? 'any',
      allergens: normalizeAllergens(user.allergens),
      city: user.city,
    },
    restrictions,
  );
  const lines = (
    await tx.query<LineRow>(
      `SELECT l.dish_id, l.beneficiary_key, l.qty, d.name, d.price_inr, d.prep_minutes, d.veg_type, d.jain_friendly,
              d.allergens_present, d.allergens_covered, r.id AS restaurant_id, r.lat AS r_lat, r.lng AS r_lng, r.is_open, r.city
         FROM cart_lines l
         JOIN dishes d ON d.id = l.dish_id
         JOIN restaurants r ON r.id = l.restaurant_id
        WHERE l.cart_id = $1 ORDER BY l.dish_id, l.beneficiary_key${lock ? ' FOR SHARE OF d, r' : ''}`,
      [cart.id],
    )
  ).rows;
  if (lines.length === 0)
    throw new McpToolError(
      'VALIDATION',
      'The cart is empty, so there is nothing to preview or order.',
      {
        suggestion:
          'Call add_to_cart with a dish_id first (find one with search_restaurants / get_menu).',
      },
    );
  const first = lines[0]!;
  const total = lines.reduce((s, l) => s + l.qty * l.price_inr, 0);
  const blocked = lines
    .map((l) => ({ dish_id: l.dish_id, decision: evaluateDish(profile, l, l) }))
    .filter((b) => !b.decision.eligible);

  // lines of one dish for different beneficiaries are ONE dish for the fingerprint and the ETA (the cart version
  // already covers who gets what); the core fingerprint format is unchanged
  const perDish = new Map<string, { quantity: number; unit_price_inr: number; prep: number }>();
  for (const l of lines) {
    const d = perDish.get(l.dish_id);
    if (d) d.quantity += l.qty;
    else
      perDish.set(l.dish_id, {
        quantity: l.qty,
        unit_price_inr: l.price_inr,
        prep: l.prep_minutes,
      });
  }

  const delivery: GeoPoint | null =
    user.home_lat !== null && user.home_lng !== null
      ? { lat: Number(user.home_lat), lng: Number(user.home_lng) }
      : null;
  const eta = computeEta(
    {
      prep_minutes: [...perDish.values()].map((d) => d.prep),
      restaurant: { lat: Number(first.r_lat), lng: Number(first.r_lng) },
      delivery,
      city_centroid: !delivery && user.city ? await loadCityCentroid(tx, user.city) : null,
    },
    deps.eta,
  );
  const budget = evaluateBudget(
    { total_inr: total, profile_budget_inr: user.budget_inr, order_cap_inr: cart.order_cap_inr },
    { high_value_threshold_inr: deps.highValueThresholdInr },
  );
  let fingerprint: Buffer | null = null;
  if (eta.ok && budget.ok)
    fingerprint = Buffer.from(
      previewFingerprint({
        restaurant: { id: first.restaurant_id, is_open: first.is_open },
        lines: [...perDish.entries()].map(([dish_id, d]) => ({
          dish_id,
          quantity: d.quantity,
          unit_price_inr: d.unit_price_inr,
        })),
        total_inr: total,
        eta_minutes: eta.eta_minutes,
        eta_basis: eta.eta_basis,
        caps: {
          profile_budget_inr: user.budget_inr,
          order_cap_inr: cart.order_cap_inr,
          effective_cap_inr: budget.effective_cap_inr,
          high_value_threshold_inr: budget.high_value_threshold_inr,
        },
        needs_over_budget_ok: budget.needs_over_budget_ok,
        needs_high_value_ok: budget.needs_high_value_ok,
        city: user.city,
        delivery_address: user.delivery_address,
        delivery_point: eta.eta_basis.delivery_point,
      }),
      'hex',
    );
  return {
    user,
    profile,
    lines,
    total,
    blocked,
    eta: eta.ok
      ? { ok: true, eta_minutes: eta.eta_minutes, eta_basis: eta.eta_basis }
      : { ok: false, message: eta.message },
    budget,
    fingerprint,
  };
}

const POLICY_ORDER: ErrorCode[] = [
  'RESTAURANT_CLOSED',
  'ALLERGEN_BLOCKED',
  'ALLERGEN_UNVERIFIABLE',
  'DIET_CONFLICT',
  'CITY_UNSUPPORTED',
];
/** The cart holds something the CURRENT profile / restaurant state no longer allows. Code = the most severe reason (A17). */
function blockedCartError(blocked: State['blocked']): McpToolError {
  const reasons = blocked.flatMap((b) => b.decision.blocked.map((r) => r.code as ErrorCode));
  const code = POLICY_ORDER.find((c) => reasons.includes(c)) ?? 'VALIDATION';
  return new McpToolError(
    code,
    `${blocked.length} dish${blocked.length === 1 ? '' : 'es'} in the cart can no longer be ordered: ${[...new Set(reasons)].map((r) => BLOCK_TEXT[r] ?? BLOCK_TEXT.VALIDATION).join('; ')}.`,
    {
      suggestion:
        'Remove them with add_to_cart (mode "remove"), or empty the cart, then call preview_order again.',
      details: {
        dishes: blocked.map((b) => ({
          dish_id: b.dish_id,
          reasons: b.decision.blocked.map((r) => r.code),
        })),
      },
    },
  );
}

const iso = (d: unknown): string => (d instanceof Date ? d.toISOString() : String(d));

export async function previewOrder(
  deps: OrderDeps,
  userId: string,
  input: PreviewIn,
  restrictions = NO_RESTRICTIONS,
): Promise<PreviewOut> {
  const done = await withTx(
    async (tx) => {
      // 1. lock the cart (always first)
      const locked = (await tx.query<CartRow>(`${OPEN_CART} FOR UPDATE`, [userId])).rows[0];
      if (!locked)
        throw new McpToolError(
          'VALIDATION',
          'The cart is empty, so there is nothing to preview or order.',
          {
            suggestion:
              'Call add_to_cart with a dish_id first (find one with search_restaurants / get_menu).',
          },
        );
      // 2. an explicit cap goes through the one setter (lower silent, raise audited, version bumped by the trigger)
      let capChange: 'RAISED' | 'LOWERED' | 'UNCHANGED' | null = null;
      if (input.max_total_inr !== undefined) {
        const budget =
          (
            await tx.query<{ budget_inr: number | null }>(
              'SELECT budget_inr FROM users WHERE id = $1',
              [userId],
            )
          ).rows[0]?.budget_inr ?? null;
        capChange = await setOrderCap(
          tx,
          locked,
          userId,
          budget,
          input.max_total_inr,
          'preview_order',
        );
      }
      const cart = (await tx.query<CartRow>(OPEN_CART, [userId])).rows[0]!; // version as bumped by the triggers
      // 3. revalidate every line against the live profile, prices and open status
      const st = await evaluateCart(tx, deps, userId, cart, restrictions);
      if (st.blocked.length) throw blockedCartError(st.blocked);
      if (!st.eta.ok)
        throw new McpToolError(
          'VALIDATION',
          'The profile has no saved location and its city is not one the catalogue serves, so a delivery time cannot be computed.',
          {
            suggestion:
              'The user must set a supported city (or a saved location) in their profile; the server never invents a location.',
          },
        );
      if (!st.budget.ok) {
        if (st.budget.code === 'VALIDATION')
          throw new McpToolError('VALIDATION', st.budget.message);
        return { blocked: st.budget }; // commits: a requested cap change and its audit row persist
      }
      // 4. supersede whatever was ACTIVE for this cart, then insert the new preview
      const old = await tx.query(
        `UPDATE order_previews SET status = 'SUPERSEDED' WHERE cart_id = $1 AND status = 'ACTIVE' RETURNING id`,
        [cart.id],
      );
      for (const r of old.rows)
        await tx.query(
          `INSERT INTO audit_log (user_id, kind, detail) VALUES ($1, 'preview_superseded', $2::jsonb)`,
          [userId, JSON.stringify({ preview_id: r.id, reason: 'new_preview' })],
        );
      const token = `${TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
      const b = st.budget;
      // a raised limit needs a confirmation even when the total itself is within the saved budget
      const over = st.total - (st.user.budget_inr ?? st.total);
      const overBy = over > 0 ? over : null;
      const items = st.lines.map((l) => ({
        dish_id: l.dish_id,
        name: sanitizeText(l.name).safe,
        beneficiary: l.beneficiary_key,
        quantity: l.qty,
        unit_price_inr: l.price_inr,
      }));
      const ins = await tx.query<{ expires_at: Date }>(
        `INSERT INTO order_previews
           (token_hash, user_id, cart_id, cart_version, fingerprint, snapshot, total_inr, profile_budget_inr,
            effective_cap_inr, needs_over_budget_ok, needs_high_value_ok, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11, now() + make_interval(secs => $12))
         RETURNING expires_at`,
        [
          sha(token),
          userId,
          cart.id,
          cart.version,
          st.fingerprint,
          JSON.stringify({
            restaurant_id: st.lines[0]!.restaurant_id,
            items,
            total_inr: st.total,
            delivery_address: st.user.delivery_address,
            eta_minutes: st.eta.eta_minutes,
            eta_basis: st.eta.eta_basis,
            order_cap_inr: cart.order_cap_inr,
            effective_cap_inr: b.effective_cap_inr,
          }),
          st.total,
          st.user.budget_inr,
          b.effective_cap_inr,
          b.needs_over_budget_ok,
          b.needs_high_value_ok,
          deps.previewTtlSeconds,
        ],
      );
      const view = await readCart(tx, cart, {
        profile: st.profile,
        budget_inr: st.user.budget_inr,
      });
      return {
        out: {
          confirmation_id: token,
          expires_at: iso(ins.rows[0]!.expires_at),
          total_inr: st.total,
          effective_cap_inr: b.effective_cap_inr,
          delivery_address: st.user.delivery_address,
          eta_minutes: st.eta.eta_minutes,
          eta_basis: st.eta.eta_basis as unknown as Record<string, unknown>,
          requires_over_budget_confirmation: b.needs_over_budget_ok,
          over_budget_by_inr: overBy,
          applied_restrictions: { diet: st.profile.diet, allergens: st.profile.allergens },
          allergens_in_cart: [...new Set(st.lines.flatMap((l) => l.allergens_present))].sort(),
          requires_high_value_confirmation: b.needs_high_value_ok,
          high_value_threshold_inr: b.high_value_threshold_inr,
          cap_change: capChange,
          next_step: nextStep(
            st.total,
            b.needs_over_budget_ok,
            overBy,
            b.needs_high_value_ok,
            b.high_value_threshold_inr,
          ),
          cart: view,
          untrusted: true as const,
          untrusted_fields: ['cart.items[].name'],
        } satisfies PreviewOut,
      };
    },
    { pool: deps.pool },
  );
  if (done.blocked) {
    const b = done.blocked;
    throw new McpToolError('BLOCKED_BY_CAP', b.message, {
      suggestion:
        'Remove items (add_to_cart with mode "remove") or choose cheaper dishes, then call preview_order again. No confirmation flag can raise this limit.',
      details: {
        total_inr: b.total_inr,
        effective_cap_inr: b.effective_cap_inr,
        cap_source: b.cap_source,
        over_by_inr: b.over_by_inr,
      },
    });
  }
  return done.out;
}

function nextStep(
  total: number,
  overBudget: boolean,
  overBy: number | null,
  highValue: boolean,
  threshold: number,
): string {
  const inr = `₹${total}`;
  let s = `Show the user the items, the ${inr} total, the delivery time, the delivery address, the allergies and diet applied and the known allergens in the cart, and wait for their explicit yes. Then call place_order with this confirmation_id`;
  const flags: string[] = [];
  if (overBudget)
    flags.push(
      overBy === null
        ? `confirm_over_budget=true (this order's cap is above their profile budget; only after they confirm the ${inr} total)`
        : `confirm_over_budget=true (the total is ₹${overBy} above their profile budget; tell them that amount, and only after they confirm the ${inr} total)`,
    );
  if (highValue)
    flags.push(
      `confirm_high_value=true (the total is above ₹${threshold}; only after they confirm the ${inr} total)`,
    );
  if (flags.length) s += ` and ${flags.join(' and ')}`;
  return `${s}. Do not call place_order before the user has agreed. The confirmation_id is single-use and expires; if the cart changes, call preview_order again.`;
}

/** Thrown inside the placement transaction when the preview no longer matches reality. Rolls back, then supersedes. */
class StaleSignal extends Error {
  constructor(
    readonly previewId: string,
    readonly reason: string,
  ) {
    super('stale');
  }
}

interface PreviewRow {
  id: string;
  cart_id: string;
  cart_version: number;
  fingerprint: Buffer;
  status: 'ACTIVE' | 'CONSUMED' | 'SUPERSEDED' | 'EXPIRED';
  past_expiry: boolean;
  total_inr: number;
  profile_budget_inr: number | null;
  needs_over_budget_ok: boolean;
  needs_high_value_ok: boolean;
}
/** clock_timestamp(), not now() (the transaction's start): the call may have waited for the cart lock past the expiry. */
const PREVIEW_COLS = `id, cart_id, cart_version, fingerprint, status, expires_at <= clock_timestamp() AS past_expiry, total_inr,
  profile_budget_inr, needs_over_budget_ok, needs_high_value_ok`;

/** Why a preview that is not ACTIVE-and-live cannot be placed. */
function notPlaceable(
  p: Pick<PreviewRow, 'status' | 'past_expiry'>,
  ttlSeconds: number,
): McpToolError {
  if (p.status === 'SUPERSEDED')
    return new McpToolError(
      'PREVIEW_SUPERSEDED',
      'This confirmation_id was replaced by a newer preview or invalidated by a cart change.',
      {
        suggestion:
          'Call preview_order again, show the user the new total, and use the new confirmation_id.',
      },
    );
  return new McpToolError(
    'PREVIEW_EXPIRED',
    `This confirmation_id expired (previews last ${Math.round(ttlSeconds / 60)} minutes).`,
    {
      suggestion:
        'Call preview_order again, show the user the new total, and use the new confirmation_id.',
    },
  );
}

async function orderOut(
  tx: Tx,
  deps: OrderDeps,
  orderId: string,
  replay: boolean,
): Promise<PlaceOut> {
  const o = (
    await tx.query<{
      id: string;
      restaurant_id: string;
      total_inr: number;
      eta_minutes: number;
      eta_basis: { prep_minutes: number };
      delivery_address: string | null;
      placed_at: Date;
      placed_ms: number;
      cancelled_ms: number | null;
      now_ms: number;
    }>(
      `SELECT id, restaurant_id, total_inr, eta_minutes, eta_basis, delivery_address, placed_at,
              (extract(epoch from placed_at) * 1000)::float8 AS placed_ms,
              (extract(epoch from cancelled_at) * 1000)::float8 AS cancelled_ms,
              (extract(epoch from now()) * 1000)::float8 AS now_ms
         FROM orders WHERE id = $1`,
      [orderId],
    )
  ).rows[0]!;
  return {
    order_id: o.id,
    status: orderStatus({
      placed_at_ms: o.placed_ms,
      now_ms: Math.max(o.now_ms, o.placed_ms),
      eta_minutes: o.eta_minutes,
      prep_minutes: o.eta_basis.prep_minutes,
      cancelled_at_ms: o.cancelled_ms,
      sim_speedup: deps.simSpeedup,
    }),
    total_inr: o.total_inr,
    eta_minutes: o.eta_minutes,
    idempotent_replay: replay,
    restaurant_id: o.restaurant_id,
    delivery_address: o.delivery_address,
    placed_at: iso(o.placed_at),
  };
}

/**
 * A used confirmation id: its original order until the id expires, then a refusal that names that order. Never a second order.
 * clock_timestamp(), not now(): the call may have waited for the cart lock past the expiry.
 */
async function replayOrder(tx: Tx, deps: OrderDeps, previewId: string): Promise<PlaceOut> {
  const o = (
    await tx.query<{ id: string; past_expiry: boolean }>(
      `SELECT o.id, p.expires_at <= clock_timestamp() AS past_expiry
         FROM orders o JOIN order_previews p ON p.id = o.preview_id WHERE p.id = $1`,
      [previewId],
    )
  ).rows[0];
  if (!o) throw new Error('consumed preview without an order'); // INTERNAL: never fabricate
  if (o.past_expiry)
    throw new McpToolError(
      'PREVIEW_EXPIRED',
      `This confirmation_id has expired. It was already used to place order ${o.id}: that order exists and was not placed again.`,
      {
        suggestion: `Call track_order with order_id ${o.id} to see its current status.`,
        details: { order_id: o.id },
      },
    );
  return orderOut(tx, deps, o.id, true);
}

export async function placeOrder(
  deps: OrderDeps,
  userId: string,
  input: PlaceIn,
  restrictions = NO_RESTRICTIONS,
): Promise<PlaceOut> {
  // 1. non-locking lookup by (hash, user): unknown, foreign and garbage ids are the same NOT_FOUND
  const found = (
    await deps.pool.query<{ id: string; cart_id: string }>(
      'SELECT id, cart_id FROM order_previews WHERE token_hash = $1 AND user_id = $2',
      [sha(input.confirmation_id), userId],
    )
  ).rows[0];
  if (!found) throw notFound();

  try {
    return await withTx(
      async (tx) => {
        // 2. lock the cart (cart -> preview -> order), then re-read the preview under that lock
        const cart = (
          await tx.query<CartRow & { status: string }>(
            `SELECT id, status, restaurant_id, version, order_cap_inr FROM carts WHERE id = $1 AND user_id = $2 FOR UPDATE`,
            [found.cart_id, userId],
          )
        ).rows[0];
        const pv = (
          await tx.query<PreviewRow>(
            `SELECT ${PREVIEW_COLS} FROM order_previews WHERE id = $1 AND user_id = $2`,
            [found.id, userId],
          )
        ).rows[0];
        if (!cart || !pv) throw notFound();

        // 3. replay: a consumed preview answers with its original order until it expires
        if (pv.status === 'CONSUMED') return replayOrder(tx, deps, pv.id);
        if (pv.status !== 'ACTIVE' || pv.past_expiry)
          throw notPlaceable(pv, deps.previewTtlSeconds);

        // 4. CAS: consume it, once, only if still ACTIVE and unexpired on the DB clock
        const cas = await tx.query(
          `UPDATE order_previews SET status = 'CONSUMED', consumed_at = now()
            WHERE id = $1 AND user_id = $2 AND status = 'ACTIVE' AND expires_at > clock_timestamp() RETURNING id`,
          [pv.id, userId],
        );
        if (cas.rowCount === 0) {
          const again = (
            await tx.query<PreviewRow>(
              `SELECT ${PREVIEW_COLS} FROM order_previews WHERE id = $1 AND user_id = $2`,
              [pv.id, userId],
            )
          ).rows[0]!;
          if (again.status === 'CONSUMED') return replayOrder(tx, deps, pv.id);
          throw notPlaceable(again, deps.previewTtlSeconds);
        }

        // 5. is it still what the user was shown? version first, then the full fingerprint from live rows
        if (cart.status !== 'OPEN') throw new StaleSignal(pv.id, 'cart_not_open');
        if (cart.version !== pv.cart_version) throw new StaleSignal(pv.id, 'cart_version');
        const st = await evaluateCart(tx, deps, userId, cart, restrictions, true);
        // no fingerprint means the ETA or the budget no longer resolves: stale. `!st.eta.ok` also narrows the type, so the
        // order below can only ever store the ETA that was computed (a non-null fingerprint implies it)
        if (!st.fingerprint || !st.eta.ok) throw new StaleSignal(pv.id, 'state');
        const same =
          st.fingerprint.length === pv.fingerprint.length &&
          timingSafeEqual(st.fingerprint, pv.fingerprint);
        if (!same) throw new StaleSignal(pv.id, 'fingerprint');

        // 6. revalidate policy with the CURRENT profile (an allergen change is not a fingerprint change, A20)
        if (st.blocked.length) throw blockedCartError(st.blocked);
        if (!st.budget.ok) throw new StaleSignal(pv.id, 'budget'); // unreachable when the fingerprint matched; fail closed

        // 7. confirmation flags must match exactly what the preview asked for
        const conf = checkConfirmations(
          {
            total_inr: pv.total_inr,
            needs_over_budget_ok: pv.needs_over_budget_ok,
            needs_high_value_ok: pv.needs_high_value_ok,
            profile_budget_inr: pv.profile_budget_inr,
          },
          {
            confirm_over_budget: input.confirm_over_budget,
            confirm_high_value: input.confirm_high_value,
          },
        );
        if (!conf.ok)
          throw new McpToolError(conf.code, conf.message, {
            suggestion:
              conf.code === 'VALIDATION'
                ? 'Remove the confirm_* flag the preview did not ask for and call place_order again.'
                : 'The same confirmation_id stays valid until it expires; do not call preview_order again unless the cart changes.',
          });

        // the user, dish and restaurant locks may also have been waited for: expired by now means no order, all rolled back
        const late = await tx.query(
          'SELECT 1 FROM order_previews WHERE id = $1 AND expires_at <= clock_timestamp()',
          [pv.id],
        );
        if (late.rowCount)
          throw notPlaceable({ status: 'ACTIVE', past_expiry: true }, deps.previewTtlSeconds);

        // 8. write the order (preview_id UNIQUE is the backstop), its items, the cart state and the first event
        const first = st.lines[0]!;
        const order = (
          await tx.query<{ id: string; placed_at: Date }>(
            `INSERT INTO orders (user_id, restaurant_id, preview_id, total_inr, over_budget_ok, high_value_ok,
                                 delivery_address, eta_minutes, eta_basis)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb) RETURNING id, placed_at`,
            [
              userId,
              first.restaurant_id,
              pv.id,
              st.total,
              input.confirm_over_budget === true,
              input.confirm_high_value === true,
              st.user.delivery_address,
              st.eta.eta_minutes,
              JSON.stringify(st.eta.eta_basis),
            ],
          )
        ).rows[0]!;
        for (const l of st.lines)
          await tx.query(
            `INSERT INTO order_items (order_id, dish_id, beneficiary_key, dish_name, unit_price_inr, qty)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [order.id, l.dish_id, l.beneficiary_key, sanitizeText(l.name).safe, l.price_inr, l.qty],
          );
        await tx.query(`UPDATE carts SET status = 'ORDERED' WHERE id = $1`, [cart.id]);
        await tx.query(
          `INSERT INTO order_events (order_id, status, at) VALUES ($1, 'PLACED', $2)`,
          [order.id, order.placed_at],
        );
        for (const [kind, used] of [
          ['over_budget_ok', input.confirm_over_budget === true],
          ['high_value_ok', input.confirm_high_value === true],
        ] as const)
          if (used)
            await tx.query(
              `INSERT INTO audit_log (user_id, kind, detail) VALUES ($1, $2, $3::jsonb)`,
              [
                userId,
                kind,
                JSON.stringify({ order_id: order.id, preview_id: pv.id, total_inr: st.total }),
              ],
            );
        return orderOut(tx, deps, order.id, false);
      },
      { pool: deps.pool },
    );
  } catch (e) {
    if (!(e instanceof StaleSignal)) throw e;
    // the transaction rolled back (the preview is ACTIVE again); now retire it in its own short transaction
    try {
      await withTx(
        async (tx) => {
          const r = await tx.query(
            `UPDATE order_previews SET status = 'SUPERSEDED' WHERE id = $1 AND user_id = $2 AND status = 'ACTIVE' RETURNING id`,
            [e.previewId, userId],
          );
          if (r.rowCount)
            await tx.query(
              `INSERT INTO audit_log (user_id, kind, detail) VALUES ($1, 'preview_superseded', $2::jsonb)`,
              [userId, JSON.stringify({ preview_id: e.previewId, reason: e.reason })],
            );
        },
        { pool: deps.pool },
      );
    } catch {
      /* the cart version or fingerprint no longer match, so this id can never be placed anyway */
    }
    throw new McpToolError(
      'CART_STALE',
      'The cart, prices, restaurant availability or delivery details changed after this preview, so it was cancelled.',
      {
        suggestion:
          'Call preview_order again, show the user the new total, and use the new confirmation_id.',
      },
    );
  }
}
