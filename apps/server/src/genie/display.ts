/**
 * What the browser may see of a stored conversation. Pure: stored rows in, display rows out.
 * Raw confirmation ids live only inside tool-result rows (for the model); they are never copied here.
 */
import { isCardRow, type StoredMessage } from '@twiggy/db';

export type DisplayRow =
  | { role: 'user'; text: string }
  | { role: 'assistant'; text: string }
  | { role: 'tools'; tools: { tool: string; ok: boolean }[] }
  | { role: 'card'; card: Record<string, unknown> };

export const APPROVE_CLICK_TEXT = '[Approve]';

interface ToolPart {
  type?: string;
  toolCallId?: string;
  toolName?: string;
  output?: { type?: string; value?: Record<string, unknown> | null };
}
/** Worked = a JSON result that is not an error; an order counts as placed only if the result names it. */
const worked = (p: ToolPart): boolean =>
  p.output?.type === 'json' &&
  !!p.output.value &&
  !('error' in p.output.value) &&
  (p.toolName !== 'place_order' || typeof p.output.value.order_id === 'string');

export function toDisplay(rows: StoredMessage[]): DisplayRow[] {
  const out: DisplayRow[] = [];
  for (const [i, m] of rows.entries()) {
    if (isCardRow(m.content)) {
      const card = { ...(m.content as Record<string, unknown>) };
      delete card.genie;
      out.push({ role: 'card', card });
    } else if (m.role === 'user') {
      // a click in the cart panel is stored as a text part: the server wrote it, with a dish name in it
      const t =
        typeof m.content === 'string'
          ? m.content
          : ((m.content as { text?: string }[])[0]?.text ?? '');
      out.push({
        role: 'user',
        text: t === APPROVE_CLICK_TEXT ? 'Approved the order preview.' : t,
      });
    } else if (m.role === 'assistant' && typeof m.content === 'string') {
      out.push({ role: 'assistant', text: m.content }); // the server's own words, such as the limit question
    } else if (m.role === 'assistant' && Array.isArray(m.content)) {
      const parts = m.content as (ToolPart & { text?: string })[];
      // only the results that follow this message: a provider may use the same call id again in another step
      const next = rows.findIndex((r, j) => j > i && r.role !== 'tool');
      const good = new Set(
        rows
          .slice(i + 1, next < 0 ? undefined : next)
          .flatMap((r) => (Array.isArray(r.content) ? (r.content as ToolPart[]) : []))
          .filter((p) => p.type === 'tool-result' && worked(p))
          .map((p) => p.toolCallId),
      );
      const tools = parts
        .filter((p) => p.type === 'tool-call' && p.toolName)
        .map((p) => ({ tool: p.toolName!, ok: good.has(p.toolCallId) }));
      if (tools.length) out.push({ role: 'tools', tools });
      const text = parts
        .filter((p) => p.type === 'text')
        .map((p) => p.text ?? '')
        .join('')
        .trim();
      if (text) out.push({ role: 'assistant', text });
    }
  }
  return out;
}

const pick = (o: Record<string, unknown>, keys: string[]) =>
  Object.fromEntries(keys.filter((k) => k in o).map((k) => [k, o[k]]));
const dishKeys = [
  'dish_id',
  'name',
  'price_inr',
  'veg_type',
  'spice_level',
  'rating',
  'eligible',
  'blocked_reasons',
  'eta_minutes',
];
const restaurantKeys = [
  'restaurant_id',
  'name',
  'city',
  'cuisines',
  'rating',
  'is_open',
  'eligible',
  'blocked_reasons',
  'eta_minutes',
];

/**
 * A projection of search_restaurants / get_menu results for the result cards: ids, names, prices, eligibility and the
 * server's own reasons. Descriptions are left out (catalogue text is untrusted and not needed to choose).
 */
export function resultsOf(
  search: Record<string, unknown> | undefined,
  menu: Record<string, unknown> | undefined,
) {
  const restaurants = Array.isArray(search?.restaurants)
    ? (search!.restaurants as Record<string, unknown>[]).slice(0, 10).map((r) => ({
        ...pick(r, restaurantKeys),
        dishes: Array.isArray(r.matching_dishes)
          ? (r.matching_dishes as Record<string, unknown>[])
              .slice(0, 5)
              .map((d) => pick(d, dishKeys))
          : [],
      }))
    : null;
  const m = menu as
    { restaurant?: Record<string, unknown>; dishes?: Record<string, unknown>[] } | undefined;
  return {
    restaurants,
    menu: m?.restaurant
      ? {
          restaurant: pick(m.restaurant, restaurantKeys),
          dishes: (m.dishes ?? []).slice(0, 40).map((d) => pick(d, dishKeys)),
        }
      : null,
    hidden: typeof search?.hidden_summary === 'string' ? search.hidden_summary : null,
  };
}
