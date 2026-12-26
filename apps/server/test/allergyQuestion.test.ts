/** When the server asks "Which food are you allergic to?", and what answers it. No database; the chat is in siteFixes.test.ts. */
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
    'fits my diet & my allergies',
    'fits me and my allergies',
    'I have a budget of 300, pick something that fits my allergies',
    "dinner for my son's birthday, within my allergies",
    'you decide, respecting diet and allergies',
    'my allergies are on my profile',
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
