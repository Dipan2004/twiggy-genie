/**
 * What the HUMAN said, read from their raw message. The model's words never reach these functions.
 * An approval is a closed list (A86): every word of the message must belong to one of the phrases below. A message that asks for
 * anything else ("ok make it two", "yes and add a lassi") has a word that does not, so it is not an approval.
 */
const YES =
  '(?:order|confirm|approve) (?:it|this|that)(?: now)?|order now|' +
  "yes|yeah|yep|yup|sure|ok|okay|(?:i )?confirm|confirmed|(?:i )?approve|approved|go ahead|do it|please do(?! it)|looks good|that(?:'s| is) fine";
/** names the order itself, so it cannot be the answer to some other question */
const ORDER =
  '(?:place it|place order|(?:place|confirm|approve) (?:the|this|my) order)(?: now)?|confirm order(?: now)?';
/** ends on a digit: the comma after it separates */
const TOTAL = '(?:for )?(?:(?:₹|rs\\.?|inr) ?)?\\d+(?:,\\d+)*(?: ?(?:rupees|rs|inr)\\b)?';
/**
 * One phrase after another, longer phrases first. `(?=(...))\1` never reads a phrase a second way once it is read, so a hostile
 * message ("1,1,1,... x") takes no longer than a plain one.
 */
const PLAIN_YES = new RegExp(
  `^(?:(?=((?:and )?(?:${ORDER}|${TOTAL}|${YES}|please)(?:[ ,.!]+|$)))\\1)+$`,
);
const HAS_YES = new RegExp(`\\b(?:${YES}|${ORDER})\\b`);
const HAS_ORDER = new RegExp(`\\b(?:${ORDER})\\b`);
/**
 * "over budget is fine", "I accept this high value order": goes with a yes, and is not one. "This is over budget" is a remark,
 * unless "I accept" or "I confirm" comes first.
 */
const ACK =
  /\b(?:i (?:accept|confirm) (?:(?:it is|it's|this is) )?)?(?:(?:the|this|a) )?(?:over[ -]?budget|high[ -]?value)(?: order)?(?: is (?:fine|ok|okay))?\b/g;

/**
 * null: not an approval. 'order': it names the order. 'yes': a bare yes, with or without "over budget is fine", which only means the
 * preview when nothing else was talked about since. `total`: the previewed total, the one number an approval may repeat.
 */
export function readApproval(text: string, total?: number): 'yes' | 'order' | null {
  if (text.length > 120) return null;
  const said = text.trim().toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, ' ');
  const rest = said.replace(ACK, ',').replace(/^[ ,.!]+/, '');
  if (!PLAIN_YES.test(rest) || !HAS_YES.test(rest)) return null;
  if (![...numbersIn(rest)].every((n) => n === total)) return null;
  return HAS_ORDER.test(rest) ? 'order' : 'yes';
}
export const isApproval = (text: string, total?: number): boolean =>
  readApproval(text, total) !== null;

/** An order that needs an extra confirmation is approved for it only if the human SAYS so (A59), or ticks it on the Approve click. */
export const ACK_OVER_BUDGET = /over[\s-]*budget/i;
export const ACK_HIGH_VALUE = /high[\s-]*value/i;

/** The whole numbers a message contains ("₹1,500" -> 1500). */
export function numbersIn(text: string): Set<number> {
  return new Set((text.match(/\d[\d,]*/g) ?? []).map((s) => Number(s.replace(/,/g, ''))));
}

// ───────────── the spending limit (A73) ─────────────
export type StatedLimit =
  | { kind: 'none' }
  | { kind: 'unclear' }
  | { kind: 'clear'; inr: number }
  /** "no limit": drop the limit of this order. The profile budget stays, whatever is said here. */
  | { kind: 'lift' }
  /** "forget the budget", "unlimited": this order's limit, or the profile budget? */
  | { kind: 'lift_unsure' };
/** The server asks this itself, without the model, whenever a limit is unclear. */
export const limitQuestion =
  'What is the most you want to pay for the whole order, in rupees? For example: "under ₹300". If you want no limit for this order, say "no limit".';
/** Asked instead when the user has a profile budget and may mean that one. */
export const liftQuestion =
  'I cannot remove the budget on your profile here: it applies unless you name a limit for this order. Say "no limit" to use only your profile budget, or name the most you want to pay, for example "under ₹300".';

const MAX_QTY = 20; // a cart line holds at most 20 (A47), so a larger bare number is not a quantity
const MAX_INR = 2_147_483_647; // the column is a Postgres integer

/** one number with what is glued to it: currency before, a shorthand suffix, currency after */
const NUMBER =
  /(?<![\w.,-])(?:(₹|rs\.?|inr|\brupees?)\s{0,3})?(\d+(?:,\d+)*(?:\.\d+)?)(?:\s?(k|thousand|hundred|lakhs?)\b)?(?:\s{0,3}(₹|\/-|rupees?\b|rs\b\.?|inr\b|bucks\b))?/g;
const WORD_NUMBER =
  /\b(?:a|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty)[ -](?:hundred|thousand)\b/g;
/** what follows makes the number something other than money */
const UNIT =
  /^\s*(?:-\s*)?(?:min(?:ute)?s?|h(?:ou)?rs?|h|sec(?:ond)?s?|days?|km|kms|kilomet\w+|m|met(?:er|re)s?|miles?|people|persons?|guests?|friends?|adults?|kids|of us|portions?|plates?|pieces?|pcs|items?|dish(?:es)?|servings?|orders?|boxes|times|x|am|pm|o'?clock|%|percent|stars?|k?cal(?:orie)?s?|g|grams?|kg|ml|lit(?:er|re)s?)\b|^\s?%|^:\d/;
/** what may follow an amount of money: the end, punctuation, or a word that starts another thought. Any other word is a noun. */
const ENDS =
  /^\s*(?:$|[.,;:!?)"'\n]|(?:for|in|total|on|and|but|please|or|with|is|only|now|instead|not|by|at|to|from|if|so|then|thanks|tops|max(?:imum)?|budget|limit|cap|all|altogether|can|today|tonight|yes|ok|okay|under|incl(?:uding)?|overall)\b)/;
const PER =
  /^\s*(?:each|apiece|per\b|\/\s?(?:person|head|plate|dish)|an? (?:person|head|plate|dish|piece|portion)\b|for each)/;
const ROUGH =
  /(?:\b(?:around|about|roughly|approx(?:imately)?|approx\.|nearly|almost|close to|or so)|~)\s*$/;
const ROUGH_AFTER = /^\s*(?:or so\b|-?ish\b|approx|roughly|give or take)/;
const RANGE_BEFORE = /\bbetween\s*$/;
const RANGE_AFTER = /^\s*(?:-|–|to)\s*(?:₹|rs\.?|inr)?\s?\d/;
const RANGE_OF_MONEY = /^\s*(?:-|–|to)\s*\d[\d,]*\s?(?:₹|\/-|rupees?|rs|inr|bucks)/;
/** money words: enough on their own */
const MONEY_CUE =
  /(?:(?<!over[\s-]?)\bbudget|\blimit(?:ed)?|\bcap(?:ped)?|\bceiling)(?:'s|[\w' ₹]{0,30}\b(?:is|of|to|at|it|be))?(?: (?:now|just|only|strictly))?(?:[\s:=]*| [-–] )$|\bmax(?:imum)? (?:spend|total|price)(?: of| is)?[\s:=]*$/;
/** also used for time, distance and quantity: needs a currency, or a number that can only be money */
const CUE =
  /(?:\b(?:under|below|less than|less than or equal to|lower than|cheaper than|within|at (?:the )?most|no (?:more|higher|greater) than|max(?:imum|\.)?(?: of| is)?|up ?to|not? (?:be )?(?:over|above|more than|higher than|greater than)|(?:make|keep) (?:it|that)(?: (?:to|at))?|change (?:it|that) to|(?:raise|increase|lower|reduce|bring)(?: it| that)?(?: up| down)? to)|<=?|≤)\s*$/;
/** "over", "more than": a limit only when something before it says no */
const OVER = /\b(?:over|above|beyond|more than|exceed(?:ing)?|cross(?:ing)?)\s*$/;
const NEGATED =
  /\b(?:no|not|nothing|never|don'?t|can'?t|cannot|won'?t|shouldn'?t|mustn'?t|without)\b[\w' ]{0,30}$/;
const UNDONE =
  /\b(?:not|(?:does ?n'?t|does not|do not|don'?t|need not|needn'?t) (?:have|need) to (?:be|stay))\s+(?:under|below|within|less than)\s*$|\b(?:no|not|nothing|never|don'?t)\b[\w' ]{0,25}\b(?:lower|cheaper) than\s*$/;
const AFTER_CUE =
  /^\s*(?:max(?:imum)?|tops|at (?:the )?most|(?:or|and) (?:less|below|under|lower)|budget|limit|cap|ke (?:andar|niche|neeche)|tak|se (?:kam|zyada nahi)|is (?:my|our|the) (?:max(?:imum)?|budget|limit|cap))\b/;
/** the amount being replaced ("from 300 to 500", "not 300", "instead of 300") */
const RETRACTED = /\b(?:instead of|rather than|not|from)\s*$/;
const HAVE = /\b(?:have|got|spend|pay|afford|only|just)\s*$/;
const DROPS =
  /\b(?:no|remove|drop|forget|ignore|without|lift|cancel|raise|increase)\b[\w' ]{0,15}\b(?:limit|cap|budget)\b/;
const ANSWER =
  /^(?:(?:yes|yeah|ok|okay|sure|say)[ ,]+)?(?:₹|rs\.?|inr)?\s?(\d[\d,]*(?:\.\d+)?\s?(?:k|thousand)?)\s?(?:\/-|rupees?|rs\.?|inr)?(?:,? (?:in )?total| altogether|,? for (?:the )?(?:whole|entire) order)?(?: please)?[.! ]*$/;

/** "under 300, actually 500", "300 or 400": a bare number that competes with the limit; "flat 402" does not */
const RIVAL = /(?:\b(?:or|actually|sorry|rather|and)|\d[.,;])\s*$/;
const IF = /\bif\b[\w' ]{0,20}$/;

// "no limit": a closed list of phrasings, each a whole clause that ends in a full stop, a comma or the end, never in "?"
const START =
  '(?:^|[.,;:!]\\s*|\\b(?:and|but|with|so|just|please|now|ok|okay|yes|sure|actually|you can)\\s+)';
const LIMIT_WORD =
  '(?:(?:spending|price|money|cost|order|extra|additional|separate|other|upper)\\s+){0,2}(?:limits?|cap|maximum)';
const TAIL =
  '(?:\\s+(?:now|anymore|any more|please|thanks|at all|then|today|(?:for|on) (?:this|the|my) (?:order|cart|one)|on (?:price|spending|cost)))*\\s*(?=$|[.,;!]|and\\b|but\\b)';
const DROP =
  '(?:remove|drop|lift|cancel|delete|forget|ignore|skip)(?: about)? (?:(?:the|my|that|this|any) )?';
const LIFT = new RegExp(
  `${START}(?:there(?:'s| is) |i have |i want |set )?no ${LIMIT_WORD}${TAIL}|` +
    `\\b(?:don't|do not) (?:have|want|need|set)(?: an?| any)? ${LIMIT_WORD}${TAIL}|` +
    `\\bwithout (?:a|any) ${LIMIT_WORD}${TAIL}|${START}${DROP}${LIMIT_WORD}${TAIL}`,
);
const LIFT_UNSURE = new RegExp(
  `${START}(?:${DROP}|no )(?:profile )?budget(?: (?:limit|cap))?${TAIL}|` +
    "^(?:(?:ok|okay|yes|well)[ ,]+)?(?:it's )?(?:unlimited|any (?:amount|price)(?: is (?:fine|ok|okay))?|whatever it costs|money is no (?:object|issue)|(?:the )?price (?:doesn't|does not) matter)[.! ]*$",
);
/**
 * The text says this amount is what a dish costs: "Idli Sambar (₹286)", "at ₹286", "costs ₹286". Such an amount does not
 * compete with a limit. Closed on purpose: any other second amount still makes the limit unclear. A word that can carry the
 * user's own total ("my budget (₹500)", "keep it at ₹300") rules it out.
 */
const PRICE_IN = /([a-z][a-z'-]*)\s?[([]\s*$/;
const PRICE_IN_END = /^\s*(?:each|apiece|per (?:plate|piece|portion))?\s*[)\]]/;
const PRICE_AT = /([a-z][a-z'-]*)\s+(?:at|costs?|costing|priced(?: at)?)\s*$/;
const TOTAL_WORD =
  /^(?:budget|limit|cap|max|maximum|most|total|overall|altogether|everything|all|order|bill|spend|spending|pay|price|amount|it|this|that|keep|stay|be)$/;
/** "drop the limit of ₹300": which limit applies then is not clear */
const DROP_OF = new RegExp(`\\b${DROP}${LIMIT_WORD} (?:of|at)\\s*(?:₹|rs\\.?|inr)?\\s*\\d`);
/** "Idli Sambar ₹300 in total" is the user's own total, not a price */
const TOTAL_AFTER =
  /^\s*(?:in total|total|overall|altogether|all in|for (?:everything|all|both|the (?:whole|entire|order)))\b/;
/** the clause talks about the user's own money, so an amount in it is not a price */
const OWN_MONEY =
  /\b(?:budget|limit|cap|max|maximum|spend|spending|pay|total|overall)\b[^.,;:!?\n]*$/;
const isDishPrice = (left: string, right: string, dishes: readonly string[]): boolean => {
  if (OWN_MONEY.test(left)) return false;
  // "Idli Sambar ₹286", "2 Idli Sambar (Regular) - ₹286": the words right before it are a dish of the catalogue
  const before = left.replace(/\s*(?:[:=–—-]|\bis)?\s*$/, '').replace(/\s*\([a-z ]*\)$/, '');
  // no string is built per dish: a message can hold a thousand amounts, and the catalogue has hundreds of names
  const ends = (text: string, d: string) =>
    text.endsWith(d) && (text.length === d.length || text[text.length - d.length - 1] === ' ');
  const singular = before.replace(/s$/, '');
  if (!TOTAL_AFTER.test(right) && dishes.some((d) => ends(before, d) || ends(singular, d)))
    return true;
  const word = (PRICE_IN_END.test(right) ? PRICE_IN.exec(left) : null) ?? PRICE_AT.exec(left);
  return !!word && !TOTAL_WORD.test(word[1]!);
};

const TIMES: Record<string, number> = {
  k: 1000,
  thousand: 1000,
  hundred: 100,
  lakh: 100_000,
  lakhs: 100_000,
};
/** "1,500", "1.5k": an exact number of whole rupees, or null */
const rupees = (s: string, suffix?: string): number | null => {
  if (suffix) {
    const n = /^\d{1,6}(?:\.\d{1,5})?$/.test(s)
      ? Math.round(Number(s) * TIMES[suffix]! * 1e5) / 1e5
      : 0;
    return Number.isInteger(n) && n >= 1 && n <= MAX_INR ? n : null;
  }
  s = s.replace(/\.0+$/, '');
  if (!/^(?:\d+|\d{1,3}(?:,\d{2,3})*,\d{3})$/.test(s)) return null;
  const n = Number(s.replace(/,/g, ''));
  return n >= 1 && n <= MAX_INR ? n : null;
};

/** The whole message is an amount: "800", "₹800", "ok 800". */
const onlyAmount = (t: string): number | null => {
  const [, digits = '', suffix] =
    /^([\d.,]+)\s?([a-z]+)?$/.exec(ANSWER.exec(t.trim())?.[1]?.trim() ?? '') ?? [];
  return rupees(digits, suffix);
};

/**
 * The total spending limit a message states. Closed and cautious: a stated limit that cannot be read exactly (approximate,
 * per person, a range, two amounts) is `unclear` and the server asks; a number with no sign of being a limit is ignored,
 * and so is what a dish costs.
 * `dishes`: the lower-case dish names of the catalogue; an amount right after one of them is its price.
 * `limited`: the order already has a limit. `asked`: the server's last question was `limitQuestion`.
 * `over`: the server has just said that the cart is above the limit. Then an amount alone is the new one, unless it can be a quantity.
 */
export function parseLimit(
  message: string,
  ctx: { limited?: boolean; asked?: boolean; over?: boolean; dishes?: readonly string[] } = {},
): StatedLimit {
  const t = message.toLowerCase().replace(/[’‘]/g, "'");
  if (ctx.asked || ctx.over) {
    const n = onlyAmount(t);
    if (n && (ctx.asked || n > MAX_QTY)) return { kind: 'clear', inr: n };
  }
  const clear = new Set<number>();
  const loose = new Set<number>(); // money with no sign of being a limit; matters only next to a clear one
  let unclear = DROP_OF.test(t);
  let each = false; // a price per piece: fine next to a clear limit, unclear without one

  for (const m of t.matchAll(WORD_NUMBER)) {
    const left = t.slice(Math.max(0, m.index - 60), m.index);
    const right = t.slice(m.index + m[0].length);
    if (
      MONEY_CUE.test(left) ||
      CUE.test(left) ||
      ROUGH.test(left) ||
      /^\s*rupees/.test(right) ||
      AFTER_CUE.test(right)
    )
      unclear = true;
  }
  for (const m of t.matchAll(NUMBER)) {
    const left = t.slice(Math.max(0, m.index - 60), m.index);
    const right = t.slice(m.index + m[0].length, m.index + m[0].length + 40);
    const currency = !!(m[1] ?? m[4]);
    if (!currency && UNIT.test(right)) continue;
    const inr = rupees(m[2]!, m[3]);
    const big = !!m[3] || Number(m[2]!.replace(/,/g, '')) > MAX_QTY;
    const ends = ENDS.test(right);
    const money = currency || (big && ends);

    const undone = UNDONE.test(left);
    const over = OVER.test(left);
    const strong = MONEY_CUE.test(left) || AFTER_CUE.test(right);
    const cue =
      !undone &&
      (/\bbudget\b/.test(left) && MONEY_CUE.test(left) && ends // the only word that makes a small bare number money
        ? true
        : (currency || big) &&
          (strong || CUE.test(left) || (over && NEGATED.test(left.replace(OVER, '')))));
    const range = RANGE_BEFORE.test(left) || RANGE_AFTER.test(right);
    const rough = ROUGH.test(left) || ROUGH_AFTER.test(right);

    if (!cue && RETRACTED.test(left)) continue;
    if (undone && (currency || big)) unclear = true;
    else if (
      !cue &&
      !range &&
      !rough &&
      money &&
      inr !== null &&
      isDishPrice(left, right, ctx.dishes ?? [])
    )
      each ||= PER.test(right);
    else if (
      (range || rough || PER.test(right)) &&
      (cue || money || (big && PER.test(right)) || RANGE_OF_MONEY.test(right))
    )
      unclear = true;
    else if (cue) {
      if (inr === null) unclear = true;
      // "under 30": rupees or minutes? "max 25 rotis": a price or a count? From 100 up, with no unit, only money makes sense.
      else if (!currency && !strong && inr < 100) unclear = true;
      else clear.add(inr);
    } else if (m[3] && ends) unclear = true;
    else if (HAVE.test(left) && money) unclear = true;
    else if (over)
      unclear ||= (!!ctx.limited || IF.test(left.replace(OVER, ''))) && (currency || big);
    else if (money && ends && inr !== null && (currency || RIVAL.test(left))) loose.add(inr);
  }
  const lift = LIFT.test(t) ? 'lift' : LIFT_UNSURE.test(t) ? 'lift_unsure' : null;
  if (lift) return { kind: unclear || clear.size ? 'unclear' : lift };
  if (!clear.size && ctx.limited && DROPS.test(t)) unclear = true;
  if (unclear || clear.size > 1 || (each && !clear.size)) return { kind: 'unclear' };
  const [inr] = clear;
  if (inr === undefined) return { kind: 'none' };
  return [...loose].some((n) => n !== inr) ? { kind: 'unclear' } : { kind: 'clear', inr };
}

const ASKED =
  /\btotal\b(?! (?:number|restaurants?|dishes|options|time|calories))|(?<!\bfor )\bbill\b|\b(?:preview|summary|check-?out)\b|\bcheck out(?= *(?:now|please|pls|my (?:cart|order))?[\s.!?]*$)/;
const NOT_THIS_CART =
  /\b(?:how many|last|previous|past|earlier|yesterday)\b|\b(?:don'?t|do not|not|without|no) (?:\w+ ){0,2}(?:total|bill|preview|summary|check-? ?out)\b/;
/**
 * The person asks for the total, bill, order summary, preview or checkout. Then the server previews the cart if the model did
 * not; a wrong "yes" here shows a preview nobody asked for, and never orders. `dishes`: lower-case names, not read as a request.
 */
export const asksTotal = (text: string, dishes: readonly string[] = []): boolean => {
  let t = text.toLowerCase().replace(/[’‘]/g, "'");
  if (!ASKED.test(t)) return false;
  for (const d of dishes) if (ASKED.test(d)) t = t.replaceAll(d, ' ');
  return ASKED.test(t) && !NOT_THIS_CART.test(t);
};
/** The whole message asks to empty the cart, and nothing else. Handled without the model; any other wording goes to it. */
export const isClearCart = (text: string): boolean =>
  /^(?:please\s+)?(?:clear|empty)\s+(?:out\s+)?(?:(?:my|the)\s+)?cart(?:\s+please)?[\s.!]*$/i.test(
    text.trim(),
  );
