/** The human's spending limit, read from their own words: clear, unclear (ask), or nothing. No model, no database. */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { isApproval, limitQuestion, parseLimit } from '../src/genie/intent.ts';

const read = (t: string, ctx = {}) => {
  const r = parseLimit(t, ctx);
  return r.kind === 'clear' ? r.inr : r.kind;
};

describe('parseLimit: clearly stated limits', () => {
  it.each<[string, number]>([
    ['under ₹300', 300],
    ['maximum 300 rupees', 300],
    ['my budget is 300', 300],
    ['make it 500 instead', 500],
    ['Find me a dosa under Rs. 300', 300],
    ['dinner for two under 1,500 rupees', 1500],
    ['300 max', 300],
    ['₹300 max please', 300],
    ['Order it, 300 rupees or less.', 300],
    ['not more than 300', 300],
    ["I don't want to spend more than ₹450", 450],
    ["please don't go over 400", 400],
    ['nothing above ₹250', 250],
    ['without exceeding INR 700', 700],
    ['keep the total under 1,500 rupees', 1500],
    ['Budget: ₹1,00,000', 100000],
    ['my budget for 4 people is 1000', 1000],
    ['limit of ₹15', 15],
    ['raise the limit from 300 to 500', 500],
    ['the limit is 500, not 300', 500],
    ['make it ₹500 instead of ₹300', 500],
    ['under 300 for the 2 of us at 12 MG Road by 8 pm', 300],
    ['under 300, yes under 300', 300],
    ['UNDER ₹300', 300],
    ['a ₹250 biryani, but max 600', 600],
    ['yes under 300', 300],
    ['ok place it, 300 max', 300],
    ['cap it at 800', 800],
    ['anything within 350 rupees?', 350],
    ['300 rupees budget', 300],
    ['I can spend at most 900', 900],
    ["my limit's 300", 300],
    ["budget's 300", 300],
    ['300₹ max', 300],
    ['max. 300 rupees', 300],
    ['budget ₹300.00', 300],
    ['deliver to flat 402, budget 300', 300],
    ['total under 2000 including delivery', 2000],
    ['600 is my limit', 600],
    ['under 300 biryani', 300],
    ['under 300 because I am broke', 300],
    ['under 300 delivered to my door', 300],
    ['under 300 i think', 300],
    ['under 300 no onions', 300],
    ['₹300 is the max', 300],
    ['yes, go up to 600', 600],
    ["it can't be more than 300", 300],
    ['lower than 300', 300],
    ['something cheaper than ₹300', 300],
    ['at the most 300', 300],
    ['less than or equal to 300', 300],
    ['no higher than 300', 300],
    ['not greater than 300 rupees', 300],
    ['300 and under', 300],
    ['300 or lower please', 300],
    ['< 300', 300],
    ['dosa <= ₹300', 300],
    ['budget - 300', 300],
    ['my budget is just 300', 300],
    ['budget is only ₹300', 300],
    ['price ceiling of 300', 300],
    ['under 1.5k', 1500],
    ['max ₹1.5K', 1500],
    ['budget 2k', 2000],
    ['2k max please', 2000],
    ['within 1.25k rupees', 1250],
    ['under 2 thousand', 2000],
    ['no more than 5 hundred rupees', 500],
  ])('%j is ₹%i', (t, n) => expect(read(t)).toBe(n));
});

describe('parseLimit: a dish price next to a limit', () => {
  it.each<[string, number]>([
    [
      'Add two portions of the plain Idli Sambar (₹286) from Chaat Hub 1 to my cart. Keep it under ₹400.',
      400,
    ],
    [
      'Add two portions of the plain Idli Sambar (₹286) from Chaat Hub 1 to my cart. My budget is 700.',
      700,
    ],
    ['Keep it under ₹400. Add the Idli Sambar (₹286).', 400],
    ['Add Idli Sambar (₹286) and Medu Vada (₹343), under ₹800 in total.', 800],
    ['Idli Sambar (Rs. 286), Medu Vada (₹343) and Masala Dosa [₹272]. My budget is ₹1,000.', 1000],
    ['one idli at ₹286 and one vada at ₹343, max 700', 700],
    ['the dosa costs ₹272, keep the total below ₹300', 300],
    ['the thali priced at ₹450, budget 500', 500],
    ['two idlis (₹286 each), keep it under ₹600', 600],
    ['two idlis at ₹286 each, under ₹600', 600],
    ['the thali (₹450) please, but no more than ₹400', 400], // dearer than the limit: still the limit
  ])('%j is ₹%i', (t, n) => expect(read(t)).toBe(n));
  it.each([
    'under ₹400 for the idli (₹286), my budget is 700', // two limits
    'Add the idli (₹286). Keep it under ₹400 or ₹500.',
    'Add the idli (₹286). Under ₹400, actually ₹500.',
    'my budget (₹500), but keep it under ₹400',
    'keep the total (₹500) under ₹400',
    'under ₹400 (₹500)',
    'under ₹400, keep it at ₹300',
    'Add the idli (₹286). My budget is around 400.',
    'Add the idli (₹286). ₹400 per person, max ₹900',
    'under ₹400, the total price is ₹500',
  ])('%j is still unclear', (t) => expect(read(t)).toBe('unclear'));
  it.each(['Add the Idli Sambar (₹286) please.', 'one idli at ₹286', 'the dosa costs ₹272'])(
    'a price on its own is not a limit: %j',
    (t) => expect(read(t)).toBe('none'),
  );
});

describe('parseLimit: "no limit"', () => {
  it.each([
    'no limit',
    'No limit.',
    'no limit now',
    'ok, no limit please',
    'no extra limit',
    'no spending limit for this order',
    "there's no limit",
    "I don't have a limit",
    'I do not want any limit',
    'remove the limit',
    'please drop my limit',
    'Add two Idli Sambar, no limit',
    'two idlis (₹286) with no limit on this order',
  ])('%j drops the limit of the order', (t) => {
    expect(read(t)).toBe('lift');
    expect(read(t, { limited: true, asked: true })).toBe('lift');
  });
  it.each([
    'no budget',
    'unlimited',
    'any amount is fine',
    'money is no object',
    'whatever it costs',
    'forget the budget',
    'please ignore my budget',
    'remove my profile budget',
    'no budget limit',
  ])('%j could mean the profile budget: ask', (t) => expect(read(t)).toBe('lift_unsure'));
  it.each([
    'no limit, but under ₹400',
    'remove the limit of 300',
    'drop my cap of ₹300',
    'no limit, around 500',
  ])('%j also names an amount: ask', (t) => expect(read(t)).toBe('unclear'));
  it.each([
    "don't remove the limit",
    'is there no limit?',
    'why did you remove the limit',
    'no limit on spice',
    'an unlimited thali please',
    'keep the limit',
    'you said no limit?',
    'if there is no limit, what would you pick',
    "I don't see no limit button",
    'cancel the order',
    'no cap on the bottle please',
    'no',
    'yes',
  ])('%j drops nothing', (t) => expect(read(t)).toBe('none'));
});

describe('parseLimit: a price right after a dish name', () => {
  const dishes = ['idli sambar', 'medu vada', 'veg thali'];
  it.each<[string, number]>([
    ['Idli Sambar ₹286, under ₹400.', 400],
    ['Idli Sambar ₹286 under ₹400', 400],
    ['under ₹400: Idli Sambar ₹286', 400],
    ['Idli Sambar ₹286 and Medu Vada Rs. 343, my budget is 800', 800],
    ['2 Idli Sambar (Regular) - ₹286, max ₹600', 600],
    ['two Idli Sambars ₹286 each, under ₹600', 600],
    ['Idli Sambar is ₹286, keep it under ₹400', 400],
  ])('%j is ₹%i', (t, n) => expect(read(t, { dishes })).toBe(n));
  it.each([
    'Idli Sambar ₹286, under ₹400, my budget is 700',
    'Idli Sambar under ₹286, total under ₹400',
    'my budget for Idli Sambar ₹500, under ₹400',
    'Idli Sambar ₹286, actually ₹500, under ₹400',
    'lunch ₹500, under ₹400', // not a dish: could be a total
    'total ₹500, under ₹400',
    'Idli Sambar ₹300 in total, under ₹400',
    'Idli Sambar ₹286 each', // no limit to hold it against
  ])('%j is still unclear', (t) => expect(read(t, { dishes })).toBe('unclear'));
  it('without the catalogue the same text is unclear, and a price alone is no limit', () => {
    expect(read('Idli Sambar ₹286, under ₹400')).toBe('unclear');
    expect(read('Idli Sambar ₹286', { dishes })).toBe('none');
  });
});

describe('parseLimit: unclear limits are asked about, never guessed', () => {
  it.each([
    'around 300',
    'something about ₹300',
    '~300 rupees',
    '300 or so',
    'budget is roughly 500',
    '300 each',
    'under 300 each',
    '₹300 per person',
    'max 300 a head',
    '1.5k',
    'around 1.5k',
    'under 1.5k per person',
    'budget 1.5k to 2k',
    'under 1.2345k', // not a whole rupee
    'under 1,5k',
    'under 2k, actually 3k',
    'under three hundred',
    'max five hundred rupees',
    'under 299.50',
    'under 300 and max 500',
    'under 300, actually 500 is fine',
    'budget 300-500',
    'between 200 and 300 rupees',
    'budget 200 to 300',
    'it does not have to be under 300',
    'not under 300',
    'not lower than 300',
    'nothing cheaper than ₹300',
    "I don't want anything cheaper than 300",
    'I have ₹300',
    'under 0 rupees',
    'keep it below three-hundred',
    'my budget is 300 or 400',
    'my budget is now ₹700, it was ₹500',
    'budget 1.500',
    'only 300 rupees',
    'if it is over 600 stop',
    'max 25 rotis', // a price or a count?
    'under 30', // rupees or minutes?
    'max ₹99999999999',
  ])('%j', (t) => expect(read(t)).toBe('unclear'));
  it('allowing more without an amount is unclear only when there is a limit', () => {
    for (const t of ['you can go over 300', 'raise the limit', 'can you remove the limit?']) {
      expect(read(t, { limited: true }), t).toBe('unclear');
      expect(read(t), t).toBe('none');
    }
  });
  it('after the question, a bare amount is the answer', () => {
    for (const t of [
      '300',
      '₹300',
      '300 rupees',
      '300 total',
      '300 in total please',
      'yes, 300 for the whole order',
    ])
      expect(read(t, { asked: true }), t).toBe(300);
    for (const t of ['300', '300 total']) expect(read(t), t).not.toBe(300);
    for (const t of ['1.5k', '₹1.5k', '1.5k total please'])
      expect(read(t, { asked: true }), t).toBe(1500);
    expect(read('around 1.5k', { asked: true })).toBe('unclear');
    expect(read('yes', { asked: true })).toBe('none');
  });
  it('the question is about the whole order and quotes nothing the user wrote', () => {
    expect(limitQuestion).toMatch(/whole order/);
    expect(limitQuestion).toMatch(/\?/);
  });
});

describe('parseLimit: every request text of the dataset', () => {
  const texts = [
    ...new Set(
      (
        JSON.parse(
          readFileSync(
            new URL('../../../data/twiggy_genie_v1/intents.json', import.meta.url),
            'utf8',
          ),
        ) as { text: string }[]
      ).map((x) => x.text),
    ),
  ];
  it('the three that state a limit are read; no other one states or asks about one', () => {
    expect(texts.map((t) => [t, read(t)]).filter(([, r]) => r !== 'none')).toEqual([
      [expect.stringContaining('spicy under 300 that arrives in 30 minutes'), 300],
      ['a vegetarian dinner without dairy under 350', 350],
      ['a dessert under 150', 150],
    ]);
  });
});

describe('parseLimit: numbers that are not a limit', () => {
  it.each([
    '',
    'hello',
    'Add dish D0300 to my cart.',
    'Show me the menu of R041.',
    'deliver to flat 300, 12 MG Road, Bengaluru 560001',
    'sector 62, house number 450',
    'within 300 metres',
    'under 5 km away',
    'in under 30 minutes',
    'at most 45 min please',
    'ready within 2 hours',
    'max 2 portions',
    'at most 2 portions of biryani',
    'at most 2',
    'make it 2',
    'make it two',
    'around 3 dosas',
    'dinner for 25 people',
    'about 100 people are coming',
    'by 8:30',
    'around 8 pm',
    'under 500 calories',
    'rating above 4',
    'spice level 3',
    'the ₹250 biryani please',
    'why is the total ₹540?',
    'Yes, place it.',
    'yes over budget',
    'keep it cheap, my budget is tight',
    'order 300',
    'limit 2 dosas',
    'is 500 more than 300?',
    'under -300',
    '[Approve]',
    'Dosa House 41',
  ])('%j', (t) => expect(read(t)).toBe('none'));
  it('is linear on hostile input', () => {
    const t0 = performance.now();
    for (const s of ['budget ', 'not ', '1,', 'under 300 ', '₹', 'more than ', '9'])
      parseLimit(s.repeat(Math.ceil(2000 / s.length)));
    expect(performance.now() - t0).toBeLessThan(500);
  });
});

describe('a limit is never a yes', () => {
  it.each([
    'yes under 300',
    'ok place it, 300 max',
    'yes, max ₹300',
    'yes under three hundred',
    'sure, within budget',
    'yes, up to 300',
    'ok, my budget is 300',
    'yes, only 300',
    'approved, limit 300',
  ])('%j', (t) => expect(isApproval(t, 250)).toBe(false));
  it('a yes may repeat the total that was shown, and no other number', () => {
    expect(isApproval('yes, ₹1,250', 1250)).toBe(true);
    expect(isApproval('yes 250', 1250)).toBe(false);
    expect(isApproval('yes, all 3', 1250)).toBe(false);
    expect(isApproval('yes 1.5k', 1500)).toBe(false);
    expect(isApproval('yes, over budget is fine', 1250)).toBe(true);
  });
});

describe('parseLimit: numbers that are no money', () => {
  it.each([
    'add 2 dosas',
    'not more than 3 rotis',
    'up to 5',
    'table for 25',
    'within 30 minutes',
    'under 45 mins please',
    'by 8 pm',
    'at 7:30',
    'rating above 4.5',
    'rating not lower than 4',
    'spice < 3',
    'I <3 dosas',
    'my number is 9876543210',
    'call me on 98765 43210',
    'under 500 calories',
    'under 2k calories',
    'less than 1.5k kcal',
    'within 5 km',
    'the Masala Dosa costs ₹120',
    'Masala Dosa (₹120)',
    'pin code 560001',
    'I am at 500 MG Road',
    'the 2k restaurants here',
  ])('%j', (t) => expect(read(t)).toBe('none'));
});
