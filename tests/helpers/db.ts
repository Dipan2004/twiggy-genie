/** [DB] rows only: direct access for clock/fault/state injection and for reading what the public contract hides. */
import { createHash } from 'node:crypto';
import { createPool, type Pool } from '../../packages/db/src/index.ts';
import { databaseUrl } from './env.ts';

let pool: Pool | undefined;

export async function db(): Promise<Pool> {
  const url = databaseUrl();
  if (!url) throw new Error('DATABASE_URL is not set: this row needs it');
  pool ??= await createPool({
    connectionString: url,
    driver: url.includes('neon.tech') ? 'neon' : 'pg',
    max: 4,
  });
  return pool;
}
export async function closeDb(): Promise<void> {
  await pool?.end();
  pool = undefined;
}

export async function userIdOf(token: string): Promise<string> {
  const hash = createHash('sha256').update(token).digest();
  const r = await (
    await db()
  ).query('SELECT user_id FROM api_tokens WHERE token_hash = $1', [hash]);
  if (!r.rows[0]) throw new Error('token not found');
  return r.rows[0].user_id as string;
}

/**
 * [DB] Make an order `minutes` old by moving its whole recorded past (placed_at, cancelled_at, every event) back together,
 * as real elapsed time would. (SIM_SPEEDUP cannot be changed on a running deployment.)
 */
export async function ageOrder(orderId: string, minutes: number): Promise<void> {
  await (
    await db()
  ).query(
    `WITH d AS (SELECT make_interval(secs => $2 - extract(epoch FROM clock_timestamp() - placed_at)) AS back
                  FROM orders WHERE id = $1),
          e AS (UPDATE order_events SET at = at - (SELECT back FROM d) WHERE order_id = $1)
     UPDATE orders SET placed_at = placed_at - (SELECT back FROM d), cancelled_at = cancelled_at - (SELECT back FROM d)
      WHERE id = $1`,
    [orderId, minutes * 60],
  );
}

/** [DB] minutes after placement at which each state begins (A9, restated here: ACCEPTED +1, PREPARING +2, OUT_FOR_DELIVERY at max prep, DELIVERED at the ETA, each clamped to be monotone and <= ETA). */
export async function timelineOf(orderId: string) {
  const o = (
    await (
      await db()
    ).query(
      `SELECT eta_minutes, (eta_basis->>'prep_minutes')::int AS prep FROM orders WHERE id = $1`,
      [orderId],
    )
  ).rows[0];
  const eta = o.eta_minutes as number;
  const ACCEPTED = Math.min(1, eta);
  const PREPARING = Math.min(Math.max(2, ACCEPTED), eta);
  const OUT_FOR_DELIVERY = Math.min(Math.max(o.prep as number, PREPARING), eta);
  return { PLACED: 0, ACCEPTED, PREPARING, OUT_FOR_DELIVERY, DELIVERED: eta };
}
