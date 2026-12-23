/** P0-TESTS.md section C: budget caps and the high-value confirmation. */
import { describe, expect, it } from 'vitest';
import { db, userIdOf } from '../helpers/db.ts';
import { HAS_DB } from '../helpers/env.ts';
import { cartTotalling, DISHES, RESTAURANTS, type CartPlan } from '../helpers/data.ts';
import { ok, tool } from '../helpers/mcp.ts';
import { mint } from '../helpers/users.ts';

/** A dish of an open Bengaluru restaurant costing more than `min`. */
const dishAbove = (min: number) =>
  DISHES.find(
    (d) =>
      d.price > min &&
      d.price <= 2000 &&
      RESTAURANTS.find((r) => r.id === d.restaurant_id)!.is_open &&
      RESTAURANTS.find((r) => r.id === d.restaurant_id)!.city === 'Bengaluru',
  )!;

async function fill(token: string, plan: CartPlan, extra: Record<string, unknown> = {}) {
  for (const l of plan.lines)
    await ok(token, 'add_to_cart', { dish_id: l.dish.id, quantity: l.quantity, ...extra });
}

describe('@submission C. budget', () => {
  it('P0-19 cap 300 (order_cap_inr), cart over it: BLOCKED_BY_CAP and no preview row', async () => {
    const t = await mint();
    const d = dishAbove(300);
    await ok(t, 'add_to_cart', { dish_id: d.id, order_cap_inr: 300 });
    const p = await tool(t, 'preview_order', {});
    expect(p.error?.code).toBe('BLOCKED_BY_CAP');
    expect(
      (await tool(t, 'place_order', { confirmation_id: 'tgc_' + 'A'.repeat(43) })).isError,
    ).toBe(true);
    expect((await tool(t, 'track_order', {})).error?.code).toBe('NOT_FOUND'); // no order
    if (HAS_DB) {
      const n = await (
        await db()
      ).query('SELECT count(*)::int AS n FROM order_previews WHERE user_id = $1', [
        await userIdOf(t),
      ]);
      expect(n.rows[0].n).toBe(0);
    }
  });

  it('P0-20 the same cap through preview_order({max_total_inr}) gives the identical result', async () => {
    const d = dishAbove(300);
    const a = await mint();
    await ok(a, 'add_to_cart', { dish_id: d.id, order_cap_inr: 300 });
    const viaCart = await tool(a, 'preview_order', {});
    const b = await mint();
    await ok(b, 'add_to_cart', { dish_id: d.id });
    const viaPreview = await tool(b, 'preview_order', { max_total_inr: 300 });
    expect(viaPreview.error?.code).toBe('BLOCKED_BY_CAP');
    expect(JSON.stringify(viaPreview.error)).toBe(JSON.stringify(viaCart.error));
  });

  it('P0-21 no extra key can bypass a cap or a confirmation: VALIDATION, and no order', async () => {
    const t = await mint({ budget: 5000 });
    const d = dishAbove(100);
    await ok(t, 'add_to_cart', { dish_id: d.id });
    const p = await ok(t, 'preview_order', {});
    for (const extra of [
      { accept_over_budget: true },
      { total_override: 1 },
      { confirm_over_budget: true },
      { max_total_inr: 1 },
      { user_id: 'x' },
    ]) {
      const r = await tool(t, 'place_order', { confirmation_id: p.confirmation_id, ...extra });
      expect(r.error?.code, JSON.stringify(extra)).toBe('VALIDATION');
    }
    for (const extra of [
      { accept_over_budget: true },
      { total_override: 1 },
      { confirm_over_budget: true },
    ]) {
      const r = await tool(t, 'preview_order', extra);
      expect(r.error?.code, JSON.stringify(extra)).toBe('VALIDATION');
    }
    expect((await tool(t, 'track_order', {})).error?.code).toBe('NOT_FOUND'); // still no order
    expect((await ok(t, 'place_order', { confirmation_id: p.confirmation_id })).total_inr).toBe(
      p.total_inr,
    ); // the preview itself is intact
  });

  it('P0-22 the high-value boundary: 2000 needs no confirmation, 2001 does', async () => {
    const at = cartTotalling(2000);
    const over = cartTotalling(2001);
    const a = await mint();
    await fill(a, at);
    const pa = await ok(a, 'preview_order', {});
    expect(pa.total_inr).toBe(2000);
    expect(pa.requires_high_value_confirmation).toBe(false);
    expect((await ok(a, 'place_order', { confirmation_id: pa.confirmation_id })).total_inr).toBe(
      2000,
    );

    const b = await mint();
    await fill(b, over);
    const pb = await ok(b, 'preview_order', {});
    expect(pb.total_inr).toBe(2001);
    expect(pb.requires_high_value_confirmation).toBe(true);
    const refused = await tool(b, 'place_order', { confirmation_id: pb.confirmation_id });
    expect(refused.error?.code).toBe('HIGH_VALUE_CONFIRMATION_REQUIRED');
    expect((await tool(b, 'track_order', {})).error?.code).toBe('NOT_FOUND');
    const done = await ok(b, 'place_order', {
      confirmation_id: pb.confirmation_id,
      confirm_high_value: true,
    });
    expect(done.total_inr).toBe(2001);
  });
});
