/** T5: allergies and diets read from the person's own words. No database. */
import { describe, expect, it } from 'vitest';
import {
  asAnswer,
  beyond,
  readRestrictions,
  readSaveAnswer,
  restrictionsIn,
  saveQuestion,
  withoutRemoved,
} from '../src/genie/restrictions.ts';

/** "peanut tree_nut | veg" */
const read = (t: string) => {
  const r = readRestrictions(t);
  return [r.allergens.slice().sort().join(' '), r.diet].filter(Boolean).join(' | ');
};
const table = (rows: Record<string, string[]>) =>
  Object.entries(rows).flatMap(([want, texts]) => texts.map((t) => [t, want] as const));

describe('restricts', () => {
  it.each(
    table({
      peanut: [
        'no peanuts',
        "I'm allergic to peanuts",
        'I’m allergic to peanuts!',
        'im allergic to peanuts and want a pizza',
        'I am severely allergic to peanut oil',
        'allergic to peanuts, show me dosas under 300',
        'alergic to peanuts',
        'I have a peanut allergy',
        'peanut-allergic here',
        'Peanut allergy. Find me a dosa',
        'mujhe peanut se allergy hai',
        'allergies: peanuts',
        'my allergy is peanuts',
        'peanuts make me sick',
        'I get a reaction to peanuts',
        'something without any peanuts please',
        'find a dish that does not contain peanuts',
        'I want peanut-free food',
        'peanut free options?',
        "it's for my son, no peanuts?",
        "I don't want anything with peanuts in it",
        'not only allergic to peanuts',
        "I'm not sure if I'm allergic to peanuts",
        "I'm not allergic to eggs but to peanuts",
        "I'm not allergic to eggs, but I am allergic to peanuts",
        "I'm not allergic to milk. My son can't have peanuts",
        'no allergies except peanuts',
        'no known allergies other than peanuts',
        'I want egg curry but no peanuts',
        'no peanuts because I have an allergy',
        'is this safe for someone allergic to peanuts?',
        'My friend is allergic to peanuts',
        'no thanks, I have a peanut allergy',
        "We can't eat peanut products",
        'avoid peanuts',
        'anything but peanuts',
        '**no peanuts**',
        'no peanuts\nadd a dosa',
        'no peanuts pls',
        "I'm allergic peanuts",
        'I get hives from peanuts',
        "peanuts don't agree with me",
        'stay away from peanuts',
        'does it have peanuts? I am allergic',
      ],
      'peanut tree_nut': [
        "I'm allergic to nuts",
        'no nuts',
        'nut allergy',
        'anything nut free?',
        'show me dishes with no nuts',
      ],
      dairy: [
        "my son can't have milk",
        'my son cant have milk',
        "I'm lactose intolerant",
        'She cannot digest lactose',
        'no paneer please',
        'no dairy, chicken is fine',
        "I'm not allergic to milk but my son is",
        'no milk products',
        "she's not allergic to milk, he is",
        'hold the cheese',
        "milk doesn't suit me",
      ],
      'dairy egg fish': [
        'no fish, eggs or milk',
        'allergic to fish, egg and dairy so find me something',
        'egg, fish and milk allergies',
        'I have allergies to milk & egg / fish',
        'I am allergic to: milk, eggs, fish',
        'Allergies - milk, eggs, fish',
      ],
      fish: [
        'Something filling for dinner, no fish',
        "I don't eat fish",
        'I hate fish',
        'not fish',
      ],
      egg: ['eggless cake', "I don't have a nut allergy, but no eggs please"],
      gluten: ['I am coeliac', 'I have celiac disease', 'gluten intolerance', 'no wheat flour'],
      soy: ["I'm allergic to soy beans"],
      sesame: ["I'm allergic to sesame", 'sesame allergy', 'no sesame'],
      kiwi: ["I'm allergic to kiwi", 'kiwi allergy', 'I am allergic to kiwi and love pizza'],
      penuts: ['allergic to penuts'],
      'kiwi peanut': ['allergic to peanuts and kiwi', 'kiwi and peanut allergy'],
      constructor: ['allergic to constructor'],
      veg: [
        "I'm vegetarian",
        'I am a vegetarian, find me dinner',
        'my wife is vegetarian',
        'we are pure veg',
        'veg only please',
        'only veg food',
        'I only eat veg',
        'pure veg thali',
        'no non-veg',
        "I'm not vegetarian but my wife is",
        'vegetarian',
        'something for a vegetarian',
        'one of us is vegetarian',
        'I want vegetarian food',
        'vegetarian restaurants near me',
      ],
      jain: ["I'm Jain", 'jain food please', 'I am vegetarian and my mother is jain'],
      eggetarian: ["I'm eggetarian", "I don't eat meat", 'no meat'],
      // vegan is vegetarian without dairy and egg
      'dairy egg | veg': ["I'm vegan", 'vegan food please', 'my friend is vegan'],
    }),
  )('%j -> %s', (text, want) => expect(read(text)).toBe(want));
});

describe('does not restrict', () => {
  it.each([
    'peanut chikki please',
    'I want fish',
    'add 2 egg curry',
    'Find me a veg dosa under ₹300',
    'show me veg biryani',
    'I only want veg biryani',
    'non-veg please',
    'non-veg only',
    "I'm non-vegetarian",
    "I'm not vegetarian",
    "I'm not allergic to eggs",
    'I am not allergic to peanuts or milk',
    "I'm no longer allergic to nuts",
    'no allergies',
    'I have no nut allergy',
    "I don't have any allergies",
    "I don't have a peanut allergy",
    'no known food allergies, show me paneer',
    'is this nut free?',
    'Is the second dish dairy-free?',
    'does it have nuts?',
    'is it veg?',
    'which allergens are in this?',
    'no egg curry today', // a dish
    'no butter chicken, thanks',
    "I can't live without cheese",
    'no problem, milk is fine',
    'no limit',
    'no',
    'free delivery',
    'yes, place the order',
    'I have an allergy', // to what? the assistant asks
    'dust allergy',
    'dust allergy, egg curry please',
    "I'm not allergic, eggs are fine",
    'non-veg options please',
    'show me a veg thali',
    'why not fish?',
    'nuts',
    'milk',
    '',
  ])('%j', (t) => expect(read(t)).toBe(''));

  it('says what was denied', () => {
    expect(readRestrictions("I'm not allergic to eggs or nuts").denied).toEqual([
      'egg',
      'peanut',
      'tree_nut',
    ]);
  });
});

it('hostile text stays fast and bounded', () => {
  const t0 = performance.now();
  for (const t of [
    'allergic to '.repeat(160),
    'no nuts, '.repeat(220),
    `allergic to ${Array.from({ length: 300 }, (_, i) => `x${i}`).join(', ')}`,
    'not allergic to eggs '.repeat(90),
    'no nuts allergy '.repeat(120),
    "don't have a ".repeat(150),
    'my a '.repeat(400),
    'i am a an also '.repeat(130),
    'not veg but '.repeat(160),
    ' '.repeat(2000),
    '-'.repeat(2000),
  ])
    expect(readRestrictions(t).allergens.length).toBeLessThan(20);
  expect(performance.now() - t0).toBeLessThan(1500);
});

describe('over a whole conversation', () => {
  it('adds up, keeps the stricter diet, and an "I\'m not allergic" lifts nothing', () => {
    expect(
      restrictionsIn([
        'no nuts',
        "I'm jain",
        "I'm vegetarian",
        "I'm not allergic to nuts",
        'add a dosa',
        'no milk',
      ]),
    ).toEqual({ allergens: ['peanut', 'tree_nut', 'dairy'], diet: 'jain' });
  });
  it.each<[string, string[], string | undefined]>([
    ['remove the chat restrictions', [], undefined],
    ['Please remove all restrictions.', [], undefined],
    ['undo the peanut restriction', ['tree_nut', 'sesame'], 'veg'],
    ['remove the nut restriction', ['sesame'], 'veg'],
    ['remove the sesame and tree nut restrictions', ['peanut'], 'veg'],
    ['remove the diet restriction', ['peanut', 'tree_nut', 'sesame'], undefined],
    ['remove the vegetarian restriction', ['peanut', 'tree_nut', 'sesame'], undefined],
    ['remove the allergy restrictions', [], 'veg'],
  ])('%s', (text, allergens, diet) => {
    const r = restrictionsIn(['no nuts, no sesame', "I'm vegetarian", text]);
    expect(r).toEqual(diet ? { allergens, diet } : { allergens });
    expect(restrictionsIn([text, 'no fish']).allergens).toEqual(['fish']);
  });
  it.each([
    'remove the budget restriction',
    'remove the peanuts',
    'remove the egg restriction',
    'can you remove the peanut restriction if I ask?',
    'forget it',
  ])('%s removes nothing', (text) =>
    expect(withoutRemoved(text, { allergens: ['peanut'], diet: 'veg' })).toBeNull(),
  );
});

it('beyond the profile', () => {
  const p = { allergens: ['egg'], diet: 'veg' as const };
  expect(beyond(p, { allergens: ['egg'], diet: 'eggetarian' })).toBeNull();
  expect(beyond(p, { allergens: ['egg', 'fish'], diet: 'jain' })).toEqual({
    allergens: ['fish'],
    diet: 'jain',
  });
  const q = saveQuestion({ allergens: ['tree_nut', 'sesame'], diet: 'veg' });
  expect(q).toMatch(/only vegetarian dishes; nothing with tree nut; nothing with sesame.*cannot/);
  expect(q).toMatch(/New chats and other apps .* are not covered/);
});

it.each<[string, ReturnType<typeof readSaveAnswer>]>([
  ['save it', 'save'],
  ['Yes, save it to my profile please.', 'save'],
  ['save to my profile', 'save'],
  ['yes', 'yes'],
  ['ok sure', 'yes'],
  ['no', 'no'],
  ['No thanks!', 'no'],
  ["don't save", 'dont'],
  ["No, don't save it", 'dont'],
  ['yes, place the order', null],
  ['place the order', null],
  ['yes, over budget is fine', null],
  ['yes 402', null],
  ['save it and place the order', null],
  ['yes and add a lassi', null],
  ['save me some money', null],
  ["yes, don't save it", null],
  ['please', null],
])('answer %j -> %s', (t, want) => expect(readSaveAnswer(t)).toBe(want));

describe('sentences written after the reader was changed, before it was run on them', () => {
  it.each([
    ['Nuts will send me to hospital', 'peanut'],
    ['shellfish is a no go for me', 'shellfish'],
    ['I have a cashew and dairy allergy', 'tree_nut,dairy'],
    ['My daughter has a milk allergy, order kheer', 'dairy'],
    ['no eggs in anything please', 'egg'],
    ['avoid gluten', 'gluten'],
    ['keep it egg free', 'egg'],
    ['I get itchy when I have prawns', 'shellfish'],
    ['wheat makes me bloated', 'gluten'],
    ['please make sure there are no peanuts', 'peanut'],
    ['I can’t do dairy', 'dairy'],
    ['eggs are off limits', 'egg'],
    ['allergies = peanuts, soy', 'peanut,soy'],
    ['Allergy: egg', 'egg'],
    ['i am allergic to egg & fish!!', 'egg,fish'],
    ['I’m allergic to “fish”', 'fish'],
    ['mujhe kaju se allergy hai', 'tree_nut'],
    ['bina doodh ka khana', 'dairy'],
    ['main machli nahi khati', 'fish'],
    ['I am alergic too peanuts', 'peanut'],
    ['peanut allergic here', 'peanut'],
    ['Allergic: soy', 'soy'],
    ["we can't have any seafood", 'fish,shellfish'],
    ['I must avoid eggs and milk', 'egg,dairy'],
    ['my kid has allergies (egg, milk)', 'egg,dairy'],
    ['allergic to\n- eggs\n- milk', 'egg,dairy'],
    ["I'm allergic to eggs/milk", 'egg,dairy'],
    ['I am allergic to both eggs and fish', 'egg,fish'],
    ['soy gives my son a rash', 'soy'],
    ['Remember that I am allergic to peanuts.', 'peanut'],
    ["I'm vegetarian now", 'veg'],
    ['We are a vegetarian family', 'veg'],
    ['hum log veg hain', 'veg'],
    ['Only vegetarian food please', 'veg'],
    ['no meat please', 'eggetarian'],
    ['no non veg', 'veg'],
    ["I don't eat non-veg", 'veg'],
    ["I'm a jain", 'jain'],
    ['jain khana chahiye', 'jain'],
    ['vegetarian, please', 'veg'],
    ['mai shuddh shakahari hu', 'veg'],
    ["I've been vegan for years", 'veg'],
    ['My allergy list: soy, egg', 'soy,egg'],
    ['Allergy info - I react to milk', 'dairy'],
    ['peanuts and I do not mix, allergy', 'peanut'],
    ['so I have this egg allergy thing', 'egg'],
    ['Hey! Dinner for 2. One person cannot have nuts.', 'peanut'],
    ['no eggs, no milk', 'egg,dairy'],
    ['please no prawns or crab', 'shellfish'],
    ['egg na ho', 'egg'],
    ['bina ande wala cake', 'egg'],
    ['he gets sick from milk', 'dairy'],
    ['Order dal but no butter in it', 'dairy'],
    ['doc said no dairy', 'dairy'],
    ['strictly no fish', 'fish'],
    ['I have an intolerance to lactose', 'dairy'],
    ['anything without gluten', 'gluten'],
    ['is there anything without nuts?', 'peanut'],
    [
      "What can I eat? I'm allergic to milk, wheat, eggs, soy, fish and nuts",
      'dairy,gluten,egg,soy,fish,peanut',
    ],
    ['fish allergy hai mujhe', 'fish'],
    ['peanut mat dena allergy hai', 'peanut'],
    ['maa ko doodh se allergy hai', 'dairy'],
    ['No beef or pork', 'eggetarian'],
    ['I only eat vegetarian', 'veg'],
    ['my wife is a vegetarian', 'veg'],
    ['shuddh shakahari khana', 'veg'],
    ['I am strictly veg', 'veg'],
    ['mein jain hu', 'jain'],
  ])('%j restricts %s', (text, all) => {
    const { allergens, diet } = readRestrictions(text);
    expect([...allergens, diet]).toEqual(expect.arrayContaining(all.split(',')));
  });
  it.each([
    'no allergies, egg biryani please',
    'I have no allergies. Add a fish curry',
    'Not allergic to anything, get me prawns',
    'Which dishes have allergens? show paneer',
    'I do not have an egg allergy',
    'koi allergy nahi, paneer do',
    'Order paneer tikka and naan',
    'no thanks',
    'nahi',
    'nahi chahiye',
    'is the egg curry spicy?',
    'Not only biryani, add raita',
    'I want something like butter chicken',
    'what about milk?',
    'bring me one egg roll',
    'order me the fish curry',
    'send egg biryani to me',
    'show me egg dishes',
    'give me peanut chutney',
    'get me paneer',
    'dahi hai kya',
    'paneer hai?',
    'milk se bana hai?',
    'as well as a lassi',
    'add milk and eggs',
    'my friend is not vegetarian',
    'do you have veg biryani?',
    'Can you cancel my order',
    'it is ill advised',
    'swap the paneer for something else',
    'no more than 300 for fish curry',
    'biryani with egg under 300',
    'I am in pain, order soup',
    'the main dish is veg biryani',
  ])('%j restricts nothing', (text) => {
    expect(readRestrictions(text)).toMatchObject({ allergens: [] });
    expect(readRestrictions(text).diet).toBeUndefined();
  });
  it.each([
    ['peanuts', ['peanut']],
    ['yes, milk and eggs', ['dairy', 'egg']],
    ['no', []],
    ['biryani', []],
    ['peanut chikki', []],
  ])(
    'after a question about allergies, %j is the answer only if it names nothing else',
    (text, all) => {
      expect(readRestrictions(asAnswer(text)).allergens).toEqual(all);
      expect(readRestrictions(text).allergens).toEqual([]);
    },
  );
});
