/**
 * Extra allergens and a stricter diet that one chat turn gives its agent token. They travel in api_tokens.scopes and can
 * only tighten the saved profile, never relax it. The tools hand them to their services, which decide from `tighten(profile, r)`.
 */
import { normalizeAllergens, normalizeDiet, type Diet } from '@twiggy/core';

export interface Restrictions {
  allergens: string[];
  diet?: Diet;
}

/** For callers that act on the saved profile alone. A tool always passes the restrictions of its token. */
export const NO_RESTRICTIONS: Restrictions = { allergens: [] };

/** Loosest first. Each diet allows a subset of what the one before it allows; `any` and `nonveg` allow the same dishes. */
const STRICTNESS: ReadonlyMap<Diet, number> = new Map([
  ['any', 0],
  ['nonveg', 0],
  ['eggetarian', 1],
  ['veg', 2],
  ['jain', 3],
]);
const strictness = (d: Diet): number => {
  const n = STRICTNESS.get(d);
  if (n === undefined) throw new Error('unknown diet'); // never compared as "not stricter"
  return n;
};

export function restrictionScopes(r: Restrictions): string[] {
  const scopes = normalizeAllergens(r.allergens).map((a) => `restrict:allergen:${a}`);
  if (r.diet !== undefined) scopes.push(`restrict:diet:${normalizeDiet(r.diet)}`);
  restrictionsOf(scopes); // whatever cannot be read back is refused here, before a token exists
  return scopes;
}

/** Fails CLOSED: a `restrict` scope that is not exactly what `restrictionScopes` writes throws, it is never skipped. */
export function restrictionsOf(scopes: readonly string[]): Restrictions {
  const out: Restrictions = { allergens: [] };
  for (const s of scopes) {
    if (!/^\s*restrict/i.test(s)) continue;
    const [, kind, value = ''] = /^restrict:(allergen|diet):(.+)$/su.exec(s) ?? [];
    if (kind === 'allergen' && normalizeAllergens([value]).join('\n') === value) {
      if (!out.allergens.includes(value)) out.allergens.push(value);
    } else if (kind === 'diet' && out.diet === undefined && normalizeDiet(value) === value) {
      out.diet = value as Diet;
    } else throw new Error('malformed restriction scope'); // no value: it can say something about a person's health
  }
  return out;
}

/** The profile with the union of the allergens and the stricter of the two diets. */
export function tighten<P extends { allergens: string[]; diet: Diet }>(
  profile: P,
  r: Restrictions,
): P {
  const stricter = r.diet !== undefined && strictness(r.diet) > strictness(profile.diet);
  return {
    ...profile,
    allergens: normalizeAllergens([...profile.allergens, ...r.allergens]),
    diet: stricter ? r.diet : profile.diet,
  };
}
