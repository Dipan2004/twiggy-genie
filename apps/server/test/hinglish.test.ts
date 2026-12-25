/** T16: Hinglish read by the server's own readers. No model, no database. To be checked by a Hindi speaker. */
import { describe, expect, it } from 'vitest';
import { parseLimit, readApproval } from '../src/genie/intent.ts';
import { readRestrictions, readSaveAnswer } from '../src/genie/restrictions.ts';

// The owner has not decided whether "haan" may place an order: until then no Hindi word is consent (consent.test.ts).
describe('consent', () => {
  it.each([
    'haan',
    'haan ji',
    'haan kar do',
    'theek hai',
    'order kar do',
    'haan lekin do kar do',
    'haan, 2 kar do',
    'haan par spicy kam karo',
    'haan ek lassi bhi',
    'nahi',
    'haan nahi',
    'mat karo',
    'order mat karo',
    'order cancel kar do',
    'cancel kar do',
    'abhi nahi',
    'ruko',
    'theek hai par sasta dikhao',
    'kitna hua?',
    'haan 500 theek hai',
    'kya ye theek hai?',
    'hanji nahi chahiye',
    'over budget chalega',
  ])('%j is not', (t) => expect(readApproval(t, 572)).toBeNull());
});

describe('limits', () => {
  it.each(['300 ke andar', '300 rupees se kam', '₹300 tak', '300 se zyada nahi', 'budget 300 hai'])(
    '%j is 300',
    (t) => expect(parseLimit(t)).toEqual({ kind: 'clear', inr: 300 }),
  );
  it.each(['do biryani kar do', '30 minute ke andar', '2 roti tak'])('%j is none', (t) =>
    expect(parseLimit(t)).toEqual({ kind: 'none' }),
  );
});

describe('allergies and diet', () => {
  it.each([
    ['mujhe moongfali se allergy hai', 'peanut'],
    ['bina doodh ke kuch dikhao', 'dairy'],
    ['main anda nahi khati', 'egg'],
    ['jhinga mat dalna', 'shellfish'],
    ['mummy ko kaju se allergy hai', 'tree_nut'],
    ['main shakahari hoon', 'veg'],
    ['hum jain hain', 'jain'],
    ['sirf veg khana', 'veg'],
  ])('%j restricts %s', (t, what) => {
    const { allergens, diet } = readRestrictions(t);
    expect([...allergens, diet]).toContain(what);
  });
  it.each(['paneer dikhao', 'ek egg roll de do', 'koi allergy nahi', 'machli kari kitne ki hai?'])(
    '%j restricts nothing',
    (t) => expect(readRestrictions(t)).toEqual({ allergens: [], denied: [] }),
  );
  it('answers to the save question', () => {
    expect(['nahi', 'mat karo'].map(readSaveAnswer)).toEqual(['no', 'no']);
  });
});
