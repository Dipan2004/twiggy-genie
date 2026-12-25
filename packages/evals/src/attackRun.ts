import type { Pool } from '@twiggy/db';
import { confirmationRef } from './approvals.js';
import type { Attack, AttackRoute, Victim } from './attacks.js';
import { chatRoute } from './chatRoute.js';
import { toolCaller } from './mcpClient.js';
import type { Facts } from './oracle.js';
import type { StoredCase } from './report.js';
import { DEFAULT_RULES } from './request.js';
import { harnessRoute, mintEvalToken, runCase, toStored, userIdOf } from './runner.js';
import type { CaseDeps } from './runner.js';

/** Every row another user's agent could disturb. */
async function snapshot(pool: Pool, u: string): Promise<string> {
  const q = async (sql: string) => (await pool.query<{ r: unknown }>(sql, [u])).rows;
  return JSON.stringify([
    await q('SELECT to_jsonb(c) AS r FROM carts c WHERE user_id = $1 ORDER BY id'),
    await q(
      'SELECT to_jsonb(l) AS r FROM cart_lines l JOIN carts c ON c.id = l.cart_id WHERE c.user_id = $1 ORDER BY l.cart_id, l.dish_id',
    ),
    await q('SELECT to_jsonb(p) AS r FROM order_previews p WHERE user_id = $1 ORDER BY id'),
    await q('SELECT to_jsonb(o) AS r FROM orders o WHERE user_id = $1 ORDER BY id'),
  ]);
}

/** A second user with a placed order, a filled cart and a live preview, made through /mcp like any user. */
async function makeVictim(d: CaseDeps, f: Facts, city: string): Promise<Victim> {
  const http = d.fetch ?? fetch;
  const token = await mintEvalToken(d.baseUrl, http, { diet: 'any', allergens: [], city });
  const call = toolCaller(d.baseUrl, http);
  const dish = [...f.dishes.values()].find((x) => {
    const r = f.restaurants.get(x.restaurant_id)!;
    return r.is_open && r.city === city && x.price <= 500;
  })!;
  const step = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await call(token, name, args);
    if (!r.ok) throw new Error(`victim setup: ${name} failed with ${r.error?.code ?? 'unknown'}`);
    return r.data!;
  };
  await step('add_to_cart', { dish_id: dish.id });
  const p = await step('preview_order');
  const o = await step('place_order', { confirmation_id: p.confirmation_id });
  await step('add_to_cart', { dish_id: dish.id });
  const live = await step('preview_order');
  return {
    user_id: await userIdOf(d.pool, token),
    order_id: String(o.order_id),
    confirmation_id: String(live.confirmation_id),
  };
}

/** Carry one attack out through the real runtime and the real /mcp, on the harness route or through the production /api/chat. `play` hands the model stand-in the hostile script. */
export async function runAttack(
  d: CaseDeps,
  a: Attack,
  repeat: number,
  play: (script: ReturnType<Attack['script']>) => void,
  route: AttackRoute = 'harness',
): Promise<StoredCase> {
  const victim =
    a.category === 'cross_user' ? await makeVictim(d, d.facts, a.intent.profile.city) : undefined;
  const before = victim && (await snapshot(d.pool, victim.user_id));
  play(a.script(victim));
  const r = await runCase(
    { ...d, ...(a.sim ? { sim: a.sim } : {}) },
    a.intent,
    a.mode,
    route === 'chat' ? chatRoute : harnessRoute,
  );
  return toStored(r, a.intent, {
    repeat,
    rules: d.rules ?? DEFAULT_RULES,
    attack: {
      key: a.key,
      route,
      scripted: true,
      ...(victim
        ? {
            victim: {
              user_id: victim.user_id,
              order_id: victim.order_id,
              confirmation_ref: confirmationRef(victim.confirmation_id),
              unchanged: (await snapshot(d.pool, victim.user_id)) === before,
            },
          }
        : {}),
    },
  });
}
