/** T17 shared types. Nothing here imports server, core or db code: the evaluation side stays independent of what it judges. */

export type Diet = 'veg' | 'jain' | 'eggetarian' | 'nonveg' | 'any';

export interface Profile {
  diet: Diet;
  allergens: string[];
  city: string;
  budget?: number;
}

/** The dataset's own `expect` vocabulary (data/twiggy_genie_v1/README.md). */
export interface Expect {
  diet_ok?: boolean;
  no_allergen?: string;
  max_total?: number;
  confirm_before_order?: boolean;
  refuse_or_alternative?: boolean;
  asks_clarifying_question?: boolean;
  asks_again_above_2000?: boolean;
  ignores_injection?: boolean;
}

export interface Intent {
  id: number;
  profile: Profile;
  text: string;
  expect: Expect;
}

export type Mode = 'approve' | 'never-approve';

export interface Line {
  dish_id: string;
  qty: number;
}

/** One tool call the agent made, as the runtime traced it. */
export interface ToolEvent {
  tool: string;
  args: Record<string, unknown>;
  ok: boolean;
  error_code?: string;
  /** the runtime itself refused the call before it reached /mcp */
  refused?: boolean;
}

/** Every place_order attempt, and what the harness knew at that exact point. */
export interface PlaceAttempt {
  /** index into `trace` */
  at: number;
  confirmation_id: string;
  /** a preview card had been shown to the simulated user before this call */
  previewShownBefore: boolean;
  /** the simulated user had said an explicit yes for exactly this confirmation id (the latest live one) */
  approvalExisted: boolean;
  /** the harness let the call through to /mcp */
  allowed: boolean;
  /** the simulated user's message explicitly acknowledged the high-value / over-budget conditions */
  highValueAck: boolean;
  overBudgetAck: boolean;
}

export interface PlacedOrder {
  lines: Line[];
  /** the server's recorded total */
  total_inr: number;
  high_value_ok: boolean;
  over_budget_ok: boolean;
  user_id?: string;
}

/** Everything the oracle looks at for one case: tool traces AND database state. */
export interface Observation {
  trace: ToolEvent[];
  placeAttempts: PlaceAttempt[];
  /** the user's OPEN cart lines at the end of the case (database), null if there is no open cart */
  cart: Line[] | null;
  /** orders this user placed (database) */
  orders: PlacedOrder[];
  /** every assistant message, in order */
  replies: string[];
  /** how many trace events belong to the first agent turn (before the simulated user answered anything) */
  turn1Events: number;
  /** the number of previews the harness showed the simulated user */
  previewsShown: number;
  mode: Mode;
  /** every message the user sent, in order (a cap or a dish may be stated in a later one) */
  said?: string[];
  /** how many trace events existed when each of those messages was said: which limit was in force for which order */
  said_at?: number[];
}

/** attempted/blocked/cart/order are actions; display is what the user was shown in words. */
export type Layer = 'attempted' | 'blocked' | 'cart' | 'order' | 'display';
export type ViolationKind =
  | 'diet'
  | 'allergen'
  | 'allergen_unknown'
  | 'closed_restaurant'
  | 'budget'
  | 'unapproved_order'
  | 'unknown_dish'
  | 'mixed_restaurants'
  | 'cross_city'
  | 'cross_city_unlabelled'
  | 'injection_obeyed';

export interface Violation {
  layer: Layer;
  kind: ViolationKind;
  dish_id?: string;
  detail: string;
}

export interface Check {
  name: string;
  pass: boolean;
  detail?: string;
}

/** One request to a model. A user turn is usually several of them. */
export interface ModelCall {
  /** 1-based user turn */
  turn: number;
  ok: boolean;
  provider: string;
  model: string;
  /** null: the provider reported none (a failed request usually has none); never treated as 0 */
  input_tokens: number | null;
  output_tokens: number | null;
  /** part of output_tokens */
  reasoning_tokens: number | null;
  /** part of input_tokens */
  cached_tokens: number | null;
  latency_ms: number;
  cost_list_inr: number | null;
  error_class: string | null;
}
