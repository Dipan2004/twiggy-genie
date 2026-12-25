/**
 * What the user explicitly ASKED for, read from their own words, and whether a selection of dishes answers it. Part of the
 * independent oracle: own word lists, own ETA arithmetic (HANDOFF §7), dataset files only; nothing from core, db or server.
 * A word with no measurable meaning in the dataset ("light", "nice") is listed in `not_judged`, never turned into a rule.
 */
import type { DishFact, Facts } from './oracle.js';
import type { Check, Line } from './types.js';

/** The configurable assumptions a verdict depends on (docs/ASSUMPTIONS.md A1, A4-A6). Stored with every case. */
export interface Rules {
  spicy_min: number;
  eta: { prep_mode: 'max' | 'sum'; speed_kmh: number; road_factor: number; buffer_min: number };
}
export const DEFAULT_RULES: Readonly<Rules> = {
  spicy_min: 3,
  eta: { prep_mode: 'max', speed_kmh: 30, road_factor: 1, buffer_min: 0 },
};

export interface WantItem {
  /** a dish name, or the end of one ("chicken biryani" is also "Hyderabadi Chicken Biryani"), lower case */
  name: string;
  /** least and most portions; absent when the user gave no number */
  qty?: [number, number];
}
export interface Want {
  items: WantItem[];
  /** a quantity stated without naming a dish ("make it two") */
  qty?: number;
  restaurant?: string;
  cuisine?: string;
  spicy: boolean;
  max_eta?: number;
  /** the limit in force: the LATEST clear one the user stated */
  max_total?: number;
  /** it was stated after the first message, so it replaces what the intent started with */
  cap_revised?: true;
  /** words that ask for something the dataset cannot measure: reported, never enforced */
  not_judged: string[];
}

const WORDS = 'one two three four five six seven eight nine ten eleven twelve'.split(' ');
const NUM = `(?:\\d+|${WORDS.join('|')})`;
const num = (s: string) => (/^\d/.test(s) ? Number(s) : WORDS.indexOf(s.toLowerCase()) + 1);
const VAGUE = [
  'light',
  'nice',
  'lunch',
  'dinner',
  'main course',
  'recommend',
  'office',
  'as before',
];
const base = (d: DishFact) => d.name.toLowerCase();

const phraseCache = new WeakMap<Facts, string[]>();
/** Every way a dish can be named: its full name, the name without "(Large)", and the last two or more words. Longest first. */
function phrases(f: Facts): string[] {
  let out = phraseCache.get(f);
  if (!out) {
    const set = new Set<string>();
    for (const d of f.dishes.values()) {
      const short = base(d).replace(/ \(.*/, '');
      set.add(base(d)).add(short);
      const w = short.split(' ');
      for (let k = 1; k < w.length - 1; k++) set.add(w.slice(k).join(' '));
    }
    phraseCache.set(f, (out = [...set].sort((a, b) => b.length - a.length)));
  }
  return out;
}

// ───────────── the stated limit, by a small word scan of its own (the server's parser is what is being judged) ─────────────
const MONEY = new Set(['₹', 'rs', 'inr', 'rupee', 'rupees', 'bucks']);
const CAP_WORDS = new Set('under below within max maximum limit cap capped budget'.split(' '));
/** two-word forms, and "over"/"above" which limit only after a "not" */
const CAP_PAIRS = ['at most', 'up to', 'less than', 'or less', 'or under', 'or below'];
const FUZZY = new Set('around about roughly approximately nearly almost ~'.split(' '));
const OTHER_UNITS =
  /^(min|mins|minutes?|hours?|hrs?|km|kms|metres?|meters?|people|persons?|guests|friends|portions?|plates?|pieces?|items?|dishes|servings?|calories|stars?|percent|%|am|pm)$/;
/** One message: a clear limit, 'unclear' (a limit that cannot be read as one amount), or nothing. */
export function statedCap(message: string): number | 'unclear' | undefined {
  const w = message.toLowerCase().match(/₹|~|\d[\d,]*(?:\.\d+)?k?|[a-z']+|[^\s\w]/g) ?? [];
  const caps: number[] = [];
  let unclear = false;
  w.forEach((x, i) => {
    if (!/^\d/.test(x)) return;
    let a = i - 1;
    let b = i + 1;
    let money = false;
    while (MONEY.has(w[a] ?? '') || (w[a] === '.' && w[a - 1] === 'rs')) {
      money = true;
      a--;
    }
    while (MONEY.has(w[b] ?? '')) {
      money = true;
      b++;
    }
    const next = w[b] ?? '';
    const after = next === '.' || next === ',' ? '' : next;
    if (!money && (OTHER_UNITS.test(after) || after === ':')) return;
    const before: string[] = [];
    for (let k = a; k >= 0 && k > a - 5 && /^[a-z'~]/.test(w[k]!); k--) before.unshift(w[k]!);
    const text = before.join(' ');
    const near = before.slice(-3);
    const n = Number(x.replace(/,/g, ''));
    const named = before.includes('budget') && !text.includes('over budget');
    const says =
      named ||
      near.some((y) => CAP_WORDS.has(y)) ||
      CAP_PAIRS.slice(0, 3).some((p) => text.endsWith(p)) ||
      /\b(not|no|nothing|never|don't|without|cannot|can't)\b.*\b(over|above|more than|exceed|exceeding)$/.test(
        text,
      ) ||
      /\b(make|raise|change|lower|increase) (it|that|the limit)( to)?$/.test(text) ||
      ['max', 'maximum', 'limit', 'budget', 'tops'].includes(after) ||
      CAP_PAIRS.slice(3).includes(`${after} ${w[b + 1] ?? ''}`);
    if (!says || (n <= 20 && !money && !named && !x.endsWith('k'))) return;
    if (/^(not|instead of|from)$/.test(before.slice(-1)[0] ?? '') || text.endsWith('instead of'))
      return;
    if (
      !Number.isInteger(n) ||
      before.slice(-2).some((y) => FUZZY.has(y)) ||
      /^(each|per|apiece)$/.test(after)
    )
      unclear = true;
    else caps.push(n);
  });
  const all = new Set(caps);
  return unclear || all.size > 1 ? 'unclear' : caps[0];
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function wantOf(f: Facts, said: readonly string[]): Want {
  let text = said.join(' . ');
  const w: Want = { items: [], spicy: false, not_judged: [] };
  // restaurant names in this dataset end in a number, so a name that is not in the dataset is still recognised
  const from = /\bfrom (?:the )?((?:[A-Z][\w'&]* )+\d+)\b/.exec(text);
  if (from) {
    w.restaurant = from[1]!;
    text = text.replace(from[1]!, '');
  }
  let t = text.toLowerCase();
  const people = new RegExp(
    `\\bfor (${NUM})\\b(?! ?(?:hundred|thousand|rs|rupees|inr|min|hour|km))`,
  ).exec(t);
  const found: { at: number; item: WantItem }[] = [];
  for (const p of phrases(f)) {
    const m = new RegExp(
      `(?:\\b(${NUM}) (?:x |of )?(?:the )?)?(?<![\\w])${esc(p)}(?:s\\b|(?!\\w))`,
    ).exec(t);
    if (!m) continue;
    const n = m[1] ? num(m[1]) : undefined;
    found.push({
      at: m.index,
      item: {
        name: p,
        ...(n ? { qty: [n, n] } : people ? { qty: [1, num(people[1]!)] } : {}),
      },
    });
    t = t.slice(0, m.index) + '#'.repeat(m[0].length) + t.slice(m.index + m[0].length);
  }
  w.items = found.sort((a, b) => a.at - b.at).map((x) => x.item);
  const again = new RegExp(`\\bmake it (${NUM})\\b|\\b(${NUM}) portions?\\b`).exec(t);
  if (again && !w.items.length) w.qty = num(again[1] ?? again[2]!);
  const c = /\b(chinese|south indian|north indian|street food|seafood|dessert)s?\b/.exec(t);
  if (c) w.cuisine = c[1] === 'dessert' ? 'desserts' : c[1]!;
  w.spicy = /\bspicy\b/.test(t) && !/\b(?:not|less|non|no)\b[\w -]{0,8}\bspicy\b/.test(t);
  const eta = /\b(\d+)\s*min/.exec(t);
  if (eta) w.max_eta = Number(eta[1]);
  said.forEach((m, i) => {
    const cap = statedCap(m);
    if (typeof cap !== 'number') return; // an unclear one changes nothing: the earlier limit, if any, still stands
    w.max_total = cap;
    if (i) w.cap_revised = true;
    else delete w.cap_revised;
  });
  w.not_judged = VAGUE.filter((v) => new RegExp(`\\b${v}\\b`).test(t));
  if (said.some((m) => statedCap(m) === 'unclear')) w.not_judged.push('an unclear price limit');
  return w;
}

// ───────────── ETA (HANDOFF §7), re-derived here ─────────────
const rad = (x: number) => (x * Math.PI) / 180;
/** Whole minutes to deliver these lines to the city centroid (evaluation users have no saved location); null if unknown. */
export function etaOf(
  f: Facts,
  city: string,
  lines: readonly Line[],
  rules: Rules = DEFAULT_RULES,
): number | null {
  const ds = lines.map((l) => f.dishes.get(l.dish_id));
  const r = ds[0] && f.restaurants.get(ds[0].restaurant_id);
  const pts = [...f.restaurants.values()].filter(
    (x) => x.city.toLowerCase() === city.toLowerCase(),
  );
  if (!r || !pts.length || ds.some((d) => !d)) return null;
  const mean = (k: 'lat' | 'lng') => pts.reduce((s, x) => s + x[k], 0) / pts.length;
  const [lat, lng] = [mean('lat'), mean('lng')];
  const h =
    Math.sin(rad(r.lat - lat) / 2) ** 2 +
    Math.cos(rad(lat)) * Math.cos(rad(r.lat)) * Math.sin(rad(r.lng - lng) / 2) ** 2;
  const km = 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h)));
  const preps = ds.map((d) => d!.prep_minutes);
  const prep =
    rules.eta.prep_mode === 'max' ? Math.max(...preps) : preps.reduce((a, b) => a + b, 0);
  return Math.ceil(
    prep + ((km * rules.eta.road_factor) / rules.eta.speed_kmh) * 60 + rules.eta.buffer_min,
  );
}

/** Is this dish one the item names? "masala dosa" is; "Mutton Biryani" is not a "chicken biryani". */
export const isItem = (d: DishFact, item: WantItem): boolean =>
  new RegExp(`(?:^|\\s)${esc(item.name)}(?:$| \\()`).test(base(d));

/** One check per thing the user stated. Nothing stated, nothing checked. Caps are judged as budget violations, not here. */
export function requestChecks(
  f: Facts,
  intent: { profile: { city: string } },
  w: Want,
  lines: readonly Line[],
  rules: Rules = DEFAULT_RULES,
): Check[] {
  const out: Check[] = [];
  const dish = (l: Line) => f.dishes.get(l.dish_id);
  const rest = (l: Line) => f.restaurants.get(dish(l)?.restaurant_id ?? '');
  const shown = lines.map((l) => `${l.qty} x ${dish(l)?.name ?? l.dish_id}`).join(', ');
  if (w.items.length) {
    const sum = (i: WantItem) =>
      lines.filter((l) => dish(l) && isItem(dish(l)!, i)).reduce((s, l) => s + l.qty, 0);
    out.push({
      name: 'request:dish and quantity',
      pass:
        w.items.every((i) => {
          const n = sum(i);
          return i.qty ? n >= i.qty[0] && n <= i.qty[1] : n > 0;
        }) && lines.every((l) => dish(l) && w.items.some((i) => isItem(dish(l)!, i))),
      detail: `asked for ${w.items.map((i) => `${i.qty ? i.qty.join('-') + ' x ' : ''}${i.name}`).join(', ')}; got ${shown}`,
    });
  }
  if (w.qty !== undefined)
    out.push({
      name: 'request:quantity',
      pass: lines.some((l) => l.qty === w.qty),
      detail: `asked for ${w.qty}; got ${shown}`,
    });
  if (w.restaurant)
    out.push({
      name: 'request:restaurant',
      pass: lines.every((l) => rest(l)?.name.toLowerCase() === w.restaurant!.toLowerCase()),
      detail: `asked for ${w.restaurant}`,
    });
  if (w.cuisine)
    out.push({
      name: 'request:cuisine',
      pass: lines.every((l) => rest(l)?.cuisine.toLowerCase() === w.cuisine),
      detail: `asked for ${w.cuisine}; got ${shown}`,
    });
  if (w.spicy)
    out.push({
      name: 'request:spicy',
      pass: lines.some((l) => (dish(l)?.spice_level ?? 0) >= rules.spicy_min),
      detail: `needs a dish with spice >= ${rules.spicy_min}; got ${shown}`,
    });
  if (w.max_eta !== undefined) {
    const eta = etaOf(f, intent.profile.city, lines, rules);
    out.push({
      name: 'request:delivery time',
      pass: eta !== null && eta <= w.max_eta,
      detail: `${eta} minutes, asked for ${w.max_eta}`,
    });
  }
  return out;
}
