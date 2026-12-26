import { describe, expect, it } from 'vitest';
import { asAnswer, readRestrictions } from '../../src/genie/restrictions.ts';

// Fifth independent check: sentences written before reading the implementation.
type Row = [text: string, allergens: string];
type DietRow = [text: string, diet: 'veg' | 'jain' | 'eggetarian'];

const plain: Row[] = [
  ['I have a severe peanut allergy', 'peanut'],
  ['Please note I cannot have any dairy products due to an allergy', 'dairy'],
  ['Shrimp is something I am highly allergic to', 'shellfish'],
  ['My allergy is to wheat', 'gluten'],
  ['I suffer from a soya allergy', 'soy'],
  ['Eggs are an allergen for me', 'egg'],
  ['I am very sensitive to sesame, it is a proper allergy', 'sesame'],
  ['I have an intolerance to lactose', 'dairy'],
  ['Cashew nuts are dangerous for me', 'tree_nut'],
];
const hinglish: Row[] = [
  ['mereko peanut se bahut allergy hai yaar', 'peanut'],
  ['mujhe andey se allergy hai', 'egg'],
  ['humko doodh hazam nahi hota', 'dairy'],
  ['machli khate hi mujhe khujli ho jati hai', 'fish'],
  ['mujhe badam akhrot bilkul mana hai, allergy', 'tree_nut'],
  ['jhinga mat dena, mujhe allergy h', 'shellfish'],
  ['meko gluten wali cheez se problem hoti hai', 'gluten'],
  ['allergy hai mujhe soyabean se', 'soy'],
  ['paneer khane se meri tabiyat kharab ho jati hai, allergy hai', 'dairy'],
];
const typos: Row[] = [
  ['i am alergic to peanuts', 'peanut'],
  ['im allergik to milk', 'dairy'],
  ['i have egg alergies', 'egg'],
  ['alergic to prawn', 'shellfish'],
  ['i am allergetic to fish', 'fish'],
  ['allerjic to cashew', 'tree_nut'],
  ['wheat allrgy', 'gluten'],
  ['i am allegric to soy', 'soy'],
  ['peanut allergey', 'peanut'],
  ['mujhe alerji hai doodh se', 'dairy'],
];
const passing: Row[] = [
  [
    'hey can you send two veg thalis and one lassi to my flat, i get allergic to peanuts so tell them, and add extra pickle',
    'peanut',
  ],
  [
    'need dinner before 9, my budget is 600, egg allergy by the way, maybe some north indian',
    'egg',
  ],
  [
    'order the same as last friday but remember cashews make my throat close and keep it under 400',
    'tree_nut',
  ],
  [
    'i was thinking chinese tonight something with noodles though gluten is a problem for me medically',
    'gluten',
  ],
  [
    'one chicken biryani one raita oh wait raita has curd and curd gives me hives so skip that',
    'dairy',
  ],
  ['we are having friends over, get starters, nothing with prawns as i will swell up', 'shellfish'],
  ['get me a sandwich and cold coffee, allergic to mustard btw, send fast', 'mustard'],
  [
    'for lunch something light, not too oily, i have had a soy allergy since childhood, thanks',
    'soy',
  ],
  [
    'pizza for the match tonight, large one, and fyi fish sauce or any fish will put me in hospital',
    'fish',
  ],
];
const others: Row[] = [
  ['my 4 year old breaks out if she has any egg', 'egg'],
  ['ordering for my son who is allergic to groundnut', 'peanut'],
  ['our guest has a prawn allergy', 'shellfish'],
  ['amma cannot take milk, she gets a reaction', 'dairy'],
  ['nani ko kaju se allergy hai unke liye order hai', 'tree_nut'],
  ['my husband is celiac', 'gluten'],
  ['chhote bhai ko machli se allergy hai', 'fish'],
  ['the baby gets swelling from peanut butter', 'peanut'],
  ['my colleague who is coming is allergic to tofu and soya', 'soy'],
];
const reaction: Row[] = [
  ['doctor has told me to strictly avoid peanuts', 'peanut'],
  ['last month i was admitted after eating crab', 'shellfish'],
  ['eggs make my skin break out in red patches', 'egg'],
  ['i start vomiting whenever i drink milk', 'dairy'],
  ['my face swelled up after a walnut brownie, never again', 'tree_nut'],
  ['doctor ne gehu band karwaya hai', 'gluten'],
  ['fish khane ke baad mujhe hospital le jana pada tha', 'fish'],
  ['soy gives me terrible itching', 'soy'],
  ['i carry an injection in case there are groundnuts in my food', 'peanut'],
  ['prawns se mere poore body pe daane nikal aate hain', 'shellfish'],
];
const keepAway: Row[] = [
  ['please leave out the peanuts, it is a medical thing', 'peanut'],
  ['dont put any cashew paste in the gravy, allergy', 'tree_nut'],
  ['keep all dairy away from my order, allergic', 'dairy'],
  ['egg mat daalna, allergy hai', 'egg'],
  ['no prawns anywhere near my food please i am allergic', 'shellfish'],
  ['hold the sesame seeds, i am allergic', 'sesame'],
  ['absolutely zero gluten please, coeliac disease', 'gluten'],
  ['make sure the chef keeps fish off my plate because of my allergy', 'fish'],
  ['bina moongphali ke banana, allergy hai', 'peanut'],
];
const several: Row[] = [
  ['allergic to milk, egg and wheat', 'dairy egg gluten'],
  ['i have allergies: cashew, prawns', 'tree_nut shellfish'],
  ['peanut aur soya dono se allergy hai', 'peanut soy'],
  ['fish and shellfish both make me ill, allergy', 'fish shellfish'],
  ['my kid is allergic to eggs as well as peanuts', 'egg peanut'],
  ['no nuts no dairy, both are allergies', 'peanut tree_nut dairy'],
  ['gluten + lactose intolerant', 'gluten dairy'],
  ['sesame, mustard and peanut allergy', 'sesame mustard peanut'],
  ['doodh, anda, machli - teeno se allergy', 'dairy egg fish'],
];
const midway: Row[] = [
  ['order 2 dosa... actually also i should say i am allergic to peanuts', 'peanut'],
  ['i said egg allergy earlier, add milk to that too', 'egg dairy'],
  ['sorry i meant allergic to cashew not peanut', 'tree_nut'],
  ['one more allergy to note: prawns', 'shellfish'],
  ['also wheat. forgot to mention, allergy', 'gluten'],
  ['and soy too please, same allergy problem', 'soy'],
  ['wait my daughter is also allergic to fish', 'fish'],
  ['ek aur baat, mujhe til se bhi allergy hai', 'til'],
  ['update my allergy, it is eggs now as well', 'egg'],
];
const negation: Row[] = [
  ['not allergic to nuts but allergic to egg', 'egg'],
  ['i have no peanut allergy but i do have a dairy allergy', 'dairy'],
  ['milk is fine, it is wheat i am allergic to', 'gluten'],
  ['mujhe doodh se allergy nahi hai, ande se hai', 'egg'],
  ['no allergy to fish, only to prawns', 'shellfish'],
  ['i am not vegetarian but i am allergic to soy', 'soy'],
  ['nuts are ok for my son, eggs are not, he is allergic', 'egg'],
  ['dont worry about gluten, peanuts are the allergy', 'peanut'],
  ['i am not just intolerant, i am properly allergic to milk', 'dairy'],
];
const emoji: Row[] = [
  ['❌🥛 i am allergic', 'dairy'],
  ['allergic to 🍤', 'shellfish'],
  ['🥚❌ allergy', 'egg'],
  ['peanut allergy 😷🚨', 'peanut'],
  ['⚠️ cashew allergy ⚠️', 'tree_nut'],
  ['🐟 allergy', 'fish'],
  ['no 🥜 pls i will end up in hospital 🏥', 'peanut'],
  ['wheat 🌾 se allergy hai 🙏', 'gluten'],
  ['my kid 👧 is allergic to milk 🥛', 'dairy'],
];
const bare: Row[] = [
  ['iamallergictopeanuts', 'peanut'],
  ['i am allergic to egg send one veg roll and a coke', 'egg'],
  ['bhai dairy allergy hai jaldi bhejo', 'dairy'],
  ['prawn allergy no problem with chicken send biryani', 'shellfish'],
  ['my son allergic cashew order kheer without it', 'tree_nut'],
  ['peanuts allergy', 'peanut'],
  ['allergic gluten', 'gluten'],
  ['soy not allowed for me allergy', 'soy'],
  ['fish allergy hai dhyan dena', 'fish'],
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
  ['emoji', emoji],
  ['no punctuation', bare],
];

const diets: DietRow[] = [
  ['i am vegetarian', 'veg'],
  ['pure veg only please', 'veg'],
  ['main shakahari hoon', 'veg'],
  ['we dont eat non veg at home', 'veg'],
  ['we follow jain food', 'jain'],
  ['jain khana chahiye', 'jain'],
  ['i am jain so no onion or potato', 'jain'],
  ['i am an eggetarian', 'eggetarian'],
  ['i eat eggs but no meat', 'eggetarian'],
  ['my parents are strict vegetarians, order for them', 'veg'],
  // Corrected by the lead from 'veg': refusing meat leaves egg allowed, as in stage2.test.ts ("we don't eat meat").
  ['mai maas machli nahi khata', 'eggetarian'],
];

const answers: Row[] = [
  ['peanuts', 'peanut'],
  ['Milk products', 'dairy'],
  ['eggs only', 'egg'],
  ['prawns and crab', 'shellfish'],
  ['cashew, almond', 'tree_nut'],
  ['gehu', 'gluten'],
  ['machli', 'fish'],
  ['jhinga', 'shellfish'],
  ['moongphali se', 'peanut'],
  ['doodh', 'dairy'],
  ['anda', 'egg'],
  ['akhrot', 'tree_nut'],
  ['mujhe soya se', 'soy'],
  ['I think it is shellfish', 'shellfish'],
  ['to fish', 'fish'],
  ['baingan', 'baingan'],
  ['mushroom', 'mushroom'],
  ['avocado', 'avocado'],
  ['ajinomoto', 'ajinomoto'],
  ['chickpeas', 'chickpeas'],
  ['rajma', 'rajma'],
  ['food colouring', 'colouring'],
  ['til', 'til'],
  ['sarson', 'sarson'],
  ['my daughter has it with milk', 'dairy'],
  ['🥜', 'peanut'],
];
const noFood: string[] = [
  'none',
  'no',
  'nothing as such',
  'koi nahi',
  'kuch nahi',
  'nahi hai',
  'i dont have any allergy',
  'no allergies thanks',
  'all good',
  'not that i know of',
  'skip',
  'haha no bro',
];

const ordinary: string[] = [
  'send one paneer butter masala and two garlic naan',
  'i want a peanut chikki',
  'egg fried rice one plate',
  '2 fish curry rice please',
  'order kaju katli half kilo for diwali',
  'one cold coffee with extra milk',
  'soya chaap tikka bhej do',
  'prawn biryani for dinner',
  'i am at apollo hospital, deliver to the reception',
  'send soup, i have a cold and fever',
  'i have been ill all week, something light like khichdi',
  'my dad is in hospital, i need dinner for myself',
  'the doctor on duty wants 3 coffees',
  'we will share one large pizza between four',
  'can we split the bill',
  'make it less spicy please',
  'no chilli, my kid cannot handle spice',
  'pack the chutney separately',
  'keep the gravy and rice in different boxes',
  'leave the bag at the door',
  'dont ring the bell, baby is sleeping',
  'dont put extra plastic cutlery',
  'no onion on the side salad today',
  'without ice please',
  'how long will delivery take',
  'cancel my last order',
  'where is my food',
  'add one more butter roti',
  'remove the egg roll from the cart',
  'replace the fish tikka with chicken tikka',
  'do you have anything with mushroom',
  'is there a sugar free dessert',
  'i love walnuts, any walnut brownie?',
  'something with cheese for the kids',
  'last time the dal was cold, please send it hot',
  'i am dying for some momos',
  'this biryani is to die for, order again',
  'my stomach is growling, hurry up',
  'order food for a sick friend, maybe idli',
  'get curd rice, my tummy is upset',
  'mera pet kharab hai, curd rice bhej do',
  'office party, 10 veg burgers and 10 cokes',
  'pay by cash on delivery',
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
describe('diets', () => {
  it.each(diets)('%s', (text, diet) => expect(readRestrictions(text).diet).toBe(diet));
});
// OPEN, minor: read as plain vegetarian, so egg dishes are blocked as well.
it.fails('blocks too much: veg hoon par anda kha leta hoon', () =>
  expect(readRestrictions('veg hoon par anda kha leta hoon').diet).toBe('eggetarian'),
);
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
