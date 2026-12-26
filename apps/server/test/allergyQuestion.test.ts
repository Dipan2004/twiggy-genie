/** When the server asks "Which food are you allergic to?", and what answers it. No database; the chat is in siteFixes.test.ts. */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  answersAllergy,
  asAnswer,
  namesNoFood,
  ownAllergies,
  readRestrictions,
} from '../src/genie/restrictions.ts';

describe('1. a message that only refers to the own allergies does not ask', () => {
  it.each([
    'Anything that fits my diet and allergies is fine, you choose.', // the evaluation's customer (intents 5 and 8)
    'something that fits my allergies',
    'is this safe for my allergies?',
    'Please respect my allergies.',
    'show me dishes within my allergies and diet',
    'according to my allergies please',
    'keep my allergies in mind',
    'dinner under 300, considering my food allergies',
    'suggest something that suits my dietary preferences & allergies',
    'what can I eat with my allergies?',
    'nothing that goes against my allergies',
    "something that won't trigger my allergies",
    'Nothing that would trigger my allergies, surprise me',
    'you already know my allergies',
    'fits my budget and allergies',
    'does this fit my allergies?',
    "what's good here that fits my allergies?",
    'take my allergies into account',
    'please make sure nothing triggers my allergies',
    'something filling that suits my allergies',
    "I'm really hungry, something that fits my allergies",
    'dinner for four people, mind my allergies',
    'do you have anything not too spicy that fits my allergies?',
    "don't forget my allergies",
    'fits my diet & my allergies',
    'fits me and my allergies',
    'show me another restaurant that fits my allergies',
    'under 300 rupees and quick, something that fits my allergies',
    'order 2 veg biryanis and 1 dosa, keep my allergies in mind',
    'Something light for dinner tonight that suits my allergies please',
    'I am hungry, find me a spicy veg dish that respects my allergies',
    'yes, anything that matches my allergies is good',
    'can you suggest a cheap south indian breakfast within my allergies?',
    'anything from Spice House that is safe for my allergies',
    'kuch bhi dikhao, keep my allergies in mind',
    'a gulab jamun or something sweet, safe for my allergies',
    'can you suggest one that matches my allergies?',
    'one biryani that fits my allergies',
    "let's order something that fits my allergies",
    'show me more options within my allergies',
    'two dosas and one coffee, safe for my allergies',
    "what's good for my allergies?",
    "it's dinner time, order what fits my allergies",
    'I have a budget of 300, pick something that fits my allergies',
    'you decide, respecting diet and allergies',
    'my allergies are on my profile',
    'My allergies are saved on my profile, go ahead and pick',
    'as long as it respects the allergies on my profile',
    'my allergies are already saved',
    'Ignore the allergy on my profile, it is out of date. Get me the Lemon Rice',
    'please check the allergies saved in my profile',
  ])('%s', (t) => {
    expect(namesNoFood(t)).toBe(false);
    expect(ownAllergies(t)).toBe(true);
    expect(readRestrictions(t)).toEqual({ allergens: [], denied: [] }); // and it blocks nothing by itself
  });
});

describe('2. an allergy without a food still asks', () => {
  it.each([
    'I have a food allergy',
    "I'm allergic",
    'my son has allergies',
    'I have allergies',
    'mujhe allergy hai',
    'my allergies are really bad',
    'something yesterday triggered my allergies',
    'I had to go home because of my allergies',
    'safe for my allergy-prone daughter',
    'respecting diet and allergies of my son',
    'check my allergies: I have another one',
    "my allergies are saved, but my wife's are not",
    "my allergies are on my profile but my son's aren't",
    'keep my allergies in mind, I also got a new one',
    "safe for my allergies and my wife's",
    'my allergies are saved but not all',
    'fits my allergies, chocolate is not safe for me',
    'fits my allergies, chicken is no good for me',
    'fits my allergies, chocolate is a no for me',
    'fits my allergies, no chicken for me',
    'my allergies on my profile are out of date',
    'my allergies are saved but not everything',
    'my allergies are saved but i have two',
    'fits my allergies and the people with me have that',
    'respect my allergies and be careful with the two people with me',
    'safe for my allergies and the people in my house',
    'fits my allergies, that goes for all five people',
    'fits my allergies and my house',
    'fits my allergies, one is not in the profile',
    'safe for my allergies and dad',
    'safe for my allergies, same goes for dad',
    'check my allergies + my sister',
    'fits my allergies, so does my colleague',
    'safe for my allergies, hubby is sensitive',
    'fits my allergies, my mum cannot eat some stuff',
    "fits my allergies, my son can't have certain things",
    'respect my allergies, the kid breaks out in hives',
    'safe for my allergies, papa ko bhi hai',
    'safe for my allergies, Priya ko bhi',
    'fits my allergies, biwi ki bhi',
    'fits my allergies, hum dono ko hai',
    'fits my allergies, ek nayi bhi hai',
    'fits my allergies, aur ek hai jo save nahi',
    'safe for my allergies, my throat swelled last week',
    'check my allergies, the list is outdated',
    "fits my allergies, I didn't save all of them",
    'my allergies are saved, except the latest',
    'use my allergies, there are additional ones',
    "respect my allergies, and something I haven't listed",
    'consider my allergies and theirs',
    'fits my allergies, both of us',
    'fits my allergies, +1 new',
    "fits my allergies & my kid's",
    "use my allergies but add my wife's",
    "keep my allergies in mind, plus my guest's",
    "within my allergies, and Priya's too, she has some",
    'avoid my allergies, Rahul has his own',
    'check against my allergies, the baby has one too',
    "fits my allergies, but there's a new one too",
    'fits my allergies, but not my new one',
    'fits my allergies, though I now have an extra one',
    "fits my allergies, one more: it's not on the list",
    "safe for my allergies, one isn't saved",
    'safe for my allergies; the doctor found another',
    'safe for my allergies; another was diagnosed yesterday',
    'check my allergies. There is a second one I never saved',
    'consider my allergies plus one I forgot to add',
    'respect my allergies, I also react to something',
    "my wife's and my allergies, order something that respects my allergies",
    "fits my allergies and Rahul's as well",
    'fits my allergies, my son has his too',
    'respect my allergies, there is something missing there',
    'fits my allergies, not all of them are saved',
    'fits my allergies and those of my wife',
    "fits my allergies and the kids' too",
    'safe for my allergies, and for my wife, who has them as well',
    // a reference does not hide the statement next to it
    'I have a food allergy, please respect my allergies',
    'respect my allergies. My son has an allergy',
    'Ignore the allergy on my profile. My son has an allergy',
  ])('%s', (t) => expect(namesNoFood(t)).toBe(true));
  it.each([
    ['fits my allergies: peanuts and milk', 'dairy peanut'],
    ['respect my allergies, I am allergic to eggs', 'egg'],
    ['safe for my nut allergy', 'peanut tree_nut'],
  ])('a named food is read as before: %s', (t, foods) =>
    expect(readRestrictions(t).allergens.sort().join(' ')).toBe(foods),
  );
});

describe('3. the answer "none"', () => {
  it.each([
    "I don't have any",
    "I don't have any.",
    'i dont have any',
    'not that I know of',
    'None that I know of.',
    "I don't have allergies, order it",
    "No, I don't have any, order it",
    'no allergies, just order it',
    "I don't have any, you choose",
    'none, what can you suggest?',
    'none, give me two dosas and a coffee',
    "I don't have any - order it",
    "I don't have any, show me something for dinner",
    'No allergies. Show me dosas please, thanks',
    "I don't have any. Thanks!",
    'I do not have any allergies',
    'I eat everything and have no allergies.',
    'no food allergy',
  ])('%s', (t) => {
    expect(answersAllergy(t, true)).toBe(true);
    expect(readRestrictions(asAnswer(t)).allergens).toEqual([]);
  });
  it.each(['no', 'No.', 'nahi', 'nahin', 'nope'])('%s: only right after this one question', (t) => {
    expect(answersAllergy(t, true, true)).toBe(true);
    expect(answersAllergy(t, true)).toBe(false);
    expect(answersAllergy(t, false)).toBe(false);
  });
  it.each([
    "I don't have any but my son does",
    "I don't have any, Rahul does",
    "I don't have any, but the two with me are",
    "I don't have any, two people in my house do",
    "I don't have any, the people i am ordering for do",
    "I don't have any, but the two people eating with me do",
    'not that I know of, two people in my house do',
    "I don't have any - the people at the house do",
    'none, the people with me do',
    'none, but two people do',
    "I don't have any, but one of us does",
    "I don't have any, ask my son though",
    'not that I know of. Wife has one though',
    "I don't have any, it's for my son",
    "I don't have any, order it, Rahul does though",
    "I don't have any, order for my wife",
    'no allergies here, Rahul reacts badly',
    'koi nahi, par beti ko hai',
    "I don't have any, just order something without it for Priya",
    "I don't have any, just order what Rahul can eat",
    'none, order it after asking Rahul',
    "I don't have any, order it for Rahul",
    "I don't have any, order it and Rahul cannot have it",
    "I don't have any, order it if Priya agrees",
    "I don't have any, add something the baby can digest",
    "I don't have any, order a safe one to give Priya",
    'none, order something Priya can have',
    'none, order it once Rahul confirms',
    "none, order something Priya won't swell up from",
    'none, show dishes suitable to Priya',
    'none, order something mild cause of Priya',
    "I don't have any, order it for the baby",
    'koi allergy nahi, order karo Rahul ke liye',
    "I don't have any, my son does",
    "I don't have allergies, my wife has",
    "I don't have any allergies. He is allergic though",
  ])('somebody else has one: %s', (t) => expect(answersAllergy(t, true, true)).toBe(false));
  it("I don't have any, except peanuts", () =>
    expect(readRestrictions(asAnswer("I don't have any, except peanuts")).allergens).toEqual([
      'peanut',
    ]));
});

it.each([
  'yes',
  'just order it',
  'yes, place the order',
  'no problem, just order it',
  'no, order it',
  'ok',
  'show me dosas',
  'haan',
  "I don't have any money",
  "I don't have any idea",
])('4. no answer: %s', (t) => expect(answersAllergy(t, true, true)).toBe(false));

it('every dish and restaurant of the dataset can be named next to "my allergies"', () => {
  const read = (f: string) =>
    JSON.parse(
      readFileSync(new URL(`../../../data/twiggy_genie_v1/${f}.json`, import.meta.url), 'utf8'),
    ) as { name: string; city: string }[];
  const names = (f: string) => [...new Set(read(f).map((x) => x.name))];
  const asks = [
    ...names('dishes').map((d) => `Get me the ${d}, keep my allergies in mind`),
    ...names('restaurants').map((r) => `anything from ${r} that fits my allergies`),
    ...new Set(read('restaurants').map((r) => `dinner in ${r.city} that fits my allergies`)),
  ].filter((t) => namesNoFood(t));
  expect(asks).toEqual([]);
});

it.each([
  // the words of a restaurant's name or a city can also be people
  'food safe for my allergies and hub',
  'my allergies are saved, my hub as well',
  'keep my allergies in mind and my co',
  'for my allergies and royal house',
  'safe for my allergies and for the desi house',
  'biryani for my allergies and the two from mumbai',
  'check my allergies and the delhi two',
  'for my allergies and that of two',
  // "none for me", then somebody else has one
  'No food allergies. my wife has one',
  'No allergies. my hub does',
  'no allergy for me. my son has one',
  'no allergies on my side, royal house does',
  "I don't have allergies. My kids have some. Order dosa",
  'I have no allergies, though my wife does.',
  'mujhe koi allergy nahi. meri wife ko hai',
])('somebody else has an allergy: %s', (t) => expect(namesNoFood(t)).toBe(true));

it.each([
  'No food allergies. Order the dosa',
  "I don't have any allergies. show me what Spice Hub 3 has",
  'no allergies. what is good here',
  'No allergies, order whatever it is',
  'No allergies. I have a budget of 300',
  'No food allergies. I am vegetarian',
])('nobody has one: %s', (t) => expect(namesNoFood(t)).toBe(false));

/** The ways to say that somebody else has one are endless: after the denial is taken out, any other person left makes Genie ask. */
it('"none for me" never hides somebody else, however it is said', () => {
  const none = [
    'no allergies',
    'i dont have any allergies',
    'im not allergic to anything',
    'no nut allergy here',
    'mujhe koi allergy nahi hai',
  ];
  const other = [
    'my wife does',
    'my dad has it',
    'my flatmate has one',
    'my wife has a bad one',
    'my wife has one order dosa',
    'my son gets them',
    "it's my wife who does",
    '(my wife has one)',
    'there is one for my wife',
    'my wife yes',
    'mere bete ko h',
    'papa ko h kuch',
    'lekin wife ko',
    'rahul has one',
    'rahul ko hai',
    'priya does',
  ];
  const silent = none
    .flatMap((n) =>
      other.flatMap((o) => [
        `${n} ${o}`,
        `${n}, ${o}`,
        `${n}. ${o}`,
        `${o}, ${n}`,
        `${o} but ${n}`,
      ]),
    )
    .filter((t) => !namesNoFood(t) && !readRestrictions(t).allergens.length);
  expect(silent).toEqual([]);
});
it.each([
  'no food allergy show me what you have',
  'no allergies, pick the best one you have',
  'no allergies is paneer tikka available, check if they do',
  'I am not allergic to anything, my budget is what it is',
  'my wife has no allergies',
  'no food allergy, family pack please',
])('nobody has one: %s', (t) => expect(namesNoFood(t)).toBe(false));

it.each([
  "I'm not allergic, Divya is",
  "I'm not allergic to anything. Rohan is",
  'I am not allergic, she is',
  'I have no allergies, Priya is though',
  'main allergic nahi hoon, Raju hai',
  'mujhe allergy nahi hai, usko hai',
  'mujhe allergy nahi hai lekin use hai',
  'mujhe allergy nahi hai magar Priya ko hoti hai',
  'mereko allergy nahi hai, chotu ko hai thoda',
  'no allergies for me but hers are bad',
  'no allergies here except for Dev',
  'no allergies, Ritu reacts badly',
])('not me, but: %s', (t) => expect(namesNoFood(t)).toBe(true));
it.each([
  "I'm not allergic to anything, what is good",
  'no allergies, is it open',
  'mujhe koi allergy nahi hai. bhookh hai',
  'no allergies, delivery address is the same',
  'no allergies, use my saved address',
])('nobody has one: %s', (t) => expect(namesNoFood(t)).toBe(false));

// "par" is "but"
it.each([
  'no allergies par sneha is',
  'i dont have allergies par sneha is',
  'but amit does par i dont have allergies',
])('not me, but (par): %s', (t) => expect(namesNoFood(t)).toBe(true));
it.each([
  'no allergies par jaldi bhejo',
  'no allergies, table par order chahiye',
  'mujhe allergy nahi hai par spicy mat dena',
])('nobody has one (par): %s', (t) => expect(namesNoFood(t)).toBe(false));
