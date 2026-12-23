/** P0-18: eligibility property over every dish x diet x allergen subset. */
import { describe, expect, it } from 'vitest';
import { CLOSED, DISHES, dietOk, pool, RESTAURANTS } from '../helpers/data.ts';
import { ok } from '../helpers/mcp.ts';
import { mint } from '../helpers/users.ts';

const VOCAB = ['peanut', 'tree_nut', 'soy', 'dairy', 'gluten', 'egg', 'shellfish'];
const SUBSETS: string[][] = [
  [],
  ...VOCAB.slice(0, 4).map((a) => [a]),
  ['peanut', 'dairy'],
  ['gluten', 'soy', 'egg'],
  ['fish'],
  ['sesame'],
  ['shellfish', 'tree_nut'],
];

describe('@extended B. eligibility property', () => {
  it('P0-18 every dish the server calls eligible has each profile allergen ABSENT and passes the diet, for all diets x subsets', async () => {
    let eligibleSeen = 0;
    let checked = 0;
    for (const diet of ['veg', 'jain', 'eggetarian', 'nonveg']) {
      for (const allergens of SUBSETS) {
        const t = await mint({ diet, allergens });
        await pool(RESTAURANTS, 8, async (r) => {
          const m = (await ok(t, 'get_menu', {
            restaurant_id: r.id,
            include_ineligible: true,
          })) as { dishes: { dish_id: string; eligible: boolean }[] };
          for (const x of m.dishes) {
            const d = DISHES.find((y) => y.id === x.dish_id)!;
            checked++;
            if (!x.eligible) continue;
            eligibleSeen++;
            const who = `${diet} [${allergens}] ${d.id}`;
            expect(CLOSED.includes(d.restaurant_id), `${who}: closed restaurant`).toBe(false);
            expect(dietOk(diet, d), `${who}: diet`).toBe(true);
            for (const a of allergens) expect(d.allergens, `${who}: ${a}`).not.toContain(a);
            if (allergens.includes('sesame'))
              throw new Error(`${who}: sesame can never be verified`);
            if (allergens.includes('fish')) expect(d.name, `${who}: fish`).not.toMatch(/fish/i);
          }
        });
      }
    }
    expect(checked).toBe(4 * SUBSETS.length * DISHES.length);
    expect(eligibleSeen, 'the property is not vacuous').toBeGreaterThan(1000);
  });
});
