/** The only module that talks to the server. No business rules live here: it sends what the person typed and shows what the server says. */

export interface FieldIssue {
  path: string;
  message: string;
}
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** per-field validation messages, exactly as the server's 400 lists them */
    readonly issues: FieldIssue[] = [],
  ) {
    super(message);
  }
}

export interface Profile {
  id: string;
  email: string | null;
  display_name: string | null;
  diet: string;
  allergens: string[];
  city: string | null;
  delivery_address: string | null;
  budget_inr: number | null;
}
export interface CartItem {
  dish_id: string;
  beneficiary: string;
  name: string;
  quantity: number;
  line_total_inr: number;
  eligible: boolean;
  blocked_reasons: string[];
}
export interface Cart {
  items: CartItem[];
  subtotal_inr: number;
  order_cap_inr: number | null;
  effective_cap_inr: number | null;
}
export interface Dish {
  dish_id: string;
  name: string;
  price_inr: number;
  veg_type?: string;
  eta_minutes?: number;
  eligible: boolean;
  blocked_reasons: string[];
}
export interface RestaurantResult {
  restaurant_id: string;
  name: string;
  city?: string;
  eta_minutes?: number;
  eligible: boolean;
  blocked_reasons: string[];
  dishes: Dish[];
}
export interface Results {
  restaurants: RestaurantResult[] | null;
  menu: { restaurant: RestaurantResult; dishes: Dish[] } | null;
  hidden: string | null;
}
export interface PreviewCard {
  kind: 'preview';
  preview_id: string;
  total_inr: number;
  /** this order's own limit, and the one that applied (it, else the profile budget, else null). Absent on cards stored earlier. */
  order_cap_inr?: number | null;
  effective_cap_inr?: number | null;
  eta_minutes: number;
  delivery_address: string;
  items: { name: string; quantity: number; line_total_inr: number }[];
  needs_over_budget_ack: boolean;
  /** only with needs_over_budget_ack; absent on cards stored earlier */
  over_budget_by_inr?: number;
  needs_high_value_ack: boolean;
  /** the allergies and diet applied and the known allergens in the cart, in the server's words; absent on cards stored earlier */
  safety?: string;
}
export interface OrderCard {
  kind: 'order';
  order_id: string;
  status: string;
  total_inr: number;
  eta_minutes: number;
}
export interface OrderStatus {
  order_id: string;
  status: string;
  eta_minutes: number | null;
  history: { status: string; at: string }[];
}
export interface OrderSummary {
  order_id: string;
  restaurant_name: string;
  status: string;
  total_inr: number;
  eta_minutes: number;
  placed_at: string;
  items: { name: string; quantity: number; line_total_inr: number }[];
}
export interface TraceItem {
  tool: string;
  ok: boolean;
  ms?: number;
  refused?: boolean;
  error_code?: string;
}
export type Row =
  | { role: 'user'; text: string }
  | { role: 'assistant'; text: string }
  | { role: 'tools'; tools: { tool: string; ok: boolean }[] }
  | { role: 'results'; results: Results }
  | { role: 'card'; card: PreviewCard | OrderCard };
export interface ChatReply {
  conversation_id: string;
  reply: string;
  trace: TraceItem[];
  card: PreviewCard | null;
  order: OrderCard | null;
  results: Results | null;
  /** this turn added what the person stated in the chat to their profile */
  profile_saved?: boolean;
}
export interface Acting {
  conversation_id?: string;
  /** made once per message, click or cart action, and sent again by Retry: the server does not run a finished one twice */
  client_message_id?: string;
  message?: string;
  approve?: boolean;
  /** the preview card on the screen (null: none): the Approve button's own, or the newest one while the person typed */
  preview_id?: string | null;
  acknowledge?: ('over_budget' | 'high_value')[];
  /** the cart panel's buttons */
  cart?: 'clear' | { dish_id: string; beneficiary: string };
}

let csrf = '';
export const setCsrf = (t: string) => (csrf = t);

async function fail(res: Response): Promise<never> {
  const e = (await res.json().catch(() => null)) as {
    error?: { code?: string; message?: string; issues?: FieldIssue[] };
  } | null;
  throw new ApiError(
    res.status,
    e?.error?.code ?? 'ERROR',
    e?.error?.message ?? `Request failed (${res.status})`,
    Array.isArray(e?.error?.issues) ? e.error.issues : [],
  );
}

export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(method === 'GET' ? {} : { 'x-csrf-token': csrf }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!res.ok) return fail(res);
  return (await res.json()) as T;
}

/** Splits a text/event-stream buffer into complete events and the unfinished remainder. */
export function parseSse(buf: string): { events: { event: string; data: string }[]; rest: string } {
  const parts = buf.split('\n\n');
  const rest = parts.pop() ?? '';
  const events = parts.flatMap((p) => {
    const event = /^event: (.*)$/m.exec(p)?.[1];
    const data = /^data: (.*)$/m.exec(p)?.[1];
    return event && data !== undefined ? [{ event, data }] : [];
  });
  return { events, rest };
}

/** One chat turn. `onTool` fires as the server runs each tool; resolves with the final reply or throws ApiError. */
export async function chat(body: Acting, onTool: (t: TraceItem) => void): Promise<ChatReply> {
  const res = await fetch('/api/chat', {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'content-type': 'application/json',
      accept: 'text/event-stream',
      'x-csrf-token': csrf,
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) return fail(res);
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    buf += dec.decode(value, { stream: !done });
    const p = parseSse(done ? buf + '\n\n' : buf);
    buf = p.rest;
    for (const e of p.events) {
      const data = JSON.parse(e.data) as Record<string, unknown>;
      if (e.event === 'tool') onTool(data as unknown as TraceItem);
      else if (e.event === 'done') return data as unknown as ChatReply;
      else if (e.event === 'failed') {
        const err = data.error as { code?: string; message?: string } | undefined;
        throw new ApiError(
          503,
          err?.code ?? 'FAILED',
          (err?.message ?? (data.reply as string)) ||
            'The assistant could not finish. Please retry.',
        );
      }
    }
    if (done)
      throw new ApiError(
        0,
        'STREAM_ENDED',
        'The connection closed before the reply finished. Please retry.',
      );
  }
}

/** Whole rupees as the server sent them, Indian digit grouping. Display only: no amount is ever computed here. */
export const inr = (n: number) => `₹${n.toLocaleString('en-IN')}`;

/**
 * An estimate in minutes as people read it. Nothing is hidden or capped: a long estimate stays long, and from two hours up
 * the exact minutes the server sent are shown beside it.
 */
export function formatEta(min: number): string {
  const m = Math.round(min);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  const r = m % 60;
  const long = r ? `${h} h ${r} min` : `${h} h`;
  return m >= 120 ? `${long} (${m.toLocaleString('en-IN')} min)` : long;
}

/** The server's reason codes in plain words. A code this page does not know is shown as it came rather than hidden. */
const REASON: Record<string, string> = {
  RESTAURANT_CLOSED: 'Restaurant is closed',
  ALLERGEN_BLOCKED: 'Contains an allergen you avoid',
  ALLERGEN_UNVERIFIABLE: 'Cannot be confirmed free of your allergens',
  DIET_CONFLICT: 'Does not match your diet',
  CITY_UNSUPPORTED: 'Does not deliver to your city',
};
export const reasons = (codes: string[]): string => codes.map((c) => REASON[c] ?? c).join('; ');
/** The search note is written for agents ("329 dishes hidden ... (252 CITY_UNSUPPORTED, ...)"): keep its counts, drop the rest. */
export function hiddenNote(summary: string): string {
  const parts = [...summary.matchAll(/(\d+) ([A-Z_]{4,})/g)];
  return parts.length
    ? `Some dishes are not shown. ${parts.map((p) => `${reasons([p[2]!])}: ${p[1]}`).join(' · ')}`
    : summary;
}

/** Field messages by form field name, from the server's own validation issues. */
export const issuesByField = (e: unknown): Record<string, string> =>
  e instanceof ApiError ? Object.fromEntries(e.issues.map((i) => [i.path, i.message])) : {};
