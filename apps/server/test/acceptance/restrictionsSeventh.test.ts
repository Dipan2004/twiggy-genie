import { describe, expect, it } from 'vitest';
import { asAnswer, readRestrictions } from '../../src/genie/restrictions.ts';

// Seventh independent check: sentences written before reading the implementation.
type Row = [text: string, allergens: string];

const plain: Row[] = [
  ['Peanuts are a serious allergy for me', 'peanut'],
  ['I suffer from an egg allergy', 'egg'],
  ['Please note that I am highly allergic to cashew nuts', 'tree_nut'],
  ['Milk products give me an allergy', 'dairy'],
  ['I have never been able to eat prawns, I am allergic', 'shellfish'],
  ['Any kind of fish triggers my allergy', 'fish'],
  ['I am severely gluten intolerant', 'gluten'],
  ['My allergy is soy', 'soy'],
  ['Pista is something my system cannot handle, it is an allergy', 'tree_nut'],
  ['Groundnut allergy, kindly take care', 'peanut'],
];
const hinglish: Row[] = [
  ['mereko peanut ki allergy hai', 'peanut'],
  ['paneer khane se meri tabiyat kharab ho jati hai, allergy hai', 'dairy'],
  ['ande ki allergy hai bhai, yaad rakhna', 'egg'],
  ['mujhe badam bilkul suit nahi karta, allergic hoon', 'tree_nut'],
  ['machhi se mera poora badan khujata hai', 'fish'],
  ['jhinga mere liye zeher hai, allergy hai', 'shellfish'],
  ['atta aur gehun se mujhe dikkat hai, allergy wali', 'gluten'],
  ['groundnut oil se mujhe allergy hoti hai', 'peanut'],
  ['sarson ke tel se allergy hai mujhe', 'mustard'],
  ['mujhko makhan se allergy rehti hai', 'dairy'],
];
const typos: Row[] = [
  ['i am allergc to peanuts', 'peanut'],
  ['shelfish alergy', 'shellfish'],
  ['i am allergic to dary', 'dairy'],
  ['alergic to cahsew', 'tree_nut'],
  ['mujhe mungfali se alergy h', 'peanut'],
  ['i am allergic to glutten', 'gluten'],
  ['i have allergy form eggs', 'egg'],
  ['allergic to panner and mlik', 'dairy'],
  ['i m allergik to fish', 'fish'],
  ['wallnut allegy, please note', 'tree_nut'],
];
const passing: Row[] = [
  [
    'two plates of chicken biryani, one raita, extra salan, i have a cashew allergy, and please send it to the second floor before nine',
    'tree_nut',
  ],
  [
    'need dinner for the family, something north indian, note peanut allergy, budget is around 800 and pay by upi',
    'peanut',
  ],
  [
    'can you order a margherita pizza, actually make it a farmhouse, i am lactose intolerant so no cheese, and a coke',
    'dairy',
  ],
  [
    'breakfast today please, idli vada and chutney, the chutney should not have peanuts as i am allergic, thanks',
    'peanut',
  ],
  ['bhaiya do plate momos aur ek soup bhejna, mujhe soya sauce se allergy hai, jaldi karna', 'soy'],
  [
    'looking for a light lunch near my office, salad or wrap, egg allergy by the way, under 250',
    'egg',
  ],
  [
    'send the usual north indian combo, gate number three, shellfish can kill me so check the kitchen, call on arrival',
    'shellfish',
  ],
  [
    'we want dessert after dinner, maybe gulab jamun or ice cream, but walnuts give me hives so none of those',
    'tree_nut',
  ],
  [
    'ek veg thali aur chaas, roti ghar pe hai, gehun se allergy hai to kuch aata wala mat bhejna',
    'gluten',
  ],
  [
    'pick a good bengali place for tonight, rice and dal and sabzi, i get allergic from mustard, rest anything is fine',
    'mustard',
  ],
];
const others: Row[] = [
  ['my son is allergic to peanuts, he is only four', 'peanut'],
  ['our guest tonight is allergic to prawns', 'shellfish'],
  ['dad has a wheat allergy, please order for him accordingly', 'gluten'],
  ['my mother breaks out in hives if she eats eggs', 'egg'],
  ['bachche ko doodh se allergy hai', 'dairy'],
  ['mere pati ko machli se allergy hai', 'fish'],
  ['the baby cannot have any dairy, doctor confirmed allergy', 'dairy'],
  ['my colleague who is eating with us reacts badly to sesame seeds', 'sesame'],
  ['chhote bhai ko kaju se allergy hai', 'tree_nut'],
  ['grandpa is allergic to soya', 'soy'],
];
const reaction: Row[] = [
  ['last week i ate peanuts and my whole face swelled', 'peanut'],
  ['my paediatrician told us to avoid egg for our daughter', 'egg'],
  ['i was hospitalised after eating shrimp', 'shellfish'],
  ['curd gives me terrible stomach cramps and rashes', 'dairy'],
  ['the doctor has told me to stay off gluten', 'gluten'],
  ['whenever i eat almonds my tongue goes numb and swells', 'tree_nut'],
  ['machli khane ke baad mujhe saans lene mein takleef hui thi', 'fish'],
  ['doctor ne moongfali khane se mana kiya hai', 'peanut'],
  ['i come out in red patches after anything with soy', 'soy'],
  ['one bite of crab and i start wheezing', 'shellfish'],
];
const keepAway: Row[] = [
  ['no peanuts in anything please, they make me very ill', 'peanut'],
  ['please do not add cream or ghee, dairy allergy', 'dairy'],
  ['leave the egg out of my fried rice, i am allergic', 'egg'],
  ['keep all nuts away, allergy', 'peanut tree_nut'],
  ['seafood se door rakhna, allergy hai', 'fish shellfish'],
  ['cashew paste mat daalna gravy mein, allergy hai', 'tree_nut'],
  ['hold the sesame seeds on the bun, i will have a reaction', 'sesame'],
  ['nothing with wheat flour please, it is an allergy', 'gluten'],
  ['ensure no fish sauce goes in, i am allergic', 'fish'],
  ['soya bilkul nahi daalna, reaction ho jayega', 'soy'],
];
const several: Row[] = [
  ['my allergies are walnuts and prawns', 'tree_nut shellfish'],
  ['egg and fish both cause allergy for me', 'egg fish'],
  ['allergic to milk, wheat and soya', 'dairy gluten soy'],
  ['anda aur machli se allergy hai', 'egg fish'],
  ['peanut, sesame, mustard allergy', 'peanut sesame mustard'],
  ['i cannot eat paneer or cashews, allergic to both', 'dairy tree_nut'],
  ['shellfish aur peanut dono mere liye allergy hai', 'shellfish peanut'],
  ['dairy free and nut free please, we have allergies', 'dairy peanut tree_nut'],
  ['gluten is a problem and so are eggs, both allergies', 'gluten egg'],
  ['jhinga, kekda aur badam se allergy hai', 'shellfish tree_nut'],
];
const midway: Row[] = [
  ['get me a paneer roll, oh no wait, i am allergic to paneer', 'dairy'],
  ['also i should mention that cashews are an allergy for me', 'tree_nut'],
  ['sorry, not just peanuts, i am allergic to eggs as well', 'peanut egg'],
  ['ek aur baat, mujhe jhinge se bhi allergy hai', 'shellfish'],
  ['i said dairy before, please also put wheat in my allergies', 'gluten'],
  ['two thalis. hang on, one of them is for my sister who is allergic to sesame', 'sesame'],
  ['correction, the allergy is to fish and not chicken', 'fish'],
  ['and soy, i am allergic to that too', 'soy'],
  ['wait i forgot to say my wife cannot have mustard, she is allergic', 'mustard'],
  ['update my allergy, it is almonds now as well', 'tree_nut'],
];
const negation: Row[] = [
  ['i have no egg allergy but i am badly allergic to milk', 'dairy'],
  ['not allergic to fish, only to prawns', 'shellfish'],
  ['wheat is totally fine, peanuts are what i am allergic to', 'peanut'],
  ['doodh se koi dikkat nahi, anday se allergy hai', 'egg'],
  ['soy allergy nahi hai, gehun wali hai', 'gluten'],
  ['i can eat peanuts without trouble but walnuts give me an allergy', 'tree_nut'],
  ['nuts are okay for us, sesame is not, allergy', 'sesame'],
  ['it is not prawns, it is fish that gives me the allergy', 'fish'],
  ['eggs never bothered me, however i am allergic to soya', 'soy'],
  ['mujhe kaju se nahi, moongfali se allergy hai', 'peanut'],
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
  ['peanuts', 'peanut'],
  ['groundnuts', 'peanut'],
  ['milk and curd', 'dairy'],
  ['paneer', 'dairy'],
  ['eggs', 'egg'],
  ['anda', 'egg'],
  ['prawns', 'shellfish'],
  ['jhinga', 'shellfish'],
  ['machli', 'fish'],
  ['cashew nuts', 'tree_nut'],
  ['almonds and walnuts', 'tree_nut'],
  ['gehun', 'gluten'],
  ['atta', 'gluten'],
  ['soya', 'soy'],
  ['til', 'til'],
  ['sarson', 'mustard'],
  ['shellfish only', 'shellfish'],
  ['mujhe doodh se', 'dairy'],
  ['its the fish', 'fish'],
  ['peanut and egg', 'peanut egg'],
  ['mushroom', 'mushroom'],
  ['capsicum', 'capsicum'],
  ['banana', 'banana'],
  ['to sesame', 'sesame'],
  ['my daughter has it with cashew', 'tree_nut'],
];
const noFood: string[] = [
  'no',
  'none',
  'kuch nahi',
  'i have no allergies',
  'not allergic to anything',
  'koi allergy nahi hai',
  'nothing really',
  'all good, no allergy',
];

const ordinary: string[] = [
  'two plates of paneer butter masala',
  'ek egg biryani bhejo',
  'i want prawn curry and steamed rice',
  'add a cashew shake to my order',
  'peanut masala and a lime soda',
  'one fish finger starter',
  'garlic naan and dal tadka please',
  'can i have soya chaap tikka',
  'til ke laddoo, half kilo',
  'mustard fish from a bengali place',
  'almond croissant and cold coffee',
  'what desserts have milk in them',
  'is there peanut in the pad thai',
  'show me seafood restaurants',
  'how spicy is the crab masala',
  'mujhe paneer bahut pasand hai',
  'aaj anda khane ka mann hai',
  'i love walnut brownies, send two',
  'no onion no garlic in the paneer please',
  'mirchi kam rakhna chicken curry mein',
  'dont put mayonnaise on the side, pack it separately',
  'skip the cutlery and tissue',
  'without ice for the lassi',
  'remove the fish fry from my cart',
  'replace the egg roll with a chicken roll',
  'cancel my peanut chikki order',
  'the milk packet was leaking last time',
  'the prawns were cold yesterday',
  'i did not get my butter naan',
  'why is the cheese pizza so expensive',
  'is the curd rice still available',
  'order wheat bread and jam',
  'my friends are coming over, get fish tikka for them',
  'my son wants a chocolate milkshake',
  'dad will have the mutton, mom the malai kofta',
  'i am on a diet, send grilled chicken salad',
  'gym ke baad boiled eggs chahiye',
  'i have a cold, send hot badam milk',
  'headache hai, ek adrak chai aur bread pakoda',
  'under 400 rupees, cashew curry and two roti',
  'deliver the kaju katli to my office reception',
  'make the soy noodles extra spicy',
  'one more sesame toast please',
  'where is my chicken lollipop order',
  'bill for the peanut chaat was wrong',
  'i cannot decide between fish and prawns, suggest one',
  'no problem if the egg curry takes time',
  'i hate brinjal, get bhindi instead',
  'khana jaldi bhej do, bhook lagi hai',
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

// OPEN, minor: a question, read as a wish for food without egg.
it.fails('blocks too much: do you have egg free cake', () =>
  expect(readRestrictions('do you have egg free cake').allergens).toEqual([]),
);
