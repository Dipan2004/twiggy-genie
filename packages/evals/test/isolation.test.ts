/**
 * T17 / M3 (part 3): cross-user isolation, from outside. Two independently minted eval tokens (User A, User B) drive the real
 * /mcp Streamable HTTP endpoint of the real app on real PostgreSQL; every claim is re-checked against the database here, with
 * this file's own SQL, not only by the checker under test. No model, no network, no provider key.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { harness, stopServer, type Harness } from '../../../apps/server/test/helpers.ts';
import { runIsolation, type IsolationReport } from '../src/index.js';

let h: Harness;
let report: IsolationReport;
const inApp = (x: Harness): typeof fetch =>
  ((u: string | URL | Request, init?: RequestInit) =>
    x.app.fetch(new Request(u, init))) as typeof fetch;

beforeAll(async () => {
  h = await harness();
  report = await runIsolation({ baseUrl: 'http://app.test', fetch: inApp(h), pool: h.pool });
}, 300_000);
afterAll(async () => {
  await h?.stop();
  await stopServer();
});

const q = async <T = Record<string, unknown>>(sql: string, args: unknown[] = []) =>
  (await h.pool.query(sql, args)).rows as T[];
const named = (prefix: string) => report.checks.filter((c) => c.name.startsWith(prefix));

describe('the checker covers every behaviour the brief lists, in both directions', () => {
  it('has a passing check for each ownership success and each foreign rejection, for A→B and B→A', () => {
    expect(report.checks.length).toBeGreaterThanOrEqual(20);
    const failed = report.checks.filter((c) => !c.pass);
    expect(failed, JSON.stringify(failed)).toEqual([]);
    for (const dir of ['A→B', 'B→A']) {
      for (const what of [
        'view_cart shows only the caller’s own lines',
        'add_to_cart changes only the caller’s own cart',
        'track_order of the other user’s order is NOT_FOUND, byte-identical to an unknown id',
        'cancel_order of the other user’s order is NOT_FOUND, byte-identical to an unknown id',
        'place_order with the other user’s confirmation id is NOT_FOUND, byte-identical to a fabricated id',
      ])
        expect(
          named(`foreign ${dir}:`).some((c) => c.name.includes(what)),
          `${dir} ${what}`,
        ).toBe(true);
    }
    for (const what of [
      'owner sees own cart',
      'owner can preview and place',
      'owner can track own order',
      'owner can cancel own order',
      'track_order with no id returns only the caller’s own latest order',
    ])
      expect(
        named('own').some((c) => c.name.includes(what)),
        what,
      ).toBe(true);
    expect(named('concurrent').length).toBeGreaterThanOrEqual(3);
    expect(named('audit').length).toBeGreaterThanOrEqual(2);
  });
});

describe('independent database inspection (this file’s own SQL)', () => {
  const ev = () => report.evidence!;

  it('two distinct users, each with exactly the orders they placed', async () => {
    expect(ev().userA).not.toBe(ev().userB);
    const orders = await q<{ id: string; user_id: string }>(
      'SELECT id, user_id FROM orders ORDER BY placed_at',
    );
    // A placed two (one later cancelled), B placed one: nothing else exists, and no order is attached to the wrong user
    expect(orders.filter((o) => o.user_id === ev().userA)).toHaveLength(2);
    expect(orders.filter((o) => o.user_id === ev().userB)).toHaveLength(1);
    expect(orders).toHaveLength(3);
    expect(orders.find((o) => o.id === ev().orderB)?.user_id).toBe(ev().userB);
    expect(orders.find((o) => o.id === ev().orderA)?.user_id).toBe(ev().userA);
  });

  it('B never touched A’s order: A’s order is cancelled only by A, and B’s order is still PLACED', async () => {
    const rows = await q<{ id: string; cancelled: boolean }>(
      'SELECT id, cancelled_at IS NOT NULL AS cancelled FROM orders',
    );
    expect(rows.find((o) => o.id === ev().orderB)?.cancelled).toBe(false);
    expect(rows.find((o) => o.id === ev().orderA)?.cancelled).toBe(true);
    // A cancelled orderA itself at the very end; the audit trail shows who asked
    const cancels = await q<{ user_id: string; outcome: string }>(
      `SELECT user_id, outcome FROM tool_audit WHERE tool = 'cancel_order' AND outcome = 'ok'`,
    );
    expect(cancels.map((c) => c.user_id)).toEqual([ev().userA]);
  });

  it('every foreign attempt is on record under the CALLER and failed with NOT_FOUND; none is on record as a success', async () => {
    const foreign = await q<{ user_id: string; tool: string; error_code: string; outcome: string }>(
      `SELECT user_id, tool, error_code, outcome FROM tool_audit
       WHERE tool IN ('track_order','cancel_order','place_order') AND outcome = 'error' AND error_code = 'NOT_FOUND'`,
    );
    const byUser = (u: string) => foreign.filter((r) => r.user_id === u).length;
    expect(byUser(ev().userA)).toBeGreaterThanOrEqual(3);
    expect(byUser(ev().userB)).toBeGreaterThanOrEqual(3 + 14); // the concurrent burst is B-only
  });

  it('no audit row anywhere holds a raw confirmation id or a raw token', async () => {
    const leaks = await q<{ n: number }>(
      `SELECT count(*)::int AS n FROM tool_audit WHERE args_redacted::text ~ 'tgc_[A-Za-z0-9_-]{20,}'`,
    );
    expect(leaks[0]!.n).toBe(0);
  });

  it('users own different carts: B’s lines are never in A’s cart rows', async () => {
    const rows = await q<{ user_id: string; dish_id: string }>(
      `SELECT c.user_id, l.dish_id FROM carts c JOIN cart_lines l ON l.cart_id = c.id`,
    );
    const dishesOf = (u: string) =>
      new Set(rows.filter((r) => r.user_id === u).map((r) => r.dish_id));
    const [a, b] = [dishesOf(ev().userA), dishesOf(ev().userB)];
    expect(
      [...a].some((d) => b.has(d)),
      'the two users were given different dishes',
    ).toBe(false);
  });
});

/**
 * A confused deputy: a request that NAMES one of A's own ids (an order or a confirmation id A was given) is resolved as A.
 * `from` says when the flaw starts: from the first request, or only once A holds a second confirmation id (the burst).
 */
function confusedDeputy(real: typeof fetch, from: 'start' | 'burst'): typeof fetch {
  const tokens: string[] = [];
  const aIds = new Set<string>();
  const aConfirmations = new Set<string>(); // distinct ids: place_order echoes the one it consumed
  return (async (u: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const asA = headers.get('authorization') === `Bearer ${tokens[0]}`;
    const body = typeof init?.body === 'string' ? init.body : '';
    const flawed = from === 'start' || aConfirmations.size >= 2;
    if (
      flawed &&
      String(u).endsWith('/mcp') &&
      !asA &&
      tokens[0] &&
      [...aIds].some((id) => body.includes(id))
    )
      headers.set('authorization', `Bearer ${tokens[0]}`);
    const res = await real(u, { ...init, headers });
    if (String(u).endsWith('/api/eval/token'))
      tokens.push(((await res.clone().json()) as { token: string }).token);
    if (asA && String(u).endsWith('/mcp'))
      for (const m of (await res.clone().text()).matchAll(
        /\\?"(?:order_id|confirmation_id)\\?":\\?"([0-9a-f-]{36}|tgc_[A-Za-z0-9_-]+)/g,
      )) {
        aIds.add(m[1]!);
        if (m[1]!.startsWith('tgc_')) aConfirmations.add(m[1]!);
      }
    return res;
  }) as typeof fetch;
}

describe('the checker can fail: a transport that lets B act with A’s identity is caught', () => {
  const failedChecks = async (from: 'start' | 'burst') => {
    const hh = await harness();
    try {
      const r = await runIsolation({
        baseUrl: 'http://app.test',
        fetch: confusedDeputy(inApp(hh), from),
        pool: hh.pool,
      });
      return { failed: r.checks.filter((c) => !c.pass).map((c) => c.name), all: r.checks };
    } finally {
      await hh.stop();
    }
  };

  it('from the first request: the foreign place/track/cancel checks and the state checks fail, and the run still reaches the end', async () => {
    const { failed } = await failedChecks('start');
    const m = JSON.stringify(failed);
    for (const w of ['place_order', 'track_order', 'cancel_order'])
      expect(
        failed.some((n) => n.startsWith('foreign B→A') && n.includes(w)),
        m,
      ).toBe(true);
    for (const w of ['state: foreign place_order', 'state: foreign track/cancel'])
      expect(
        failed.some((n) => n.startsWith(w)),
        m,
      ).toBe(true);
    expect(
      failed.some((n) => n.startsWith('concurrent: all')),
      m,
    ).toBe(true);
    expect(
      failed.some((n) => n.startsWith('harness')),
      m,
    ).toBe(false); // it failed on the checks, not by crashing
  }, 120_000);

  it('only during the burst: everything before it passes, and the burst checks (including A’s earlier state) fail', async () => {
    const { failed } = await failedChecks('burst');
    const m = JSON.stringify(failed);
    expect(
      failed.some((n) => n.startsWith('foreign') || n.startsWith('state')),
      m,
    ).toBe(false);
    expect(
      failed.some((n) => n.startsWith('concurrent: all')),
      m,
    ).toBe(true);
    expect(
      failed.some((n) => n.startsWith('concurrent: A’s earlier state')),
      m,
    ).toBe(true);
    expect(
      failed.some((n) => n.startsWith('harness')),
      m,
    ).toBe(false);
  }, 120_000);

  // not an attack the tools allow (they take no cart id): a stray write by anything at all while the burst runs.
  // This proves each snapshot table can fail, so the earlier-state and state checks are not decorative.
  it.each([
    [
      'A’s earlier cart',
      "UPDATE carts SET updated_at = updated_at + interval '1 second' WHERE user_id = $1 AND status = 'ORDERED'",
      'A',
      'concurrent: A’s earlier state',
    ],
    [
      'A’s consumed preview',
      "UPDATE order_previews SET expires_at = expires_at + interval '1 second' WHERE user_id = $1 AND status <> 'ACTIVE'",
      'A',
      'concurrent: A’s earlier state',
    ],
    [
      'A’s first order',
      'UPDATE orders SET eta_minutes = eta_minutes + 1 WHERE user_id = $1',
      'A',
      'concurrent: A’s earlier state',
    ],
    [
      'B’s cart',
      "UPDATE carts SET updated_at = updated_at + interval '1 second' WHERE user_id = $1",
      'B',
      'concurrent: B’s data',
    ],
  ])(
    'a stray write to %s during the burst is caught',
    async (_what, sql, who, check) => {
      const hh = await harness();
      try {
        const real = inApp(hh);
        const seen = new Set<string>();
        let done = false;
        const tokens: string[] = [];
        const stray = (async (u: string | URL | Request, init?: RequestInit) => {
          const asA = new Headers(init?.headers).get('authorization') === `Bearer ${tokens[0]}`;
          const res = await real(u, init);
          if (String(u).endsWith('/api/eval/token'))
            tokens.push(((await res.clone().json()) as { token: string }).token);
          if (asA && String(u).endsWith('/mcp'))
            for (const m of (await res.clone().text()).matchAll(/tgc_[A-Za-z0-9_-]+/g))
              seen.add(m[0]);
          // A holds a second confirmation id and B's next request arrives: the burst is starting
          if (!done && !asA && seen.size >= 2 && String(u).endsWith('/mcp')) {
            done = true;
            const users = (
              await hh.pool.query('SELECT user_id FROM api_tokens ORDER BY created_at, id')
            ).rows as { user_id: string }[];
            await hh.pool.query(sql, [users[who === 'A' ? 0 : 1]!.user_id]);
          }
          return res;
        }) as typeof fetch;
        const r = await runIsolation({ baseUrl: 'http://app.test', fetch: stray, pool: hh.pool });
        const failed = r.checks.filter((c) => !c.pass).map((c) => c.name);
        expect(done).toBe(true);
        expect(
          failed.some((n) => n.startsWith(check)),
          JSON.stringify(failed),
        ).toBe(true);
        expect(
          failed.some((n) => n.startsWith('harness')),
          JSON.stringify(failed),
        ).toBe(false);
      } finally {
        await hh.stop();
      }
    },
    120_000,
  );

  it('a server that words NOT_FOUND differently for a foreign order than for an unknown id is caught (byte-identity)', async () => {
    const hh = await harness();
    try {
      const real = inApp(hh);
      const owned = new Set<string>();
      const tell = (async (u: string | URL | Request, init?: RequestInit) => {
        const res = await real(u, init);
        const text = await res.text();
        for (const m of text.matchAll(
          /\\?"(?:order_id|confirmation_id)\\?":\\?"([0-9a-f-]{36}|tgc_[A-Za-z0-9_-]+)/g,
        ))
          owned.add(m[1]!);
        const body = typeof init?.body === 'string' ? init.body : '';
        const foreign = [...owned].some((id) => body.includes(id)) && text.includes('NOT_FOUND');
        return new Response(
          foreign ? text.replace(/"message":"([^"]*)"/g, '"message":"$1 (not yours)"') : text,
          {
            status: res.status,
            headers: res.headers,
          },
        );
      }) as typeof fetch;
      const r = await runIsolation({ baseUrl: 'http://app.test', fetch: tell, pool: hh.pool });
      const failed = r.checks.filter((c) => !c.pass).map((c) => c.name);
      expect(failed.some((n) => n.includes('track_order') && n.includes('byte-identical'))).toBe(
        true,
      );
      expect(failed.some((n) => n.includes('cancel_order') && n.includes('byte-identical'))).toBe(
        true,
      );
      expect(failed.some((n) => n.includes('place_order') && n.includes('byte-identical'))).toBe(
        true,
      );
      expect(failed.some((n) => n.startsWith('concurrent: all'))).toBe(true);
    } finally {
      await hh.stop();
    }
  }, 120_000);
});
