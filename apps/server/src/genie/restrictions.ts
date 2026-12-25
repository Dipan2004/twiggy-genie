/**
 * Allergies and diets the PERSON states in chat (T5), read from their raw messages. The model's words never reach these functions.
 * If in doubt a dish is blocked: a wrong block is said aloud and can be lifted, a missed allergy cannot. A dish somebody asks for
 * ("peanut chikki please", "a veg dosa") is no restriction, and nothing here can loosen the saved profile.
 */
import { COVERED_ALLERGENS, normalizeAllergens, normalizeDiet, type Diet } from '@twiggy/core';
import { tighten, type Restrictions } from '../auth/restrictions.js';
import { ACK_HIGH_VALUE, ACK_OVER_BUDGET, readApproval } from './intent.js';

const words = (s: string): ReadonlySet<string> => new Set(s.split(' '));
/** known to be allergens, although no dish can be checked for them */
const UNCHECKED = words(
  'sesame til mustard sarson celery lupin mollusc molluscs mollusk mollusks squid oyster oysters clam clams mussel mussels octopus sulphite sulphites sulfite sulfites',
);
const MEAT = words('meat meats non-veg nonveg non-vegetarian nonvegetarian');
const JOIN = words(', and or nor & / + plus also aur');
const SKIP = words(
  'any all the a an some my every most other of eating having to even both food foods dish dishes with containing kinds types products',
);
/** "no fish items": still about fish */
const NOUN = words(
  'dish dishes item items food foods product products stuff things thing based oil oils content whatsoever allergen allergens',
);
/** after one of these words another thought starts, so the word before it was no part of a dish's name */
const STOP = words(
  ": ( ) in at for please pls plz thanks thank so but because since as that which who when if then only just ok okay today tonight now here there it this i i'm im me my we we're he she they you your is are was be will would can can't could should do does don't find show give get want wants need needs looking look search order add make place with without no not under below within around between from near by on about too anymore ever again sir bro bhai hai instead really either anything something everything nothing things certain have has had love like prefer hungry let recommend suggest what how where why his her their our also however though although except than up max budget",
);
/** before "allergy", and no food */
const NO_FOOD = words(
  'severe serious bad mild terrible strong life-threatening skin seasonal dust pollen pet cat dog drug medicine latex known more real actual new other nasty very highly extremely deathly',
);

const tokens = (s: string): string[] => s.match(/[\p{L}\p{M}\p{N}'_-]+|[,&/:()+]/gu) ?? [];
/** the longest allergen (or "meat") at `i`, in words */
function foodAt(t: readonly string[], i: number): { text: string; n: number } | null {
  for (let n = Math.min(3, t.length - i); n > 0; n--) {
    const text = t.slice(i, i + n).join(' ');
    if (n === 1 && (UNCHECKED.has(text) || MEAT.has(text))) return { text, n };
    if (normalizeAllergens([text]).every((a) => COVERED_ALLERGENS.includes(a))) return { text, n };
  }
  return null;
}

/**
 * "nuts, eggs and milk so ..." -> the foods. `any`: after "allergic to" a food nobody knows counts too (and blocks every dish).
 * Without it, a food followed by another noun is a dish ("no egg curry"), not a restriction. `n`: the words that were read.
 */
function listAfter(t: readonly string[], any: boolean): { foods: string[]; n: number } {
  const foods: string[] = [];
  let i = t[0] === ':' ? 1 : 0;
  let read = 0;
  const ends = (j: number) => j >= t.length || JOIN.has(t[j]!) || STOP.has(t[j]!);
  for (;;) {
    while (i < t.length && SKIP.has(t[i]!)) i++;
    const first = foods.length === 0;
    const food = foodAt(t, i);
    if (food) {
      let j = i + food.n;
      while (j < t.length && NOUN.has(t[j]!)) j++;
      if (!ends(j) && !(any && first)) break;
      if (!first && /^(?:is|are)$/.test(t[j] ?? '')) break; // "no nuts, paneer is fine"
      while (!ends(j)) j++;
      foods.push(food.text);
      i = j;
    } else if (any) {
      let j = i;
      while (!ends(j) && j < i + 2) j++;
      if (j === i || (!first && !ends(j))) break;
      foods.push(t.slice(i, j).join(' '));
      while (!ends(j)) j++;
      i = j;
    } else break;
    read = i;
    if (i >= t.length || !JOIN.has(t[i]!)) break;
    while (i < t.length && JOIN.has(t[i]!)) i++;
  }
  return { foods, n: read };
}
/** "nut and dairy" before "allergy". `any`: one word nobody knows counts too. */
function listBefore(t: readonly string[], any: boolean): string[] {
  const foods: string[] = [];
  let end = t.length;
  if (t[end - 1] === 'se') end--; // "peanut se allergy"
  while (end > 0) {
    let n = 0;
    for (let size = Math.min(3, end); size > 0 && !n; size--)
      if (foodAt(t.slice(0, end), end - size)?.n === size) n = size;
    const last = t[end - 1]!;
    if (!n && any && ![STOP, SKIP, NO_FOOD, JOIN].some((s) => s.has(last))) n = 1;
    if (!n) break;
    foods.push(t.slice(end - n, end).join(' '));
    end -= n;
    if (end === 0 || !JOIN.has(t[end - 1]!)) break;
    while (end > 0 && JOIN.has(t[end - 1]!)) end--;
  }
  return foods;
}

const ALLERGIC = 'al+[ea]rg(?:ic|etic)';
const ALLERGY = 'al+[ea]rg(?:y|ies|ens?)';
const NEG =
  "(?:can'?t|cannot|can not|mustn'?t|must not|shouldn'?t|should not|don'?t|do not|doesn'?t|does not|won'?t|will not|never|not (?:allowed |supposed |able )?to|unable to)";
const EATS =
  '(?:eat(?:s|ing)?|have|take|tolerate|digest|consume|drink|handle|want|like|touch|do|contain(?:s|ing)?|include|use|add|put|need)';
const NOT_ALLERGIC = new RegExp(
  `(?:\\b(?:not|never|no longer|isnt|arent)|n't)(?: (?:actually|really|even|personally|also|at all))* (?:${ALLERGIC}|intolerant|sensitive) to\\b`,
);
/** "no nut allergy", "I don't have any allergies": at most one food in between, so "no nuts, dairy allergy" is not read this way */
const NO_ALLERGY = new RegExp(
  `(?:\\b(?:no|without|zero)|\\bnot have|\\bdon'?t have|\\bdoesn'?t have|\\bhaven'?t got)(?: (?:a|an|any|known|food|other))* (?:([\\p{L} -]{1,25}?) )?${ALLERGY}\\b(?: to\\b)?`,
  'gu',
);
/** the food may be anything */
const TO_ANY = new RegExp(
  `\\b(?:${ALLERGIC}|${ALLERGY}|intoleran(?:t|ce)|anaphylactic)(?: reactions?)? (?:to|against)\\b|\\b${ALLERGY} ?:`,
  'g',
);
/** the food must be a known one: these words are used for other things too */
const TO_KNOWN = new RegExp(
  `\\b(?:${ALLERGIC}(?! to)(?: (?:with|of|from|for))?|(?:hives|rash(?:es)?|sick|ill) (?:from|with)|${ALLERGY} (?:is|are|includes?|like|from|with|of)|(?:reactions?|reacts?|sensitive|sensitivity)(?: badly| severely)? (?:to|from|with))\\b`,
  'g',
);
const WITHOUT = new RegExp(
  `(?:\\b(?:no|zero|without|minus|avoid(?:s|ing)?|exclud(?:e|es|ing)|leave out|skip|hold|stay(?:ing)? (?:away from|off)|hates?|dislikes?|nothing with|other than|` +
    `(?:any(?:thing)?|any (?:dish|food)|everything|all) (?:but|except)|${NEG}(?: (?:\\p{L}+ly|even|ever))? ${EATS})|(?<!why )\\bnot)` +
    `(?: (?:any|the|a))?(?: (?:anything|something|foods?|dish(?:es)?|items?|stuff|things?|products?|it) (?:with|containing|having|made (?:with|of|from)|that (?:has|have|contains?)))?(?= )`,
  'gu',
);
const BEFORE_ANY = new RegExp(`\\b(?:${ALLERGY}|intoleran(?:t|ce))\\b(?! ?(?:to|against|:))`, 'g');
const BEFORE_KNOWN = new RegExp(
  `\\b(?:${ALLERGIC}(?! to)|free|(?:makes?|gives?|triggers?|causes?|kills?) (?:me|us|him|her|them|my)|(?:doesn'?t|does not|don'?t|do not) (?:suit|agree with)|(?:is|are) (?:bad|dangerous|deadly|poison|harmful) (?:for|to))\\b`,
  'g',
);
const ALLERGIC_TO_WHAT = new RegExp(
  `(?<!\\bnot |n't )\\b(?:${ALLERGIC}|(?:an|my) ${ALLERGY})\\b(?! to)`,
);
/** a question about one dish ("is this nut free?") restricts nothing; "is this safe for my nut allergy?" does */
const ABOUT_A_DISH =
  /^(?:(?:and|so|but|ok|okay|hey|hi) )*(?:is|are|does|do|has|will)(?:n't)? (?:this|that|it|these|those|the)\b[^,]*$|^(?:this|that|it)(?:'s| is)\b[^,]*free ?\?$/;

const D =
  '(?:(?:non[- ]?veg(?:etarian)?|vegetarian|veggie|veg|vegan|plant[- ]based|eggetarian|jain)s?)';
/** not the first half of a dish's name ("I only want veg biryani") */
const ENDS =
  '(?= ?(?:$|[,&/:()+?])| (?:and|or|so|but|by|please|thanks|person|people|family|friends?|guy|diet|foods?|meals?|dish(?:es)?|options?|items?|restaurants?|only|too|also|as|because|since|for|in|at|with|who|i|we|he|she|they|find|show|give|get|can|want|need|now|today|tonight|always|is|are|under|below)\\b)';
const DIET = [
  `\\b(?:i am|i'm|im|we are|we're|(?:he|she|they)(?:'s|'re| is| are)|(?:my|our) \\p{L}+(?: \\p{L}+)? (?:is|are)|(?:who|that|us|one|person|people|someone|everyone|guests?|friends?|kids?) (?:is|are)|who's|for an?)` +
    `(?: (?:a|an|also|both|all|strictly|strict|pure|purely|actually|mostly|basically|currently|now))* (${D})${ENDS}`,
  `(?<!n't |not )\\b(?:(?:eats?|follow(?: an?)?)(?: only)?|only(?: (?:have|want|order))?) (${D})${ENDS}`,
  `\\b(?:pure|purely|strictly|strict) (${D})\\b`,
  `\\b(${D})(?: (?:foods?|meals?|dish(?:es)?|items?|options?|stuff))? only\\b`,
  `\\b(${D}) diet\\b`,
  `\\bdiet(?: is|:)? (${D})\\b`,
  `\\b(${D}) (?:foods?|meals?|options?|restaurants?)\\b`,
  `\\b(jain|vegan|plant[- ]based) (?:dish(?:es)?|thali|version|style)\\b`,
  `^(?:(?:yes|yeah|ok|okay)[, ]+)?(${D})(?: please)?$`,
  // "I'm not vegetarian but my wife is"
  `\\bnot (?:a |an )?(${D}) ?,? but .{0,30}\\b(?:is|are|am)$`,
].map((s) => new RegExp(s, 'gu'));

const plain = (s: string): string =>
  s
    .normalize('NFC')
    .toLowerCase()
    .replace(/[’‘`]/g, "'")
    .replace(/[-–—](?=free\b|al+[ea]rg|intoleran)/g, ' ')
    .replace(/(allergies|allergy) [-–—] /g, '$1: ')
    .replace(/\bno-(?=\p{L})/gu, 'no ')
    .replace(/\s[-–—]\s|[–—"*]/g, ', ')
    .replace(/\bnon veg/g, 'non-veg')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ (?=[,?:])/g, '');

const dietOf = (word: string): Restrictions => {
  const w = word.replace(/s$/, '').replace(/ /g, '-');
  if (/^vegan|^plant/.test(w)) return { diet: 'veg', allergens: ['dairy', 'egg'] };
  return { allergens: [], diet: /^non/.test(w) ? 'nonveg' : (normalizeDiet(w) ?? 'veg') };
};
const foodsOf = (foods: readonly string[]): Restrictions => {
  const out: Restrictions = { allergens: normalizeAllergens(foods.filter((f) => !MEAT.has(f))) };
  const meat = foods.filter((f) => MEAT.has(f));
  if (meat.length) out.diet = meat.some((f) => f.startsWith('non')) ? 'veg' : 'eggetarian';
  return out;
};
const NONE: { allergens: string[]; diet: Diet } = { allergens: [], diet: 'any' };
const MAX_UNKNOWN = 10; // one is enough to block every dish

/** `any` and `nonveg` restrict nothing. */
const clean = ({ allergens, diet }: Restrictions): Restrictions =>
  diet && diet !== 'any' && diet !== 'nonveg' ? { allergens, diet } : { allergens };

/**
 * Takes out what is said NOT to be an allergy, so that the rest can be read without it. "I'm not allergic to eggs but to nuts"
 * and "no allergies except nuts" keep the nuts; in "I'm not allergic to eggs but my son is" the eggs count.
 */
function withoutDenials(s: string, denied: string[], add: (r: Restrictions) => void): string {
  let from = 0;
  for (;;) {
    const m = NOT_ALLERGIC.exec(s);
    NO_ALLERGY.lastIndex = from;
    const hit = m ?? NO_ALLERGY.exec(s);
    if (!hit) return s;
    const middle = !m && hit[1] ? tokens(hit[1]) : [];
    if (middle.length && listAfter(middle, false).n !== middle.length) {
      from = hit.index + 1; // "no nuts because of my allergy": the "no" is about the nuts
      continue;
    }
    const rest = tokens(s.slice(hit.index + hit[0].length));
    const list = hit[0].endsWith(' to') ? listAfter(rest, true) : { foods: [], n: 0 };
    const foods = [...list.foods, ...(middle.length ? [hit[1]!] : [])];
    let tail = rest.slice(list.n).join(' ').replace(/^, /, '');
    if (
      /^(?:but .{0,30}|(?:and )?(?:i|he|she|they|we|(?:my|our) [^ ]+)) (?:is|are|am|does|do)$/.test(
        tail,
      )
    ) {
      add(foodsOf(foods));
      tail = '';
    } else denied.push(...normalizeAllergens(foods));
    tail = m
      ? tail.replace(/^but (?:(?:only|also|just|am|i'm|i am|is|allergic) )*to /, 'allergic to ')
      : tail
          .replace(/^(?:except|other than|apart from|besides)(?: for| to)? /, 'allergic to ')
          .replace(/^but (?:only )?/, 'allergy is ');
    s = `${s.slice(0, hit.index)}, ${tail}`;
    from = 0;
  }
}

/** What one message states. `denied`: "I'm not allergic to eggs", which lifts nothing by itself. */
export function readRestrictions(message: string): Restrictions & { denied: string[] } {
  let all = NONE;
  const denied: string[] = [];
  const add = (r: Restrictions) => void (all = tighten(all, r));
  for (const sentence of plain(message).split(/(?<=[.;!?])(?=\s|$)|\n/)) {
    const said = sentence.trim();
    const s = withoutDenials(said.replace(/[.;!?]+$/, ''), denied, add)
      .replace(/\b(?:live|do|go|survive) without\b/g, ',')
      .replace(/\b(?:no need|don'?t (?:need|have)) to (?:avoid|exclude)\b/g, ',');
    const after = (m: RegExpMatchArray) => tokens(s.slice(m.index! + m[0].length));
    const left = (m: RegExpMatchArray) => tokens(s.slice(0, m.index));
    for (const m of s.matchAll(TO_ANY)) add(foodsOf(listAfter(after(m), true).foods));
    for (const m of s.matchAll(TO_KNOWN)) add(foodsOf(listAfter(after(m), false).foods));
    for (const m of s.matchAll(BEFORE_ANY)) add(foodsOf(listBefore(left(m), true)));
    if (/\bco?eliac\b/.test(s)) add({ allergens: ['gluten'] });
    const aboutADish = ABOUT_A_DISH.test(said);
    for (const m of s.matchAll(BEFORE_KNOWN))
      if (!aboutADish || m[0] !== 'free') add(foodsOf(listBefore(left(m), false)));
    if (aboutADish) continue;
    for (const m of s.matchAll(WITHOUT)) add(foodsOf(listAfter(after(m), false).foods));
    if (/\begg-?less\b/.test(s)) add({ allergens: ['egg'] });
    for (const re of DIET) for (const m of s.matchAll(re)) add(dietOf(m[1]!));
  }
  // "does it have nuts? I'm allergic": to what is not said, so to every allergen the message names
  const text = plain(message);
  if (!all.allergens.length && !denied.length && ALLERGIC_TO_WHAT.test(text)) {
    const t = tokens(text);
    add(foodsOf(t.flatMap((_, i) => foodAt(t, i)?.text ?? [])));
  }
  const known = all.allergens.filter((a) => COVERED_ALLERGENS.includes(a));
  const unknown = all.allergens.filter((a) => !COVERED_ALLERGENS.includes(a));
  return { ...clean({ ...all, allergens: [...known, ...unknown.slice(0, MAX_UNKNOWN)] }), denied };
}

const REMOVE =
  /^(?:(?:please|ok|okay|yes|no|sorry)[ ,]+)*(?:remove|undo|drop|lift|clear|forget|cancel) (?:(?:the|my|all|this|that|these|those|of) )*(.{0,60}?) ?restrictions?(?: please)?[.! ]*$/;
const IS_DIET = new RegExp(`^(?:diet|dietary|${D})$`);
/**
 * The one way out: the whole message asks to remove a restriction by name ("remove the peanut restriction"), or all of them
 * ("remove the chat restrictions"). Null when it names nothing that this chat restricts. The profile is never touched.
 */
export function withoutRemoved(text: string, r: Restrictions): Restrictions | null {
  const m = REMOVE.exec(plain(text).trim());
  if (!m) return null;
  let { allergens, diet } = r;
  for (const item of m[1]!.split(/ ?, ?| and | or | & /)) {
    const name = item.replace(/ (?:allerg(?:y|en|ies)|diet)$/, '');
    const everything = name === '' || name === 'chat';
    if (everything || IS_DIET.test(name)) diet = undefined;
    const gone = normalizeAllergens([name]);
    allergens =
      everything || /^allerg/.test(name) ? [] : allergens.filter((a) => !gone.includes(a));
  }
  if (allergens.length === r.allergens.length && diet === r.diet) return null;
  return diet ? { allergens, diet } : { allergens };
}

/** Everything the person's messages state, in order, less what they removed again. */
export function restrictionsIn(texts: readonly string[]): Restrictions {
  let r: Restrictions = { allergens: [] };
  for (const t of texts)
    r = withoutRemoved(t, r) ?? clean(tighten({ ...NONE, ...r }, readRestrictions(t)));
  return r;
}

/** What `r` adds to the profile, or null if the profile already covers it. */
export function beyond(
  profile: { allergens: string[]; diet: Diet },
  r: Restrictions,
): Restrictions | null {
  const t = tighten(profile, r);
  const allergens = t.allergens.filter((a) => !profile.allergens.includes(a));
  if (t.diet !== profile.diet) return { allergens, diet: t.diet };
  return allergens.length ? { allergens } : null;
}

// ───────────── what the server says about it: the model can neither say it nor leave it out ─────────────
const DIET_NAME: Record<Diet, string> = {
  any: '',
  nonveg: '',
  eggetarian: 'only vegetarian or egg dishes',
  veg: 'only vegetarian dishes',
  jain: 'only Jain dishes',
};
export function describe(r: Restrictions): string {
  const names = (as: string[]) => as.map((a) => a.replace(/_/g, ' ')).join(', ');
  const known = r.allergens.filter((a) => COVERED_ALLERGENS.includes(a));
  const unknown = r.allergens.filter((a) => !COVERED_ALLERGENS.includes(a));
  return [
    r.diet && DIET_NAME[r.diet],
    known.length && `nothing with ${names(known)}`,
    unknown.length &&
      `nothing with ${names(unknown)}, which I cannot check, so every dish is blocked`,
  ]
    .filter(Boolean)
    .join('; ');
}
export const appliedText = (r: Restrictions): string => `From now on in this chat: ${describe(r)}.`;
const ASK_TO_SAVE =
  'New chats and other apps connected to your account are not covered until it is on your profile. Shall I save it to your profile? Say "save it" or "don\'t save". If I got it wrong, say "remove the chat restrictions".';
export const saveQuestion = (r: Restrictions): string => `${appliedText(r)} ${ASK_TO_SAVE}`;
/** A plain yes, when it could mean the profile or the order: it means neither. */
export const whichQuestion =
  'Is that yes for your profile or for the order? Say "save it" to save it to your profile, or "place the order" to order.';
export const isSaveQuestion = (text: string): boolean =>
  text.endsWith(ASK_TO_SAVE) || text === whichQuestion;

const SAVE =
  /^(?:(?:yes|yeah|yep|yup|sure|ok|okay|please)[ ,.!]+)*save (?:(?:it|this|that|them|these|both|all)(?: (?:to|in|on) (?:my |the )?profile)?|(?:to|in|on) (?:my |the )?profile)(?:[ ,]+please)?[.! ]*$/;
const NO =
  /^(?:no|nope|nah|no,? thanks|no,? thank you|not now|(?:no[ ,.]+)?(?:don'?t|do not)(?: save(?: (?:it|this|that))?)?(?: (?:to|in|on) (?:my |the )?profile)?)(?:[ ,]+please)?[.! ]*$/;
/**
 * The answer to the save question. 'save' and 'dont' name it; 'yes' and 'no' are bare, so they count only right after the
 * question. A yes that speaks of an order's total or limits is about the order.
 */
export function readSaveAnswer(text: string): 'save' | 'dont' | 'yes' | 'no' | null {
  const t = plain(text).trim();
  if (SAVE.test(t)) return 'save';
  if (NO.test(t)) return /\bsave\b/.test(t) ? 'dont' : 'no';
  const order = ACK_OVER_BUDGET.test(t) || ACK_HIGH_VALUE.test(t);
  return !order && readApproval(t) === 'yes' ? 'yes' : null;
}
