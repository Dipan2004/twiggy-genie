import type { Diet } from './ontology.js';

/**
 * Lenient diet input (HANDOFF §4, eval-token contract): the brief's four values are canonical,
 * plus case-insensitive aliases. Allergen aliases live in ontology.ts (`normalizeAllergens`).
 * Unknown values return null: callers must reject, never default to a more permissive diet.
 */
const DIET_ALIASES: Readonly<Record<string, Diet>> = {
  veg: 'veg',
  vegetarian: 'veg',
  jain: 'jain',
  eggetarian: 'eggetarian',
  egg: 'eggetarian',
  nonveg: 'nonveg',
  'non-veg': 'nonveg',
  non_vegetarian: 'nonveg',
  any: 'any',
};

export function normalizeDiet(raw: unknown): Diet | null {
  if (typeof raw !== 'string') return null;
  const key = raw.trim().toLowerCase();
  return Object.hasOwn(DIET_ALIASES, key) ? DIET_ALIASES[key]! : null; // own keys only: "constructor" is no diet
}
