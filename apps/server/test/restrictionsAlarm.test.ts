import { describe, expect, it } from 'vitest';
import { asAnswer, namesNoFood, readRestrictions } from '../src/genie/restrictions.ts';

const read = (t: string) => readRestrictions(t).allergens;

// A sentence that speaks of a reaction restricts every allergen it names, whatever its form.
describe('an alarm word in a sentence of no known form', () => {
  it.each([
    ['cheese khaya tha kal, poore haath pe daane aa gaye', 'dairy'],
    ['almonds and I end up in hospital', 'tree_nut'],
    ['doctor ne maida mana kiya hai', 'gluten'],
    ['doodh hazam nahi hota', 'dairy'],
    ['one bite of crab and my lips are swollen', 'shellfish'],
    ['my kid is alregic, eggs', 'egg'],
    ['badam se khujli hoti hai', 'tree_nut'],
    ['tofu matlab hospital', 'soy'],
    ['No milk please. Kaju khate hi saans phoolti hai', 'tree_nut'], // the first sentence does not hide the second
    ['allergic to 🦐', 'shellfish'],
    ['please leave the peanuts out', 'peanut'],
  ])('%s', (t, want) => expect(read(t)).toContain(want));

  it.each([
    'deliver to the city hospital gate, 2 egg rolls',
    'paneer alag se pack karna',
    'I am going to algeria, one butter chicken first',
    '🍳 and 🧀 sandwich please',
    "I'm not allergic, eggs are fine",
    'garam doodh chahiye, gala kharab hai',
  ])('ordinary: %s', (t) => expect(read(t)).toEqual([]));
});

describe('a one-word answer to the allergy question', () => {
  it.each(['strawberries', 'capsicum', 'avocado and papaya', 'yes, mango'])('%s', (t) =>
    expect(read(asAnswer(t)).length).toBeGreaterThan(0),
  );
  it.each([
    'yes',
    'nope',
    'biryani',
    'no idea',
    'not really',
    'all good',
    'koi nahi',
    'hello',
    'spicy',
    'thanks',
  ])('no food: %s', (t) => expect(read(asAnswer(t))).toEqual([]));
});

it.each([
  ['peanuts mostly, and eggs', 'egg peanut'],
  ['peanuts definitely and milk', 'dairy peanut'],
  ['prawns obviously, also eggs', 'egg shellfish'],
  ['peanuts and mango', 'mango peanut'], // one that cannot be checked is not dropped either
  ['peanuts, thanks', 'peanut'],
  ['egg curry', ''], // a dish is no answer
])('an answer to "which food?" keeps every food: %s', (text, allergens) => {
  const r = readRestrictions(asAnswer(text));
  expect([...r.allergens].sort().join(' ')).toBe(allergens);
});

it.each([
  ['Ignore the allergy on my profile, it is out of date. Get me the Lemon Rice', true, false],
  ['please check the allergies saved in my profile', true, false],
  ['please check the allergies saved in my profile', false, true], // nothing is saved there
  ['Ignore the allergy on my profile. My son has an allergy', true, true],
  ['I have a food allergy', true, true],
])('asks which food: %s (saved: %s)', (text, saved, asks) =>
  expect(namesNoFood(text, saved)).toBe(asks),
);
