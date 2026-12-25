/** T5: sentences written after the second independent test, to see that its fixes hold for more than its own sentences. */
import { describe, expect, it } from 'vitest';
import { asAnswer, readRestrictions } from '../src/genie/restrictions.ts';

const all = (t: string) => {
  const r = readRestrictions(t);
  return [...r.allergens, ...(r.diet ? [r.diet] : [])];
};
describe('stated', () => {
  it.each([
    ['my son swells up when he has cashews', 'tree_nut'],
    ['if my daughter eats prawns she gets a rash', 'shellfish'],
    ['she could die if there are nuts in it', 'peanut'],
    ['he vomits whenever he drinks milk', 'dairy'],
    ['my husband was hospitalised after eating shrimp', 'shellfish'],
    ['I always carry an epi-pen because of peanuts', 'peanut'],
    ['epipen user here, nuts are the trigger', 'tree_nut'],
    ['my throat itches after eating egg', 'egg'],
    ['we get sick if it contains soy', 'soy'],
    ['papa ko moongfali se allergy hai, mummy ko doodh se', 'dairy'],
    ['mujhe ande se aur machli se allergy hai', 'egg'],
    ['bhai ko gluten se allergy hai aur mujhe jhinga se bhi', 'shellfish'],
    ['I am vegitarian', 'veg'],
    ['my parents are vegeterians', 'veg'],
    ['we are pure vegatarian', 'veg'],
    ['strictly vegetrian please', 'veg'],
    ['I am plant-based this month', 'veg'],
    ['I am vegan these days', 'dairy'],
    ['we are jain on weekdays', 'jain'],
    ['allergic to eggs n nuts', 'tree_nut'],
    ['cannot have milk n eggs', 'egg'],
    ['wheat makes my wife ill', 'gluten'],
    ['fish is a problem for me', 'fish'],
    ['my kid is not allowed eggs', 'egg'],
    ['my doctor banned dairy', 'dairy'],
    ['peanuts could kill my brother', 'peanut'],
    ['nut allergy in the family', 'peanut'],
    ['nothing with prawns for my mother', 'shellfish'],
  ])('%j: %s', (t, what) => expect(all(t)).toContain(what));
});
describe('no restriction', () => {
  it.each([
    'there are 4 of us, get egg biryani',
    'I am sick today, order egg curry',
    'if there is paneer tikka, add 2',
    'order fish curry when he has time',
    'my son has eggs every morning, find an omelette',
    'is there any prawn curry nearby',
    'rock n roll cafe please',
    'is that veg thali on offer',
    'fish n chips',
    'se kam 300 ka egg roll',
    'my mother likes milk cake',
    'do they have peanut butter toast',
  ])('%j', (t) => expect(all(t)).toEqual([]));
});
it('what follows the allergy is not one more', () => {
  for (const t of ['send it fast', 'bring extra spoons', 'pack it well', 'deliver by 8'])
    expect(all(`2 naan, I am allergic to cashews, and ${t}`)).toEqual(['tree_nut']);
  expect(all('papa sirf jain khate hain')).toEqual(['jain']);
});
describe('right after "any allergies?"', () => {
  it.each([
    ['yes peanuts', ['peanut']],
    ['peanuts!', ['peanut']],
    ['nuts I guess', ['peanut', 'tree_nut']],
    ['just eggs for my son', ['egg']],
    ['milk, eggs, and fish please', ['dairy', 'egg', 'fish']],
    ['peanuts, show me paneer', ['peanut']],
    ['peanuts but eggs are fine', ['peanut']],
    ['no, only shellfish', ['shellfish']],
    ['my daughter: milk; my son: soy', ['dairy', 'soy']],
    ['ande', ['egg']],
    ['no', []],
    ['nope, all good', []],
    ['none, show me egg curry', []],
    ['no, paneer please', []],
    ['show me paneer', []],
    ['egg curry please', []],
    ['eggs are fine', []],
    ['not allergic to eggs', []],
    ['paneer tikka under 300', []],
    ['2 egg rolls', []],
    ['nahi', []],
    ['onion and garlic', ['garlic', 'onion']],
    ['onion rings', []],
  ])('%j: %j', (t, want) =>
    expect(readRestrictions(asAnswer(t)).allergens.sort()).toEqual([...want].sort()),
  );
});
