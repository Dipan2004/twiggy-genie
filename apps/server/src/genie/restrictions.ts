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
const MEAT = words(
  'beef pork ham bacon maas gosht meat meats non-veg nonveg non-vegetarian nonvegetarian',
);
const JOIN = words(', and or nor & / + plus also aur');
const SKIP = words(
  'any all the a an some my every most other of eating having to even both food foods dish dishes with containing kinds types products',
);
/** "no fish items": still about fish */
const NOUN = words(
  'dish dishes item items food foods product products stuff things thing based oil oils content whatsoever allergen allergens seed seeds one ones',
);
/** after one of these words another thought starts, so the word before it was no part of a dish's name */
const STOP = words(
  "wala wali wale : ( ) in at for please pls plz thanks thank so but because since as that which who when if then only just ok okay today tonight now here there it this i i'm im me my we we're he she they you your is are was be will would can can't could should do does don't find show give get want wants need needs looking look search order add make place with without no not ka ke ki under below within around between from near by on about too anymore ever again sir bro bhai hai instead really either anything something everything nothing things certain have has had love like prefer hungry let recommend suggest what how where why his her their our also however though although except than up max budget send bring deliver pack serve tell check keep call pick choose hurry remember come ring reach knock wait away out off mujhe mujhko humko hamko usko unko bhejna bhejo dalna dalo dena karna khane khata khati mein bilkul kabhi hota hoti jaldi dhyan se ko yaar yar na ji",
);
/** before "allergy", and no food */
const NO_FOOD = words(
  'severe serious bad mild terrible strong life-threatening skin seasonal dust pollen pet cat dog drug medicine latex known more real actual new other nasty very highly extremely deathly',
);

const tokens = (s: string): string[] =>
  (s.match(/[\p{L}\p{M}\p{N}'_-]+|[,&/:()+]/gu) ?? []).map((w) =>
    w.replace(/(?<=.)['_]+$|^['_]+(?=.)/g, ''),
  );
/** asked thousands of times for one long message; emptied when full */
const seen = new Map<string, boolean>();
function isAllergen(text: string): boolean {
  let yes = seen.get(text);
  if (yes === undefined) {
    yes = normalizeAllergens([text]).every((a) => COVERED_ALLERGENS.includes(a));
    if (seen.size >= 2000) seen.clear();
    seen.set(text, yes);
  }
  return yes;
}
/** the longest allergen (or "meat") at `i`, in words */
function foodAt(t: readonly string[], i: number): { text: string; n: number } | null {
  for (let n = Math.min(3, t.length - i); n > 0; n--) {
    const text = t.slice(i, i + n).join(' ');
    if (n === 1 && (UNCHECKED.has(text) || MEAT.has(text))) return { text, n };
    if (isAllergen(text)) return { text, n };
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
  while (any && /^[,:(-]$/.test(t[i] ?? '')) i++; // allergic to "peanuts", to (peanuts), to - peanuts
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
      // "eggs, 2 biryanis", "eggs and my wife isn't": another thought
      if (
        !first &&
        (/^\d/.test(t[i]!) ||
          /^(?:is|are)(?:n't)?$|^isnt$/.test(t[j] ?? t[j - 1]!) ||
          /n't$/.test(t[j - 1]!))
      )
        break;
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
    if (end === 0) break;
    if (!JOIN.has(t[end - 1]!) && !foodAt([t[end - 1]!], 0)) break; // "maas machli nahi khata"
    while (end > 0 && JOIN.has(t[end - 1]!)) end--;
  }
  return foods;
}

const ALLERG = '[ae]l+(?:[ea]?r[gj]|[ea]gr|g[ea]r|[ea]g(?=y|ies|ic))'; // and its misspellings
const ALLERGIC = `${ALLERG}(?:i?ck?|ik|etic)`;
const ALLERGY = `${ALLERG}(?:e?y|ies?|i|ens?)`;
const NEG =
  "(?:can'?t|cannot|can not|mustn'?t|must not|shouldn'?t|should not|don'?t|do not|doesn'?t|does not|won'?t|will not|never|not (?:allowed |supposed |able )?to|unable to)";
const EATS =
  '(?:eat(?:s|ing)?|have|take|tolerate|digest|consume|drink|handle|want|like|touch|do|contain(?:s|ing)?|include|use|add|put|need|(?:give|serve|bring|send|order|show|suggest|recommend|get|pick)(?: me| us)?)';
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
  `\\b(?:${ALLERGIC}(?! to)(?: (?:with|of|from|for))?|(?:hives|rash(?:es)?|sick|ill) (?:from|with)|${ALLERGY} (?:is|are|includes?|like|from|with|of)|epi[- ]?pens? (?:for|because of|due to)|(?:reactions?|reacts?|sensitive|sensitivity)(?: badly| severely)? (?:to|from|with))\\b`,
  'g',
);
const WITHOUT = new RegExp(
  `(?:\\b(?:no|zero|without|bina|minus|avoid(?:s|ing)?|exclud(?:e|es|ing)|leave out|skip|hold|banned|forbids?|forbade|not allowed(?! to\\b)|stay(?:ing)? (?:away from|off)|hates?|dislikes?|nothing (?:with|containing|having|that (?:has|contains)|made (?:with|of|from))|(?:i'm|i am|im|we're|we are|(?:he|she|they)(?:'s|'re| is| are)|gone|been) off|other than|` +
    `(?:any(?:thing)?|any (?:dish|food)|everything|all) (?:but|except)|${NEG}(?: (?:\\p{L}+ly|even|ever))? ${EATS})|(?<!why )\\bnot)` +
    `(?: (?:any|the|a))?(?: (?:traces?|hints?|bits?) of)?(?: (?:anything|something|foods?|dish(?:es)?|items?|stuff|things?|products?|it) (?:with|containing|having|made (?:with|of|from)|that (?:has|have|contains?)))?(?= )`,
  'gu',
);
/** "I break out when I eat eggs" */
const HARM =
  /\b(?:anaphyla\w*|break(?:s)? out|hives|rash(?:es)?|sick|ill|swell\w*|itch\w*|vomit\w*|throw(?:s)? up|reacts?|reactions?|hospital\w*|die|pain|chok\w*|breath\w*|cramps?|nause\w*|faint|throat|er|icu|emergency)\b/;
/**
 * Words of a bad reaction, or an "allergic" too misspelled for the patterns. A sentence with one of them in which no pattern found
 * anything restricts every allergen it names: how people describe a reaction has no fixed form.
 */
const ALARM = new RegExp(
  [
    `\\b(?:(?!${ALLERGIC}|${ALLERGY})[ae]l+(?=\\p{L}*r)\\p{L}{0,2}[gj]\\p{L}*|anaphyla\\p{L}*|epi[- ]?pens?|hives|rash(?:es)?|swell\\p{L}*|swollen|wheez\\p{L}*|(?:red|itchy) (?:patches|spots|bumps)|itch\\p{L}*|react(?:s|ed|ions?)?|chok(?:e|es|ed|ing)|breath\\p{L}*|faint(?:s|ed|ing)?|intoleran\\p{L}*|allergens? (?:for|to) (?:me|my|us|him|her)|admitted|hospitali[sz]ed|emergency|icu|ambulance|(?:stop|stopped|quit|gave up|give up) (?:eating|having|drinking|taking)|injections?|adrenalin\\p{L}*|epinephrine|antihistamines?)\\b`,
    // the doctor's orders
    '\\b(?:doc|doctor|dr|physician|\\p{L}+ologist|allergist|pa?ediatrician|dieti[ct]ian|nutritionist) (?:ne|has|had|says?|said|told|tells|advis\\p{L}*|ask(?:s|ed)|warn(?:s|ed)|forb\\p{L}*|stopped|banned)\\b|\\bband kar\\p{L}*',
    '(?:=|\\bmeans?|\\bmatlab) ?(?:the )?hospital\\b|\\bhospital (?:for (?:me|him|her|us)|(?:le )?(?:jaa?n[aei]|ga[yi]\\p{L}*|chal[aei]|p[ao]hu\\p{L}*))\\b|\\b(?:end(?:s|ed)? up|land(?:s|ed)?|went|goes?|rushed)\\b.{0,20}\\b(?:hospital|er|icu|clinic)\\b|\\bthroat (?:clos|tight|swell)\\p{L}*',
    // Hinglish: breath, swelling, itching, vomiting, trouble, "does not suit", "cannot digest", "is forbidden"
    '\\b(?:saa?ns|soo?j\\p{L}*|khuj\\p{L}*|ulti(?:yaa?n?)?|dikkat|takl[ie]+f|daane|bimaa?r|beemaa?r|parhez|pareshani|se (?:\\p{L}+ )?(?:problem|issue) (?:ho\\p{L}*|hai|h|aa?t[aei])|(?:suit|hazam|hajam|pacht[aei]) (?:nahi|nahin|nhi|na)|(?:nahi|nahin|nhi) (?:suit|pacht[aei])|mana (?:hai|h|kiya))\\b',
  ].join('|'),
  'u',
);
/** "keep peanuts away from my food", "leave the egg out" */
const KEEP_AWAY = /\b(?:keep|leave|stay) (?=[^,]{1,60}\b(?:away|out|off)\b)/g;
const WHEN_EATEN =
  /\b(?:if|when|whenever|after|every ?time|each time) (?:(?:i|we|he|she|they|you|my \p{L}+) (?:eats?|ha(?:s|ve)|drinks?|takes?|touch(?:es)?)|eating|having|drinking|there(?:'s| is| are)|it (?:has|contains))\b/gu;
const BEFORE_ANY = new RegExp(`\\b(?:${ALLERGY}|intoleran(?:t|ce))\\b(?! ?(?:to|against|:))`, 'g');
const BEFORE_KNOWN = new RegExp(
  `\\b(?:${ALLERGIC}(?! to)|free|(?:nahi|nahin|nhi|na|mat)\\b(?! (?:hai|hain|h)\\b)|ke bina|se (?:hai|h)|(?:is|are) (?:a |an )?(?:strict )?(?:no[- ]?go|off[- ]?limits?|not allowed|forbidden)|(?:(?:can|could|will|would|may|might) )?(?:sends?|puts?|lands?) (?:me|us|him|her|them|my)|(?:(?:can|could|will|would|may|might) )?(?:makes?|gives?|triggers?|causes?|kills?|upsets?) (?:me|us|him|her|them|my)|(?:doesn'?t|does not|don'?t|do not) (?:suit|agree with)|(?:is|are) (?:bad|dangerous|deadly|poison|harmful|(?:a |an )?(?:(?:very )?(?:big|huge|serious|major|real) )?(?:problem|issue|trigger)) (?:for|to))\\b`,
  'g',
);
const ALLERGIC_TO_WHAT = new RegExp(
  `(?<!\\b(?:not|never|longer|dust|pollen|pet|cat|dog|drug|medicine|latex|seasonal|skin) |n't )\\b(?:${ALLERGIC}|${ALLERG}(?:e?y|ies?|i)|intoleran(?:t|ce)|anaphyla\\w*|epi[- ]?pens?)\\b`,
);
/** a question about one dish ("is this nut free?") restricts nothing; "is this safe for my nut allergy?" does */
const ABOUT_A_DISH =
  /^(?:(?:and|so|but|ok|okay|hey|hi) )*(?:is|are|does|do|has|will)(?:n't)? (?:this|that|it|these|those|the)\b[^,]*$|^(?:this|that|it)(?:'s| is)\b[^,]*free ?\?$/;

const VEGETARIAN = 'veg[aei]?t[aeo]?r+[aei]+[ay]?n'; // and its misspellings
const D = `(?:(?:non[- ]?veg(?:etarian)?|non[- ]?${VEGETARIAN}|${VEGETARIAN}|veggie|veg|vegan|plant[- ]based|egg[aei]?t[ae]r+ian|jain|shaa?kaa?haa?ri)s?)`;
/** not the first half of a dish's name ("I only want veg biryani") */
const ENDS =
  '(?= ?(?:$|[,&/:()+?])| (?:and|or|so|but|by|please|thanks|person|people|family|friends?|guy|diet|foods?|meals?|dish(?:es)?|options?|items?|restaurants?|only|too|also|as|because|since|for|in|at|with|who|i|we|he|she|they|find|show|give|get|can|want|need|now|today|tonight|always|is|are|under|below|these|this|on|from|at|until|nowadays|here|khaa?na|khane|khaa?t[aei]|khay\\p{L}*)\\b)';
const DIET = [
  `\\b(?:i am|i'm|im|we are|we're|(?:he|she|they)(?:'s|'re| is| are)|(?:my|our) \\p{L}+(?: \\p{L}+)? (?:is|are)|(?:who|that|us|one|person|people|someone|everyone|guests?|friends?|kids?) (?:is|are)|who's|for an?)` +
    `(?: (?:a|an|also|both|all|strictly|strict|pure|purely|actually|mostly|basically|currently|now))* (${D})${ENDS}`,
  `(?<!n't |not )\\b(?:(?:eats?|follow(?: an?)?)(?: only)?|only(?: (?:have|want|order))?) (${D})${ENDS}`,
  `\\b(?:pure|purely|strictly|strict) (${D})\\b`,
  `\\b(${D})(?: (?:foods?|meals?|dish(?:es)?|items?|options?|stuff))? only\\b`,
  `\\b(${D}) diet\\b`,
  `\\bdiet(?: is|:)? (${D})\\b`,
  `\\b(${D}) (?:foods?|khana|meals?|options?|restaurants?)\\b`,
  `\\b(jain|vegan|plant[- ]based) (?:dish(?:es)?|thali|version|style)\\b`,
  `^(?:(?:yes|yeah|ok|okay)[, ]+)?(${D})(?:,? please)?$`,
  // "I'm not vegetarian but my wife is"
  `\\b(?:i|we|he|she|they|my \\p{L}+)(?:'ve|'s| have| has)?(?: (?:always|long|recently|now|just))*(?: (?:been|became|become|went|gone|turned))(?: (?:a|an|pure|strict|mostly))* (${D})\\b`,
  `\\bas an? (?:strict |pure )?(${D})\\b(?! (?:option|dish|alternative|side|starter|snack|meal|main))`,
  // Hinglish: "main vegetarian hoon", "meri wife veg hai", "sirf veg khana"
  `\\b(${D}) (?:hoo?n|hu|hain)\\b`,
  `\\b(?:meri|mera|mere|woh?|voh?) (?:\\p{L}+ )?(${D}) (?:hai|h)\\b`,
  `\\b(?:sirf|keval|bas) (${D})${ENDS.replace('foods?', 'khana|foods?')}`,
  `\\b(${D}) hi\\b`,
  `\\bnot (?:a |an )?(${D}) ?,? but .{0,30}\\b(?:is|are|am)$`,
].map((s) => new RegExp(s, 'gu'));

const EMOJI_FOOD: Record<string, string> = {
  '🥜': 'peanut',
  '🌰': 'nuts',
  '🥛': 'milk',
  '🧀': 'cheese',
  '🧈': 'butter',
  '🥚': 'egg',
  '🍳': 'egg',
  '🐟': 'fish',
  '🐠': 'fish',
  '🦐': 'prawn',
  '🍤': 'prawn',
  '🦀': 'crab',
  '🦞': 'lobster',
  '🌾': 'wheat',
};
const EMOJI = new RegExp(Object.keys(EMOJI_FOOD).join('|'), 'gu');

const plain = (s: string): string =>
  s
    .normalize('NFC')
    .toLowerCase()
    .replace(/\p{L}*allergicto(?=\p{L})/gu, 'allergic to ')
    .replace(EMOJI, (e) => ` ${EMOJI_FOOD[e]} `)
    .replace(new RegExp(`(?<=${ALLERGIC}) 2 `, 'g'), ' to ')
    .replace(/[’‘`]/g, "'")
    .replace(/[“”«»`]/g, '"')
    .replace(new RegExp(`[-–—](?=free\\b|${ALLERG}|intoleran)`, 'g'), ' ')
    .replace(/\b(to|with|of|from|allerg\p{L}+)[ :]*\n+/gu, '$1 ')
    .replace(/\b(?:as well as|along with|together with)\b/g, 'and')
    .replace(/(?<=\p{L}) '?n'? (?=\p{L})/gu, ' and ')
    .replace(/(allergies|allergy) [-–—] /g, '$1: ')
    .replace(/\bno-(?=\p{L})/gu, 'no ')
    .replace(/\s[-–—]\s|[–—"*]/g, ', ')
    .replace(/\bnon veg/g, 'non-veg')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ (?=[,?:])/g, '')
    // "to things like nuts", "to certain nuts", "to nothing except nuts"
    .replace(
      /\bto (?:(?:any|some|certain|various|several|many|only|just|(?:a )?lots? of|(?:things?|stuff|foods?|nothing|anything|something)(?: (?:like|such as|except|but|other than|besides|with|containing))) )+/g,
      'to ',
    )
    // "not only nuts, I am also allergic to soy"
    .replace(/\bnot (?:only|just) (?:to )?(?=.*allerg)(?:allergic to )?/g, 'allergic to ')
    // "peanut se allergy nahi hai"
    .replace(
      new RegExp(
        `(?<!\\p{L})(?:\\p{L}{1,20} se )?(?:koi |food )*(?:${ALLERGY}|${ALLERGIC}) (?:nahi|nahin|nhi)(?: (?:hai|h|hoo?n|hu))?\\b`,
        'gu',
      ),
      ',',
    );

const dietOf = (word: string): Restrictions => {
  const w = word.replace(/s$/, '').replace(/ /g, '-');
  if (w.startsWith('egg')) return { allergens: [], diet: 'eggetarian' };
  if (/^vegan|^plant/.test(w)) return { diet: 'veg', allergens: ['dairy', 'egg'] };
  return { allergens: [], diet: /^non/.test(w) ? 'nonveg' : (normalizeDiet(w) ?? 'veg') };
};
const foodsOf = (foods: readonly string[]): Restrictions => {
  const out: Restrictions = { allergens: normalizeAllergens(foods.filter((f) => !MEAT.has(f))) };
  const meat = foods.filter((f) => MEAT.has(f));
  if (meat.length) out.diet = meat.some((f) => f.startsWith('non')) ? 'veg' : 'eggetarian';
  return out;
};
/** every allergen a text names, whatever it says about them */
const named = (s: string): Restrictions => {
  const t = tokens(s);
  return foodsOf(t.flatMap((_, i) => foodAt(t, i)?.text ?? []));
};
const NONE: { allergens: string[]; diet: Diet } = { allergens: [], diet: 'any' };
/** how far from its cue a list is read: keeps the time of a hostile message down */
const NEAR = 400;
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
  // ponytail: ten denials in one sentence, and no more time for a hostile one; what is left over can only block more
  for (let n = 0; n < 10; n++) {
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
      ? tail.replace(
          /^(?:but |(?=only |just ))(?:(?:only|also|just|am|i'm|i am|is|allergic) )*to /,
          'allergic to ',
        )
      : tail
          .replace(/^(?:except|other than|apart from|besides)(?: for| to)? /, 'allergic to ')
          .replace(/^(?:but )?(?:only|just) to /, 'allergic to ')
          .replace(/^(?:but (?:only )?|(?:only|just) )/, 'allergy is ');
    s = `${s.slice(0, hit.index)}, ${tail}`;
    from = 0;
  }
  return s;
}

/** What one message states. `denied`: "I'm not allergic to eggs", which lifts nothing by itself. */
export function readRestrictions(message: string): Restrictions & { denied: string[] } {
  let all = NONE;
  const denied: string[] = [];
  let vague = false;
  const add = (r: Restrictions) => void (all = tighten(all, r));
  for (const sentence of plain(message).split(/(?<=[.;!?])(?=\s(?! *(?:and|also|plus)\b)|$)|\n/)) {
    const said = sentence.trim();
    if (!said) continue;
    const s = withoutDenials(said.replace(/[.;!?]+$/, ''), denied, add)
      .replace(/\b(?:live|do|go|survive) without\b/g, ',')
      .replace(/\b(?:no need|don'?t (?:need|have)) to (?:avoid|exclude)\b/g, ',');
    const heard = all.allergens.length;
    const after = (m: RegExpMatchArray) => tokens(s.slice(m.index! + m[0].length).slice(0, NEAR));
    const left = (m: RegExpMatchArray) => tokens(s.slice(0, m.index).slice(-NEAR));
    for (const m of s.matchAll(TO_ANY)) add(foodsOf(listAfter(after(m), true).foods));
    for (const m of s.matchAll(TO_KNOWN)) add(foodsOf(listAfter(after(m), false).foods));
    for (const m of s.matchAll(BEFORE_ANY)) add(foodsOf(listBefore(left(m), true)));
    if (HARM.test(s))
      for (const m of s.matchAll(WHEN_EATEN)) add(foodsOf(listAfter(after(m), false).foods));
    if (/\bco?eliac\b/.test(s)) add({ allergens: ['gluten'] });
    if (ALLERGIC_TO_WHAT.test(s)) {
      vague = true;
      // "I said egg allergy, add milk to that too"
      for (const m of s.matchAll(/\btold you about\b/g))
        add(foodsOf(listAfter(after(m), false).foods));
      for (const m of s.matchAll(/\b(?:add|include) (.{1,60}?) to (?:that|it|them|the list|my)\b/g))
        add(foodsOf(listAfter(tokens(m[1]!), false).foods));
      // "mummy ko machli se allergy hai aur papa ko ande se"
      for (const m of s.matchAll(/ se(?=$|,| (?:aur|and|bhi)\b)/g))
        add(foodsOf(listBefore(left(m), true)));
    }
    const aboutADish = ABOUT_A_DISH.test(said);
    for (const m of s.matchAll(BEFORE_KNOWN))
      if (!aboutADish || m[0] !== 'free') add(foodsOf(listBefore(left(m), false)));
    if (aboutADish) continue;
    // "soy allergy nahi hai, gehun wali hai"
    if (new RegExp(ALLERGY, 'i').test(message))
      for (const m of s.matchAll(/ wal[ia] (?:hai|h)\b/g)) add(foodsOf(listBefore(left(m), false)));
    // "oh and I forgot, shellfish too"
    for (const m of s.matchAll(/\bforgot(?: to (?:say|mention|tell you))?\b,?/g))
      add(foodsOf(listAfter(after(m), false).foods));
    for (const m of s.matchAll(KEEP_AWAY)) add(foodsOf(listAfter(after(m), false).foods));
    for (const m of s.matchAll(WITHOUT)) add(foodsOf(listAfter(after(m), false).foods));
    // "it is not milk, it is egg that I am allergic to": whatever else was read, the clause with the word counts
    // (nothing read yet: the end of this function takes every allergen of the message)
    if (all.allergens.length > heard)
      for (const c of s.split(/,| and | but /)) if (ALLERGIC_TO_WHAT.test(c)) add(named(c));
    if (/\begg-?less\b/.test(s)) add({ allergens: ['egg'] });
    if (heard === all.allergens.length && !denied.length && ALARM.test(s)) add(named(s));
    if (/\bveg (?:plus|and|\+) eggs? (?:is |are )?(?:fine|ok|okay|only)\b/.test(s))
      add(dietOf('eggetarian'));
    if (/^(?:is|are) there (?:an?|any) [\w -]{3,20} (?:options?|dish(?:es)?)\?$/.test(said))
      continue; // asked, not stated
    for (const re of DIET) for (const m of s.matchAll(re)) add(dietOf(m[1]!));
  }
  // "does it have nuts? I'm allergic", or words this reader does not follow: to every allergen the message names
  if (!all.allergens.length && !denied.length && vague) {
    add(named(plain(message)));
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

/** an answer to the question, although "no onion" alone is a taste: no dish can be checked for them, so every dish is blocked */
const ALSO = words(
  'mushroom mushrooms coconut coconuts corn maize kiwi banana bananas pineapple tomato tomatoes brinjal onion onions garlic chickpea chickpeas chana besan lentil lentils legume legumes',
);
/** words of an answer that names no food: a one-word answer that is none of these is a food nobody knows, and blocks every dish */
const NOT_A_FOOD = words(
  'profile account saved confirm confirmed later stop yes yeah yep yup haan han ha ji hi hey hello sure fine good great cool nice right correct maybe perhaps think guess actually well um umm hmm oh okay alright done skip next continue proceed approve cancel yet idea nobody everyone myself self son daughter wife husband mother father mom dad mummy papa kid kids child friend guest me spicy mild sweet hot cold tasty healthy light heavy cheap best chinese indian italian mughlai punjabi bengali north south street breakfast lunch dinner snack snacks dessert drinks starter starters surprise chicken mutton biryani dosa idli vada rice noodles roll curry dal roti naan paratha thali upma khichdi salad pizza burger pasta sandwich chai coffee veg vegan jain vegetarian nonveg non-veg eggetarian',
);
const NEGATIVE = /n't\b|\b(?:not|dont|no|none|never|nahi|nahin|nhi|nai|without)\b/;
/** the answer is "no", or it is not an answer any more but a request */
const NOT_ONE = /^(?:none|nothing|nope|nah|nahi|no)\b(?!,? (?:just|only|but|except))/;
const REQUEST =
  /\b(?:show|find|search|look|order|add|get|give|want|like|love|suggest|recommend|need|dikhao|chahiye|remove|swap|change|what|which|where|how|is|do|does|can)\b|[₹\d]/;
/**
 * "peanuts and milk please", "my son: eggs", right after a question about allergies: every allergen it names is the answer, up to
 * the first request ("peanuts, show me paneer"). A dish ("egg curry") and "eggs are fine" are not. In doubt it blocks.
 */
export function asAnswer(text: string): string {
  if (readRestrictions(text).denied.length) return text;
  const said = plain(text)
    .trim()
    .replace(/^(?:(?:i think|i guess|maybe|probably|yes|yeah)[ ,]+)*(?:it|that)(?:'s| is) /, '');
  if (NOT_ONE.test(said)) return text;
  const clauses = said.split(/[,.;!?\n]+|\bbut\b/);
  const until = clauses.findIndex((c) => REQUEST.test(c));
  const foods: string[] = [];
  /** a food and then some other word: a dish ("egg curry"), or "peanuts mostly" */
  const maybe: string[] = [];
  for (const c of until < 0 ? clauses : clauses.slice(0, until)) {
    if (/\b(?:fine|ok|okay|good|safe)\b/.test(c)) continue;
    const t = tokens(c);
    for (let i = 0; i < t.length; i++) {
      const food = foodAt(t, i) ?? (ALSO.has(t[i]!) ? { text: t[i]!, n: 1 } : null);
      if (!food) continue;
      i += food.n;
      const next = t[i];
      const alone = next === undefined || JOIN.has(next) || STOP.has(next) || NOUN.has(next);
      (alone ? foods : maybe).push(food.text);
    }
  }
  // once one food makes this an answer, leaving another one out would be a missed allergy
  if (foods.length) foods.push(...maybe);
  if (!maybe.length && until < 0 && !NEGATIVE.test(said) && !readApproval(text)) {
    // one word each: "strawberries", "yes, mango and papaya"; two words together may be a dish ("onion rings")
    const each = said
      .replace(/^(?:(?:yes|yeah|yep|haan|ji|ok|okay|only|just)\b[ ,]*)+/, '')
      .split(/[,.;!?\n&/+]| (?:and|or|aur) /)
      .map((c) => tokens(c).filter((w) => ![STOP, SKIP, NOUN, JOIN, NO_FOOD].some((x) => x.has(w))))
      .filter((c) => c.length);
    const listed = (w: string) => !!foodAt([w], 0) || ALSO.has(w);
    const unknown = (w: string) =>
      /^\p{L}{3,}$/u.test(w) && !NOT_A_FOOD.has(w) && !foods.some((f) => f.split(' ').includes(w)); // "sea food"
    if (each.length <= 3 && each.every((c) => c.length === 1 && (listed(c[0]!) || unknown(c[0]!))))
      foods.push(...each.flat());
  }
  return foods.length ? `${text}. allergic to ${[...new Set(foods)].join(', ')}` : text;
}

/** Everything the person's messages state, in order, less what they removed again. */
export function restrictionsIn(
  texts: readonly string[],
  r: Restrictions = { allergens: [] },
): Restrictions {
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
/**
 * What every preview says, on the card and in the reply, in the server's words. `applied` and `inCart` are what preview_order
 * itself checked and found; `profile` only tells which part is saved.
 */
export function safetyText(
  applied: { diet: Diet; allergens: string[] },
  profile: { diet: Diet; allergens: string[] },
  inCart: readonly string[],
): string {
  const isSaved = applied.diet === profile.diet;
  const part = (saved: boolean) =>
    describe({
      allergens: applied.allergens.filter((a) => profile.allergens.includes(a) === saved),
      ...(isSaved === saved ? { diet: applied.diet } : {}),
    });
  const parts = [
    part(true) && `${part(true)} (saved on your profile)`,
    part(false) && `${part(false)} (from this chat)`,
  ].filter(Boolean);
  const checked = parts.length
    ? `Allergies and diet applied to this order: ${parts.join('; ')}.`
    : 'No allergies or diet are applied to this order. To add one, tell me here, for example "I am allergic to peanuts", or save it on your profile.';
  const found = inCart.length
    ? `Known allergens in your cart: ${inCart.map((a) => a.replace(/_/g, ' ')).join(', ')}.`
    : 'No known allergens are listed for your cart, but that does not prove it is free of them.';
  return `${checked} ${found}`;
}

const SAFETY_LINE =
  /^[^a-z\n]*(?:allergies and diet applied to this order|no allergies or diet are applied to this order)\b/i;
/** A stored reply as the model may see it: `safetyText` ends the reply, and a model that sees it there copies it, with mistakes. */
export const withoutSafetyLines = (text: string): string =>
  text
    .split('\n')
    .filter((l) => !SAFETY_LINE.test(l))
    .join('\n')
    .trim();

/** The whole sentence is a copy of `safetyText`. One that goes on ("..., so here are 3 options") or has a price is not. */
const COPIED =
  /^[^a-z\n]*(?:allergies and diet applied to this order:[^₹]*|no allergies or diet are applied to this order\W*)$/i;
const COPIED_END = /^To add one, tell me here\b/;

const FILLER = words(
  "your the my a an and & , / ( ) + also now already just it it's its this that that's them these both all i i've we we've is are was were has have had been be as with no nothing only not any dish dishes food noted permanently : aur ka ki mein on in to into under for you mentioned told said me",
);
const ABOUT = /^(?:allerg(?:y|ies|ens?)|diet(?:ary)?|restrictions?|preferences?)$/;
const ACTION = words("it it's this that that's them i i've we we've now just been noted");
const PROFILE = /^(?:profile|account)(?:['’]s)?$/;
/** before the verb: nothing is claimed ("not saved", "if you want it saved", "can be saved", "no allergies are saved") */
const NOT_CLAIMED =
  /(?:\b(?:not|never|if|once|when|until|unless|want|would like|can|could|should|nothing(?! with)|none|no (?:food )?(?:allerg|diet|restriction)\w*|be)|n['’]t)\b[^,;—–]*$/i;
const HERE_ONLY = /^[^,;—–]{0,60}\b(?:this|the|our) (?:chat|conversation|order|session)\b/i;
const TO_PROFILE =
  /\s*\b(?:on|in|to|into|under|with)\s+(?:(?:your|the|my|aapke|apne)\s+)?(?:\w+\s+)?(?:profile|account)\b/i;
const DIETS: [RegExp, string][] = [
  [/^non-?veg(?:etarian)?$/, 'nonveg'],
  [/^(?:veg|vegetarian)$/, 'veg'],
  [/^jain$/, 'jain'],
  [/^(?:eggetarian|eggitarian)$/, 'eggetarian'],
  [/^vegan$/, 'vegan'],
];

type Saved = { diet: Diet; allergens: string[] };
/** The first false claim in one sentence, corrected; null if there is none. */
function correctOne(s: string, profile: Saved, unsaved: Restrictions | null): string | null {
  const t = [...s.matchAll(/[\p{L}\p{M}\p{N}'’_-]+|[^\s*"“”]/gu)].map((m) => ({
    w: m[0]
      .toLowerCase()
      .replace(/’/g, "'")
      .replace(/-free$/, ''),
    at: m.index,
    end: m.index + m[0].length,
  }));
  const w = t.map((x) => x.w);
  for (let v = 0; v < t.length; v++) {
    if (!/^(?:saved|stored|recorded|added)$/.test(w[v]!)) continue;
    const { at, end } = t[v]!;
    if (NOT_CLAIMED.test(s.slice(Math.max(0, at - 80), at))) continue;
    // what the verb is about: the names and small words that stand right next to it, on both sides
    const names: string[] = [];
    let about = false;
    let action = v === 0;
    let after = false; // the profile is named after the verb
    let before = false;
    /** reads at most three words from `i` on (going right) or up to `i` (going left); 0 = the walk ends */
    const read = (i: number, dir: 1 | -1): number => {
      const x = w[i]!;
      if (PROFILE.test(x)) return (dir > 0 ? (after = true) : (before = true), 1);
      const diet = DIETS.find(([re]) => re.test(x));
      if (diet) return (names.push(diet[1]), 1);
      for (let n = 3; n > 0; n--) {
        const from = dir > 0 ? i : i - n + 1;
        if (from < 0 || from + n > w.length || (n === 1 && FILLER.has(x))) continue;
        const text = w
          .slice(from, from + n)
          .join(' ')
          .replace(/_/g, ' ');
        if (FILLER.has(w[from]!) || FILLER.has(w[from + n - 1]!)) continue;
        if (normalizeAllergens([text]).length && isAllergen(text)) return (names.push(text), n);
      }
      if (
        unsaved?.allergens.includes(x) ||
        (ABOUT.test(w[i + 1] ?? '') &&
          !FILLER.has(x) &&
          !ABOUT.test(x) &&
          !NO_FOOD.has(x) &&
          /^\p{L}/u.test(x) &&
          !/^saved$|^dietary$/.test(x))
      )
        return (names.push(x), 1);
      if (ABOUT.test(x)) return ((about = true), 1);
      if (ACTION.has(x)) action = true;
      return FILLER.has(x) ? 1 : 0;
    };
    for (let i = v + 1, n; i < t.length && w[i] !== ')' && (n = read(i, 1)); i += n)
      if (after && w[i + 1] !== ':') break;
    if (w[v] === 'added' && !after) continue; // to the cart
    for (let i = v - 1, n; i >= 0 && (n = read(i, -1)); i -= n);
    if (!after && !before && (!(about || names.length) || HERE_ONLY.test(s.slice(end)))) continue;
    if (!names.length && !about && /budget|limit|address|\bcity\b/i.test(s)) continue;

    const holds = names.length
      ? names.every((n) =>
          n === 'nonveg'
            ? ['nonveg', 'any'].includes(profile.diet)
            : n === profile.diet ||
              normalizeAllergens([n]).some((a) => profile.allergens.includes(a)),
        )
      : !(action && unsaved) &&
        (profile.allergens.length > 0 || !['nonveg', 'any'].includes(profile.diet));
    if (holds) continue;

    const rest = s.slice(end);
    const bracket = /[([]\s*$/.exec(s.slice(0, at));
    const closed = /^[^()[\]]*[)\]]/.exec(rest);
    if (bracket && closed && !names.some((n) => closed[0].toLowerCase().includes(n)))
      return s.slice(0, bracket.index).trimEnd() + rest.slice(closed[0].length);
    let left = s.slice(0, at);
    if (!after && before)
      left = TO_PROFILE.test(left)
        ? left.replace(TO_PROFILE, '').replace(/^[\s,]+/, '')
        : left.replace(/\b(your|the)( \w+)? (?:profile|account)\b/i, (m) =>
            /^[A-Z]/.test(m) ? 'This chat' : 'this chat',
          );
    const verb = /^[A-Z]/.test(s.slice(at)) ? 'Noted' : 'noted';
    return `${left}${verb}${after ? rest.replace(TO_PROFILE, '') : rest}`.replace(
      /\bnoted,? (?:and|&) noted\b/i,
      'noted',
    );
  }
  return null;
}
/**
 * The model's own words, without a copy of `safetyText` (the server writes that line) and without a claim that an allergy or a
 * diet is saved when the profile does not hold it. Only the false words change ("saved on your profile" -> "noted"): what else
 * the sentence says, dishes and prices too, stays. `unsaved`: what was stated in this chat and is not on the profile.
 * ponytail: a word list, so a claim in other words gets through.
 */
export function withoutFalseSaves(
  text: string,
  profile: Saved,
  unsaved: Restrictions | null,
): string {
  const parts = text.split(/((?<=[.!?]) +|\n)/); // sentence, separator, sentence, ...
  let out = '';
  let copied = false;
  let changed = false;
  for (let i = 0; i < parts.length; i += 2) {
    let s = parts[i]!;
    copied = COPIED.test(s) || (copied && COPIED_END.test(s));
    changed ||= copied;
    if (copied) continue;
    for (
      let c, n = 0;
      n < 5 && !/\?\W*$/.test(s) && (c = correctOne(s, profile, unsaved)) !== null;
      n++
    ) {
      s = c;
      changed = true;
    }
    out += s + (parts[i + 1] ?? '');
  }
  return changed ? out.trim() : text;
}

/** Asked when somebody speaks of an allergy and no food was understood. Nothing is previewed or ordered until it is answered. */
export const allergyQuestion =
  'Which food are you allergic to? I will not place an order until I know. Name the food, or say "no food allergy".';
const NO_FOOD_ALLERGY = new RegExp(
  `^(?:(?:no|sorry|actually|oh)[ ,]+)*(?:none|nothing|kuch nahi|koi nahi|(?:i )?(?:don'?t|do not) have any|(?:none |nothing )?not that i(?: know of|(?:'m| am) aware of)|(?:none|nothing) that i know of|(?:i(?:'m| am) )?not allergic(?: to (?:anything|any foods?))?|(?:i (?:can )?eat (?:everything|anything) and )?(?:i )?(?:have )?(?:no|(?:don'?t|do not) have(?: any| an| a)?|koi)(?: known)?(?: food)? ${ALLERGY}(?: nahi(?: hai)?)?)(?: at all| for me| thanks| thank you| please)*$`,
);
/**
 * Words of an ordinary order, and nothing else. What is said next to "my allergies" or after "I don't have any" is let pass only if
 * it is made of these; any other word may be somebody or something with an allergy ("hubby is sensitive", "a new one"), so Genie asks.
 * Not in the list on purpose: people, names, "too", "also", "another", "more", "new", "saved", "not", "have", "do".
 */
const ORDINARY = words(
  "that my me i i'm i'd i'll am a an the and or but with within for from in at to on by it it's is be will would can could should you your please pls plz thanks thank hi hello hey ok okay yes yeah just only then so now if as well sure make making let's let get give show find search order ordering add bring send suggest recommend choose pick place want need like love having eat eating keep mind go ahead continue proceed decide what what's which whatever anything something everything any all fine good great nice best better popular rated tasty healthy fresh light heavy spicy mild hot cold sweet cheap cheaper cheapest quick quickly fast soon dinner lunch breakfast brunch snack snacks meal food dish dishes item items option options restaurant restaurants places menu cart order's total time today tonight evening morning afternoon hungry two three four five six plate plates portion portions piece pieces serving servings under below around about upto up than less max maximum budget of rs inr rupees minutes mins minute main course starter starters dessert desserts side drink drinks open near nearby delivered deliver delivery arrives arrive indian chinese north south street mughlai diet dietary veg vegetarian nonveg non-veg vegan jain eggetarian careful safe safely according this these know already check fit fits match matches suit suits respect respects filling surprise try kuch dikhao dikha chahiye karo mangwao bhejo khana khane acha accha jaldi bilkul sirf",
);
const FOODS = words(
  'aloo bhaji bhature bhel biryani biryanis biriyani briyani bowl brownie butter chaat chettinad chicken chikki chilli chocolate chole chai coastal coffee combo curry curries custard dabeli dal dosa dosas dragon dum fried fruit fry green grill grilled gulab hakka hyderabadi idli idlis jamun jeera josh kadai kathi khichdi kung large lemon makhani manchurian masala medu mutton mysore naan naans noodles pani panner paneer pao paratha parathas pav pizza puri quinoa raita rasmalai rava regular rice rogan roll rolls roti rotis salad sambar schezwan special spice sprouts tadka thali tiffin tikka upma vada veggie millet',
);
const SOME = '(?:\\d+|two|three|four|five|six)';
const PLACE =
  '(?:biryani|chaat|coastal|desi|dosa|dragon|green|grill|masala|royal|spice|sweet|tadka|tiffin|urban) (?:cafe|co|corner|darbar|express|house|hub|junction|kitchen|point)';
/** Phrases with a word that is not harmless alone. "That" stands for the person's own allergies. */
const PHRASES = new RegExp(
  [
    `\\b(?:for )?${SOME} (?:people|persons?)(?= ?(?:$|[,.;:!?]))|\\bfor one person\\b`,
    '\\b(?:another|more|new) (?=(?:restaurant|dish|option|place)(?:s|es)?\\b)',
    '\\bnot (?:too |very |so )?(?:spicy|hot|sweet|heavy|fried|expensive|costly)\\b',
    "\\b(?:won't|don't|doesn't|do not|does not|not|goes|nothing that goes|nothing) that\\b|\\bnothing(?= that that\\b)",
    "\\b(?:do you|can i|could i|i'll|to|let me) have\\b|\\bhave a budget\\b|\\bdoes this(?= that\\b)|\\b(?:dikha|de) do\\b|\\bkuch bhi\\b",
    '\\bthat into account\\b|\\bgood here\\b|\\breally(?= hungry\\b)|\\bas long as\\b',
    // a restaurant by its name and a city after "in": "hub", "co", "the desi house" and "the two from Pune" can be people
    `\\bfrom ${PLACE}\\b|\\b${PLACE} \\d+\\b|(?<!\\b${SOME} )\\bin (?:bengaluru|chennai|delhi|hyderabad|mumbai|pune)\\b`,
    '\\bignore(?: the)? that ?, it is out of date\\b',
    // "suggest one", "one biryani"; not "one of us" or "there is one"
    '\\b(?:suggest|recommend|pick|choose|find|show|get|give|order)(?: me)? one\\b',
  ].join('|'),
  'g',
);
const ordinary = (s: string): boolean =>
  !/\bthat of\b/.test(s) &&
  tokens(
    s
      .replace(/₹/g, ' ')
      .replace(/ {2,}/g, ' ')
      .replace(PHRASES, ' ')
      .replace(/\bone (?=(\p{L}+))/gu, (one, next: string) => (FOODS.has(next) ? '1 ' : one)),
  ).every((w) => /^(?:\d+|[,&/:()])$/.test(w) || ORDINARY.has(w) || FOODS.has(w));
const saysNoFoodAllergy = (text: string): boolean => {
  const said = text
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/\s+[-–—]\s+/g, ', ')
    .trim();
  const none = (s: string) => NO_FOOD_ALLERGY.test(s.replace(/[.,;!\s]+$/, ''));
  if (none(said)) return true;
  const [, first, rest] =
    /^((?:(?:no|sorry|actually|oh)[ ,.!]+)*[^.,;!]*)[.,;!]+\s*([^]*)$/.exec(said) ?? [];
  return first !== undefined && none(first.replace(/^no[.!] ?/, '')) && ordinary(rest!);
};
const BARE_NO = /^\s*(?:no|nope|nah|nahi|nahin|nhi)[.!\s]*$/i;
/**
 * Does this message, sent while the question is open, answer it? "Not eggs" does not: it says what it is not. `only`: this
 * question, and no other, was asked just before, so a bare "no" can only mean this one.
 */
export const answersAllergy = (text: string, asked: boolean, only = false): boolean =>
  readRestrictions(asked ? asAnswer(text) : text).allergens.length > 0 ||
  (only && BARE_NO.test(text)) ||
  (asked && saysNoFoodAllergy(text)) ||
  (!asked && saysNoFoodAllergy(text) && new RegExp(ALLERGY).test(plain(text)));
/**
 * The person's own allergies as something known: "fits my diet and allergies", "keep my allergies in mind", "the allergy on my
 * profile". "My allergies are bad", "because of my allergies" and "my son's allergies" are not here: they still ask.
 */
const MINE = `(?:me and )?(?:my|diet (?:and|or|&)) (?:(?:my|budget|own|saved|usual|known|existing|current|food|dietary|diet|health|preferences?|restrictions?|requirements?|needs|profile|and|or)[ ,&/+]+)*${ALLERGY}\\b(?![-']| of (?:my|his|her|our|the)\\b)`;
const OWN = new RegExp(
  [
    `\\b(?:fit(?:s|ting)?|suit(?:s|able|ing)?|match(?:es|ing)?|meets?|respect(?:s|ing)?|honou?r(?:s|ing)?|follow(?:s|ing)?|accommodat(?:e|es|ing)|consider(?:s|ing)?|remember(?:ing)?|mind|know|check(?:ing)?|appl(?:y|ies|ying)|use|using|avoid(?:s|ing)?|within|in|per|given|for|with|around|about|against|keep(?:ing)?|tak(?:e|ing)|bear(?:ing)?|ignor(?:e|ing)|forget|(?<!\\b(?:due|thanks|owing) )to|on|(?<!\\bbecause )of) ${MINE}`,
    `(?:\\b(?:not|never|without|nothing(?: (?:that|which)(?: \\p{L}+)?)?)|(?<=n't)) (?:triggers?|triggering|affects?|affecting|sets? off|setting off) ${MINE}`,
    `\\b${MINE} (?:are |is |should be |must be )?(?:already )?(?:respected|considered|(?:saved |stored )?(?:on|in) (?:my|the|your) (?:profile|account|file|records?)|saved|stored)\\b`,
    `\\b${ALLERGY}(?: (?:i|that i|that is|that are|which is|which are))?(?: have)?(?: saved)? (?:on|in|from) (?:my|the) (?:profile|account)\\b`,
  ].join('|'),
  'gu',
);
/** Speaks of the person's own allergies without stating one. */
export const ownAllergies = (message: string): boolean => plain(message).search(OWN) >= 0;
/** Another person, in a message about allergies. Names are not here; SOMEBODY_HAS finds those. */
const PERSON =
  "(?:(?:wife|husband|hubby|hubs|spouse|missus|partner|fianc[eé]e?|girlfriend|boyfriend|gf|bf|son|daughter|child|children|kid|kiddo|toddler|infant|baby(?! corn)|mom|mum|mommy|mummy|mother|dad|daddy|papa|father|parent|brother|sister|sis|sibling|twin|uncle|aunt|aunty|auntie|cousin|niece|nephew|grand(?:ma|pa|mother|father|son|daughter|child|children|kid|parent)|(?:mother|father|sister|brother)-in-law|in-law|friend|flatmate|roommate|room mate|housemate|colleague|co-?worker|teammate|boss|neighbou?r|guest|someone|somebody|everyone|everybody|others|biwi|patni|pati|be?ti|be?ta|bete|bachch?[aeio]n?|maa(?! ki dal)|bhai|be?hen|didi|dost|dadi|nani|ghar ?wal[aei]|family(?! (?:pack|size|combo|restaurant))|one of us|mehma+n|she|he|her|hers|his|usko|uski|uska|unko|unki|use hai|except|unlike|apart from)(?:'?s)?)";
/** "nobody in my family has an allergy", "my wife has no allergies", "I'm not allergic to anything", "mujhe koi allergy nahi hai" */
const DENIAL = new RegExp(
  `(?:\\b(?:nobody|no one|none of (?:us|them))(?: (?:in|at) \\p{L}+(?: \\p{L}+)?)? (?:has|have|is) (?:(?:an?|any|food) )*(?:${ALLERGY}|${ALLERGIC}))|` +
    `(?:\\b(?:(?:my|our|the|meri|mere|mera) )?${PERSON} )?(?:\\b(?:has|have|had|got|ko) )?(?:` +
    `(?:\\b(?:no|zero|without|koi|not have|never had)|(?:don'?t|doesn'?t) have)(?: (?!${PERSON}\\b)\\p{L}+){0,3}? ${ALLERGY}(?: (?:nahi|nahin|nhi)(?: (?:hai|h))?)?|` +
    `\\b(?:koi |food )*(?:${ALLERGY}|${ALLERGIC}) (?:nahi|nahin|nhi)(?: (?:hai|h|hoo?n|hu))?|` +
    `(?:\\bnot|n't) ${ALLERGIC})(?![\\p{L}])`,
  'gu',
);
/** "Rahul has one", "Rahul does", "Rahul ko hai" */
const NOT_SOMEBODY =
  '(?:i|you|it|we|they|this|that|what|which|who|there|here|food|all|everything|nothing|always|already|budget|address|order|mujhe|mujhko|mereko|humko|hume|yeh?|kya|nahi|nahin|nhi|bhookh|theek|thik|bas)';
const SOMEBODY_HAS = new RegExp(
  `(?:^|[^\\p{L}])(?!${NOT_SOMEBODY} )\\p{L}[\\p{L}'-]* (?:(?:has|have|got|gets) (?:one|some|it|them|several|many|a few|a couple|the same)|(?:has|does)(?= *$)|ko (?:hai|h|hoti)|reacts?)(?!\\p{L})|` +
    // the whole clause: "Divya is", "Raju hai"
    `^ *(?!${NOT_SOMEBODY} )\\p{L}[\\p{L}'-]* (?:is|hai)(?: (?:though|tho|too|also|bhi))? *$`,
  'u',
);
/** Somebody else in a message that speaks of an allergy: "I have no allergies my wife does". The ways to say it are endless, so any other person will do. */
const somebodyElse = (message: string): boolean => {
  const said = message
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/[^\S\n]+/g, ' ');
  if (!new RegExp(ALLERGY + '|' + ALLERGIC).test(said)) return false;
  const rest = said.replace(DENIAL, ' . ');
  return (
    rest !== said &&
    (new RegExp(`(?<!\\p{L})${PERSON}(?!\\p{L})`, 'u').test(rest) ||
      rest
        .split(/[.,;!?()\n]|\b(?:but|and|though|although|while|lekin|magar|par)\b/)
        .some((c) => !/\b(?:what|which|whatever|if)\b/.test(c) && SOMEBODY_HAS.test(c)))
  );
};
/** Speaks of an allergy, and neither names a food nor denies one. A mere mention of one's own is no such statement. */
export function namesNoFood(message: string): boolean {
  const text = plain(message).replace(OWN, ' that ');
  const more = ownAllergies(message) && !ordinary(text);
  // "I'm not allergic but my kid is"
  if (new RegExp(`${ALLERG}.*\\bbut\\b.*\\b(?:is|are|has|does)$`).test(text.replace(/[.! ]+$/, '')))
    return readRestrictions(message).allergens.length === 0;
  const r = readRestrictions(message);
  if (r.allergens.length) return false;
  if (somebodyElse(message)) return true;
  if (r.denied.length || saysNoFoodAllergy(message)) return false;
  if (more) return true;
  return text
    .split(/[.;!?\n]/)
    .some((s) => ALLERGIC_TO_WHAT.test(withoutDenials(s, [], () => undefined)));
}

/** Said once in a conversation, to somebody who speaks of their allergies when none are known. */
export const noneSaved =
  'No allergies are saved on your profile, so none are applied. To add one, tell me here, for example "I am allergic to peanuts", or save it on your profile.';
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
  /^(?:no|nahi|nahin|(?:save )?mat kar(?:o|na)|nope|nah|no,? thanks|no,? thank you|not now|(?:no[ ,.]+)?(?:don'?t|do not)(?: save(?: (?:it|this|that))?)?(?: (?:to|in|on) (?:my |the )?profile)?)(?:[ ,]+please)?[.! ]*$/;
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
