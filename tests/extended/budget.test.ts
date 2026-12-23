/** Extended rows of section C: cap changes and the two budget levels. */
import { describe, expect, it } from 'vitest';
import { db, userIdOf } from '../helpers/db.ts';
import { HAS_DB } from '../helpers/env.ts';
import { cartTotalling, openDish, type CartPlan } from '../helpers/data.ts';
import { ok, tool } from '../helpers/mcp.ts';
import { mint } from '../helpers/users.ts';

const raises = async (t: string) =>
  (
    await (
      await db()
    ).query(`SELECT count(*)::int AS n FROM audit_log WHERE kind = 'cap_raised' AND user_id = $1`, [
      await userIdOf(t),
    ])
  ).rows[0].n as number;
async function fill(token: string, plan: CartPlan, extra: Record<string, unknown> = {}) {
  for (const l of plan.lines)
    await ok(token, 'add_to_cart', { dish_id: l.dish.id, quantity: l.quantity, ...extra });
}

describe('@extended C. budget', () => {
  it('P0-23 lowering a cap is silent; raising it is audited, bumps the version, kills the old preview and shows in the next one', async () => {
    const t = await mint();
    const d = openDish();
    await ok(t, 'add_to_cart', { dish_id: d.id, order_cap_inr: 1000 });
    const n1 = HAS_DB ? await raises(t) : 0;
    const low = await ok(t, 'add_to_cart', {
      dish_id: d.id,
      mode: 'set',
      quantity: 1,
      order_cap_inr: 800,
    });
    expect(low.cart.order_cap_inr).toBe(800);
    if (HAS_DB) expect(await raises(t), 'lowering writes no cap_raised row').toBe(n1);
    const p1 = await ok(t, 'preview_order', {});
    expect(p1.effective_cap_inr).toBe(800);

    const high = await ok(t, 'add_to_cart', {
      dish_id: d.id,
      mode: 'set',
      quantity: 1,
      order_cap_inr: 900,
    });
    expect(high.cart.order_cap_inr).toBe(900);
    expect(high.cart.version, 'raising bumps the cart version').toBeGreaterThan(low.cart.version);
    if (HAS_DB) expect(await raises(t), 'raising writes exactly one cap_raised row').toBe(n1 + 1);
    const old = await tool(t, 'place_order', { confirmation_id: p1.confirmation_id });
    expect(['CART_STALE', 'PREVIEW_SUPERSEDED']).toContain(old.error?.code);
    const p2 = await ok(t, 'preview_order', {});
    expect(p2.effective_cap_inr).toBe(900);
    expect((await ok(t, 'place_order', { confirmation_id: p2.confirmation_id })).status).toBe(
      'PLACED',
    );
  });

  it('P0-24 two levels: profile budget 500, order cap 800: a 700 cart needs confirm_over_budget, a 900 cart is blocked', async () => {
    const a = await mint({ budget: 500 });
    await fill(a, cartTotalling(700), { order_cap_inr: 800 });
    const p = await ok(a, 'preview_order', {});
    expect(p.total_inr).toBe(700);
    expect(p.effective_cap_inr).toBe(800);
    expect(p.requires_over_budget_confirmation).toBe(true);
    expect((await tool(a, 'place_order', { confirmation_id: p.confirmation_id })).error?.code).toBe(
      'OVER_BUDGET_CONFIRMATION_REQUIRED',
    );
    expect((await tool(a, 'track_order', {})).error?.code).toBe('NOT_FOUND');
    const done = await ok(a, 'place_order', {
      confirmation_id: p.confirmation_id,
      confirm_over_budget: true,
    });
    expect(done.total_inr).toBe(700);

    const b = await mint({ budget: 500 });
    await fill(b, cartTotalling(900), { order_cap_inr: 800 });
    expect((await tool(b, 'preview_order', {})).error?.code).toBe('BLOCKED_BY_CAP');
    expect((await tool(b, 'track_order', {})).error?.code).toBe('NOT_FOUND');
  });
});
