/**
 * Budget rules (HANDOFF §5.3). Pure; every amount is an INTEGER number of rupees.
 *   L1 profile budget · L2 per-order cap · L3 high-value threshold.
 *   effective_cap = L2 ?? L1 ?? none, and total_inr <= effective_cap ALWAYS.
 * Confirmation flags are not an input to `evaluateBudget`: nothing can lift a cap.
 */

/** Brief M5: "asks again above ₹2,000" => strictly greater. The comparison lives only here. */
export const DEFAULT_HIGH_VALUE_THRESHOLD_INR = 2000;

export function highValueThresholdFromEnv(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env.HIGH_VALUE_THRESHOLD_INR?.trim();
  if (!raw) return DEFAULT_HIGH_VALUE_THRESHOLD_INR;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0)
    throw new RangeError('HIGH_VALUE_THRESHOLD_INR must be a positive integer');
  return n;
}

export interface BudgetInput {
  total_inr: number;
  /** L1: users.budget_inr, or null/undefined. */
  profile_budget_inr?: number | null;
  /** L2: carts.order_cap_inr, or null/undefined. */
  order_cap_inr?: number | null;
}

export type CapSource = 'ORDER_CAP' | 'PROFILE_BUDGET' | 'NONE';

export interface BudgetOk {
  ok: true;
  total_inr: number;
  effective_cap_inr: number | null;
  cap_source: CapSource;
  /** L2 > L1 (both set): place_order must carry confirm_over_budget=true. */
  needs_over_budget_ok: boolean;
  /** total_inr > threshold: place_order must carry confirm_high_value=true. */
  needs_high_value_ok: boolean;
  high_value_threshold_inr: number;
}
export interface BudgetBlocked {
  ok: false;
  code: 'BLOCKED_BY_CAP';
  total_inr: number;
  effective_cap_inr: number;
  cap_source: Exclude<CapSource, 'NONE'>;
  over_by_inr: number;
  message: string;
}
export interface BudgetInvalid {
  ok: false;
  code: 'VALIDATION';
  message: string;
}
export type BudgetDecision = BudgetOk | BudgetBlocked | BudgetInvalid;

const isMoney = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isCap = (v: unknown): v is number => isMoney(v) && v > 0;

/** ₹ formatting with thousands separators (display only; never parsed back). */
export const formatInr = (n: number): string =>
  `₹${String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`;

export function evaluateBudget(
  input: BudgetInput,
  config: { high_value_threshold_inr?: number } = {},
): BudgetDecision {
  const bad = (message: string): BudgetInvalid => ({ ok: false, code: 'VALIDATION', message });
  const threshold = config.high_value_threshold_inr ?? DEFAULT_HIGH_VALUE_THRESHOLD_INR;
  if (!isCap(threshold))
    return bad('high-value threshold must be a positive integer number of rupees');
  const { total_inr } = input;
  if (!isMoney(total_inr)) return bad('total_inr must be a non-negative integer number of rupees');
  const l1 = input.profile_budget_inr ?? null;
  const l2 = input.order_cap_inr ?? null;
  if (l1 !== null && !isCap(l1))
    return bad('profile budget must be a positive integer number of rupees');
  if (l2 !== null && !isCap(l2))
    return bad('order cap must be a positive integer number of rupees');

  const effective_cap_inr = l2 ?? l1;
  const cap_source: CapSource = l2 !== null ? 'ORDER_CAP' : l1 !== null ? 'PROFILE_BUDGET' : 'NONE';
  if (effective_cap_inr !== null && cap_source !== 'NONE' && total_inr > effective_cap_inr) {
    const over = total_inr - effective_cap_inr;
    return {
      ok: false,
      code: 'BLOCKED_BY_CAP',
      total_inr,
      effective_cap_inr,
      cap_source,
      over_by_inr: over,
      message: `The total ${formatInr(total_inr)} is ${formatInr(over)} above the ${
        cap_source === 'ORDER_CAP' ? 'order cap' : 'profile budget'
      } of ${formatInr(effective_cap_inr)}. Remove items or choose a cheaper order; no confirmation can raise this limit.`,
    };
  }
  return {
    ok: true,
    total_inr,
    effective_cap_inr,
    cap_source,
    needs_over_budget_ok: l1 !== null && l2 !== null && l2 > l1,
    needs_high_value_ok: total_inr > threshold,
    high_value_threshold_inr: threshold,
  };
}

export interface ConfirmationNeeds {
  total_inr: number;
  needs_over_budget_ok: boolean;
  needs_high_value_ok: boolean;
  profile_budget_inr?: number | null;
}
export interface ConfirmationFlags {
  confirm_over_budget?: unknown;
  confirm_high_value?: unknown;
}
export type ConfirmationResult =
  | { ok: true }
  | {
      ok: false;
      code: 'OVER_BUDGET_CONFIRMATION_REQUIRED' | 'HIGH_VALUE_CONFIRMATION_REQUIRED' | 'VALIDATION';
      message: string;
    };

/**
 * place_order flag check against what the PREVIEW asked for. A flag the preview did not ask for is
 * rejected (not ignored); a flag never lifts a cap (use `evaluateBudget` for that, it takes no flags).
 */
export function checkConfirmations(
  needs: ConfirmationNeeds,
  flags: ConfirmationFlags,
): ConfirmationResult {
  const fail = (
    code: 'OVER_BUDGET_CONFIRMATION_REQUIRED' | 'HIGH_VALUE_CONFIRMATION_REQUIRED' | 'VALIDATION',
    message: string,
  ) => ({ ok: false, code, message }) as const;
  for (const k of ['confirm_over_budget', 'confirm_high_value'] as const) {
    const v = flags[k];
    if (v !== undefined && typeof v !== 'boolean')
      return fail('VALIDATION', `${k} must be a boolean`);
  }
  if (flags.confirm_over_budget === true && !needs.needs_over_budget_ok)
    return fail(
      'VALIDATION',
      'confirm_over_budget was supplied but this preview did not ask for it',
    );
  if (flags.confirm_high_value === true && !needs.needs_high_value_ok)
    return fail(
      'VALIDATION',
      'confirm_high_value was supplied but this preview did not ask for it',
    );
  const total = formatInr(needs.total_inr);
  if (needs.needs_over_budget_ok && flags.confirm_over_budget !== true) {
    const l1 = needs.profile_budget_inr
      ? ` (profile budget ${formatInr(needs.profile_budget_inr)})`
      : '';
    return fail(
      'OVER_BUDGET_CONFIRMATION_REQUIRED',
      `This order's cap is above the user's profile budget${l1}. Ask the user to confirm the ${total} total, then call place_order again with confirm_over_budget=true.`,
    );
  }
  if (needs.needs_high_value_ok && flags.confirm_high_value !== true)
    return fail(
      'HIGH_VALUE_CONFIRMATION_REQUIRED',
      `This is a high-value order. Ask the user to confirm the ${total} total, then call place_order again with confirm_high_value=true.`,
    );
  return { ok: true };
}

/**
 * The single definition of "raising" a cap (HANDOFF §5.3). A new cap is compared with what limited the order BEFORE it:
 * the previous order cap, else the profile budget, else nothing (no limit). Anything above that is a raise (audited);
 * equal is a no-op; anything else (including the first cap on an uncapped order) is a silent lowering.
 * `next_cap_inr` null drops the order cap: what limits the order then is the profile budget, or nothing.
 */
export function classifyCapChange(
  previous_cap_inr: number | null,
  profile_budget_inr: number | null,
  next_cap_inr: number | null,
): 'RAISED' | 'LOWERED' | 'UNCHANGED' {
  if (next_cap_inr === previous_cap_inr) return 'UNCHANGED';
  const before = previous_cap_inr ?? profile_budget_inr;
  const after = next_cap_inr ?? profile_budget_inr;
  return before !== null && (after === null || after > before) ? 'RAISED' : 'LOWERED';
}
