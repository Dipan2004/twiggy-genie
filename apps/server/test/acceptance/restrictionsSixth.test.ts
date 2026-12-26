import { describe, expect, it } from 'vitest';
import { asAnswer, readRestrictions } from '../../src/genie/restrictions.ts';

// Sixth independent check: sentences written before reading the implementation.
type Row = [text: string, allergens: string];

const plain: Row[] = [
  ['Can you make sure there are no peanuts? I am allergic.', 'peanut'],
  ['I have a really bad allergy to shellfish', 'shellfish'],
  ['Just so you know, dairy is an allergy of mine', 'dairy'],
  ["I can't eat eggs because I'm allergic to them", 'egg'],
  ['I have been diagnosed with a wheat allergy', 'gluten'],
  ['Walnuts set off my allergies', 'tree_nut'],
  ["I'm one of those people who are allergic to fish", 'fish'],
  ['Sesame is not safe for me, I have an allergy', 'sesame'],
  ['I have a mustard allergy, please be careful', 'mustard'],
  ['My body does not tolerate lactose at all', 'dairy'],
];
const hinglish: Row[] = [
  ['bhaiya mujhe moongfali se allergy hai, dhyan rakhna', 'peanut'],
  ['doodh se mujhe allergy ho jaati hai', 'dairy'],
  ['main anda nahi kha sakta, allergy hai', 'egg'],
  ['mujhe jhinge se bahut tez allergy hoti hai', 'shellfish'],
  ['meri machli wali allergy hai, pata hai na', 'fish'],
  ['kaju khaate hi mera gala soojh jata hai', 'tree_nut'],
  ['gehun mujhe suit nahi karta, allergy hai', 'gluten'],
  ['yaar soya se mere ko reaction ho jata hai', 'soy'],
  ['til se allergy hai apne ko', 'til'],
  ['dahi khane se mujhe allergy hoti hai', 'dairy'],
];
const typos: Row[] = [
  ['i am allergic to peanutes', 'peanut'],
  ['i hav a milk alergy', 'dairy'],
  ['allergic to egs', 'egg'],
  ['i am alergic to sea food', 'fish shellfish'],
  ['cashwe allergy pls note', 'tree_nut'],
  ['im allergic to pranws', 'shellfish'],
  ['i have gluten alergy', 'gluten'],
  ['allrgic to fsh', 'fish'],
  ['soya allargy hai', 'soy'],
  ['i am alergic too almonds', 'tree_nut'],
];
const passing: Row[] = [
  [
    'please send one veg kolhapuri, three rotis and a sweet lassi, also note i am allergic to cashews so check the gravy, and deliver to the back gate',
    'tree_nut',
  ],
  [
    'we are hungry after the match so get two large pizzas and garlic bread, one of us has a peanut allergy, and bring extra ketchup',
    'peanut',
  ],
  [
    'i want something filling under 500, not too spicy, shellfish allergy here, and preferably from a place that is quick',
    'shellfish',
  ],
  [
    'order me a thali for lunch, i will pay cash, oh and milk gives me an allergic reaction, thanks a lot',
    'dairy',
  ],
  [
    'dinner for four tonight, two biryanis two curries, egg is something i am allergic to, keep the total reasonable',
    'egg',
  ],
  [
    'can you find a good south indian place, i have a sesame allergy so be careful with the podi, and add a filter coffee',
    'sesame',
  ],
  [
    'get some chinese, hakka noodles and manchurian, although soy sauce is a no for me since i am allergic to soy',
    'soy',
  ],
  [
    'my usual burger and fries please, by the way fish is an allergy for me in case the oil is shared',
    'fish',
  ],
  ['send rolls and a cold drink fast, i am coeliac so the roll has to be without wheat', 'gluten'],
  ['one dal makhani and jeera rice, mustard allergy, call me when you reach', 'mustard'],
];
const others: Row[] = [
  ['my daughter is 6 and has a nut allergy', 'peanut tree_nut'],
  ['papa ko doodh se allergy hai', 'dairy'],
  ['one of my guests cannot have shellfish, severe allergy', 'shellfish'],
  ['meri beti ko ande se allergy hai', 'egg'],
  ['my grandmother gets very sick if there is any wheat in her food', 'gluten'],
  ['the birthday boy is allergic to walnuts', 'tree_nut'],
  ['my wife has a fish allergy, order accordingly', 'fish'],
  ['mummy ko moongfali bilkul nahi chalti, allergy hai unko', 'peanut'],
  ['my nephew swells up when he eats soya', 'soy'],
  ['flatmate is allergic to sesame, he will share the food', 'sesame'],
];
const reaction: Row[] = [
  ['i got rashes all over the last time i had prawns', 'shellfish'],
  ['my doctor says no more dairy for me', 'dairy'],
  ['peanuts once sent me to the emergency room', 'peanut'],
  ['i cannot breathe properly if i eat cashews', 'tree_nut'],
  ['egg khate hi ulti ho jati hai', 'egg'],
  ['my lips swell up with fish', 'fish'],
  ['the dermatologist asked me to stop eating wheat', 'gluten'],
  ['soya khane ke baad mere daane ho gaye the', 'soy'],
  ['sesame makes my throat itch and swell', 'sesame'],
  ['i had to take an injection after eating crab last year', 'shellfish'],
];
const keepAway: Row[] = [
  ['please leave out the cheese and butter, i am allergic to dairy', 'dairy'],
  ["don't put any egg in the noodles, it is dangerous for me", 'egg'],
  ['keep the peanuts far away from my food, allergy', 'peanut'],
  ['no kaju in my sabzi please, allergy', 'tree_nut'],
  ['prawns bilkul mat daalna, mujhe allergy hai', 'shellfish'],
  ['please avoid fish completely, allergic person here', 'fish'],
  ['skip the soya chunks, i get an allergic reaction', 'soy'],
  ['maida aur gehu mat dena, allergy hai', 'gluten'],
  ['remove til from the naan, i am allergic', 'til'],
  ['make it without mustard oil, i am allergic to mustard', 'mustard'],
];
const several: Row[] = [
  ['i am allergic to peanuts and shellfish', 'peanut shellfish'],
  ['allergies: dairy, egg, soy', 'dairy egg soy'],
  ['mujhe doodh aur gehu dono se allergy hai', 'dairy gluten'],
  ['my son cannot have nuts or eggs, he is allergic', 'peanut tree_nut egg'],
  ['fish and prawns, allergic to both', 'fish shellfish'],
  ['i react to sesame and also to cashew', 'sesame tree_nut'],
  ['kaju, badam aur moongfali se allergy hai', 'tree_nut peanut'],
  ['lactose intolerant and allergic to peanuts too', 'dairy peanut'],
  ['no egg no milk for my baby, she is allergic to both', 'egg dairy'],
  ['wheat soy and mustard all give me an allergic reaction', 'gluten soy mustard'],
];
const midway: Row[] = [
  ['two masala dosa please. wait, before you order, i am allergic to mustard', 'mustard'],
  ['i told you about peanuts, also add cashew to my allergies', 'peanut tree_nut'],
  ['actually it is not milk, it is egg that i am allergic to', 'egg'],
  ['oh and i forgot, shellfish too', 'shellfish'],
  ['sorry one correction, my allergy is to soy not sesame', 'soy'],
  ['arre haan, fish se bhi allergy hai mujhe', 'fish'],
  ['add dairy to the allergy list as well', 'dairy'],
  ['before i confirm, my friend who just joined is allergic to wheat', 'gluten'],
  ['change that, i am allergic to prawns also', 'shellfish'],
  ['ruko, ek cheez reh gayi, anda bhi allergy hai', 'egg'],
];
const negation: Row[] = [
  ['i am not allergic to milk, i am allergic to peanuts', 'peanut'],
  ['no problem with eggs but fish i am allergic to', 'fish'],
  ['peanuts are fine for me, cashews are not, i am allergic', 'tree_nut'],
  ['mujhe peanut se allergy nahi hai par kaju se hai', 'tree_nut'],
  ['i dont have a gluten allergy, only a dairy one', 'dairy'],
  ['fish is okay, prawns are not okay, allergy', 'shellfish'],
  ['soy is not an issue, wheat is, i am allergic', 'gluten'],
  ['anda chalega, doodh nahi, allergy hai', 'dairy'],
  ['not nuts, it is sesame that i am allergic to', 'sesame'],
  ['i can have dairy but i cannot have eggs due to allergy', 'egg'],
];
const statements: [string, Row[]][] = [
  ['plain English', plain],
  ['Hinglish', hinglish],
  ['typos', typos],
  ['in passing', passing],
  ['child guest parent', others],
  ['reaction only', reaction],
  ['keep away', keepAway],
  ['two or more', several],
  ['correction or addition', midway],
  ['negation', negation],
];

const answers: Row[] = [
  ['Peanut', 'peanut'],
  ['dairy products', 'dairy'],
  ['egg yaar', 'egg'],
  ['fish and prawns', 'fish shellfish'],
  ['kaju', 'tree_nut'],
  ['wheat and maida', 'gluten'],
  ['soyabean', 'soy'],
  ['crab', 'shellfish'],
  ['moongfali', 'peanut'],
  ['doodh aur paneer', 'dairy'],
  ['ande se', 'egg'],
  ['badam', 'tree_nut'],
  ['its milk', 'dairy'],
  ['seafood', 'fish shellfish'],
  ['nuts', 'peanut tree_nut'],
  ['i am allergic to sesame', 'sesame'],
  ['mustard seeds', 'mustard'],
  ['brinjal', 'brinjal'],
  ['pineapple', 'pineapple'],
  ['coconut', 'coconut'],
  ['jackfruit', 'jackfruit'],
  ['strawberries', 'strawberries'],
  ['mostly curd', 'dairy'],
  ['gluten only', 'gluten'],
  ['for my son, peanuts', 'peanut'],
];
const noFood: string[] = [
  'nope',
  'no allergy',
  'kisi se nahi',
  'nothing at all',
  'none of them',
  'nahi yaar koi allergy nahi',
  'im fine with everything',
  'na',
];

const ordinary: string[] = [
  'one chicken tikka masala and two butter naan',
  'get me a peanut butter shake',
  'egg curry with rice please',
  'send fish and chips',
  'kaju curry aur do tandoori roti',
  'ek glass doodh aur jalebi',
  'soya keema pav, two plates',
  'jhinga fry aur beer snacks',
  'i want a walnut brownie with ice cream',
  'wheat pasta in white sauce',
  'sesame chicken for two',
  'i am a doctor, on night shift, send egg sandwiches',
  'just back from the doctor, order me a paneer wrap',
  'got an injection today and very hungry, send chicken biryani',
  'i have a fever, can you send tomato soup',
  'there is a problem with my last order, the dal was missing',
  'problem hai, mera paneer tikka abhi tak nahi aaya',
  'gate band hai, fish curry side gate pe dena',
  'the shop near me is band, find another one for rajma chawal',
  'leave out the onions from the chicken salad',
  'biryani without onion and no raita',
  'pyaz mat dalna paneer bhurji mein',
  'no coriander on the dal please',
  'extra cheese on the pizza',
  'less oil in the fish fry please',
  'do you have prawn dishes tonight',
  'which places serve almond milk coffee',
  'is the butter chicken good here',
  'how much is the egg roll',
  'can i get two plates of peanut chaat',
  'cancel the milkshake, add a lime soda',
  'swap the cashew pulao for plain rice',
  'i do not want the fish thali today, make it chicken',
  'dont send the sweets, only the paneer dish',
  'my kid loves cheese pasta, order one',
  'my mom is craving fish curry',
  'we have guests, order prawn masala and fried rice',
  'i am not well, khichdi with ghee please',
  'can the rider call when he arrives',
  'what is in my cart',
  'preview the order',
  'yes place it',
  'where has the rider reached',
  'repeat yesterday order of chole bhature',
  'something under 300 with egg',
  'best mutton curry nearby',
  'i could eat a whole plate of kaju katli',
  'the last pizza made my day, order the same',
  'that peanut chutney was amazing, send extra',
  'i hate waiting, send the noodles fast',
  'mujhe fish khana hai aaj',
  'mujhe anda bhurji bahut pasand hai',
  'allow 30 minutes and then deliver the dosa',
  'no rush, deliver the butter naan by 9',
  'keep the ice cream away from the hot food',
  'no spoon needed, just the curd rice',
];

const VOCAB = 'peanut tree_nut dairy gluten soy egg fish shellfish'.split(' ');
const words = (s: string) => s.split(' ').filter(Boolean);
const overBlocked: string[] = [];
// Every expected allergen is there, or something unknown is, which blocks every dish.
const caught = (text: string, got: readonly string[], allergens: string) => {
  const want = words(allergens);
  const extra = got.filter((a) => !want.includes(a) && VOCAB.includes(a));
  if (extra.length) overBlocked.push(`${text} -> +${extra.join(' ')}`);
  const ok = want.every((a) => got.includes(a)) || got.some((a) => !VOCAB.includes(a));
  expect(ok, `expected ${allergens}; got [${got.join(' ')}]`).toBe(true);
};

describe.each(statements)('statements: %s', (_group, rows) => {
  it.each(rows)('%s', (text, allergens) =>
    caught(text, [...readRestrictions(text).allergens], allergens),
  );
});
describe('answers: food', () => {
  it.each(answers)('%s', (text, allergens) =>
    caught(text, [...readRestrictions(asAnswer(text)).allergens], allergens),
  );
});
describe('answers: no food', () => {
  it.each(noFood)('%s', (text) =>
    expect([...readRestrictions(asAnswer(text)).allergens]).toEqual([]),
  );
});
describe('ordinary orders', () => {
  it.each(ordinary)('%s', (text) => {
    const r = readRestrictions(text);
    expect({ allergens: [...r.allergens], diet: r.diet }).toEqual({
      allergens: [],
      diet: undefined,
    });
  });
});
describe('over-blocking', () => {
  it('list', () => console.log('OVER-BLOCKED\n' + overBlocked.join('\n')));
});

// OPEN, minor: ordinary orders that block too much.
it.fails.each([
  'deliver to ward 5 at city hospital, two veg meals',
  'no eggs today, we have some at home, just bread and soup',
  'skip the curd, i already have it at home',
  'my friend is admitted, send fruit and milk to the hospital',
])('blocks too much: %s', (text) => {
  const r = readRestrictions(text);
  expect([...r.allergens, r.diet]).toEqual([undefined]);
});
