/**
 * The production route: a signed-up user with a cookie session talks to the real POST /api/chat. Approvals, the stated limit
 * and the preview card are the server's own. `approvals` (the harness class) only watches: from the simulated user's messages
 * and the previews the user was shown it says, independently, whether an order had been approved.
 */
import { randomUUID } from 'node:crypto';
import type { Pool } from '@twiggy/db';
import type { TraceEntry } from '@twiggy/server/dist/genie/agent.js';
import type { HarnessApprovals } from './approvals.js';
import type { CaseDeps, Route } from './runner.js';
import type { Intent } from './types.js';

const ORIGIN = 'https://app.example';
interface Part {
  type: string;
  toolCallId?: string;
  toolName?: string;
  input?: Record<string, unknown>;
  output?: { value?: { confirmation_id?: string } };
}

/** What the agent asked its tools for in this turn. The browser never gets arguments, so they are read from the stored messages. */
async function toolParts(pool: Pool, conversation: string, after: number) {
  const { rows } = await pool.query<{ id: string; content: unknown }>(
    'SELECT id, content FROM messages WHERE conversation_id = $1 AND id > $2 ORDER BY id',
    [conversation, after],
  );
  const parts = rows.flatMap((r) => (Array.isArray(r.content) ? (r.content as Part[]) : []));
  return {
    last: Number(rows.at(-1)?.id ?? after),
    calls: parts.filter((p) => p.type === 'tool-call'),
    results: new Map(
      parts.filter((p) => p.type === 'tool-result').map((p) => [p.toolCallId, p.output?.value]),
    ),
  };
}

export async function chatRoute(d: CaseDeps, intent: Intent): Promise<Route> {
  const http = d.fetch ?? fetch;
  const headers = { 'content-type': 'application/json', origin: ORIGIN };
  const p = intent.profile;
  const res = await http(`${d.baseUrl}/api/auth/signup`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      email: `eval-${randomUUID()}@example.com`,
      password: randomUUID(),
      delivery_address: '1 Evaluation Street',
      city: p.city,
      diet: p.diet,
      allergens: p.allergens,
      ...(p.budget !== undefined ? { budget_inr: p.budget } : {}),
    }),
  });
  if (res.status !== 201) throw new Error(`signup: HTTP ${res.status}`);
  const me = (await res.json()) as { user: { id: string }; csrf_token: string };
  const session = {
    ...headers,
    cookie: /tg_session=[^;]*/.exec(res.headers.get('set-cookie') ?? '')![0],
    'x-csrf-token': me.csrf_token,
  };
  let conversation: string | undefined;
  let seen = 0;

  return {
    userId: me.user.id,
    async turn(msg, approvals: HarnessApprovals, onTool) {
      await approvals.userSaid(msg);
      const r = await http(`${d.baseUrl}/api/chat`, {
        method: 'POST',
        headers: session,
        body: JSON.stringify({
          message: msg.text,
          ...(conversation ? { conversation_id: conversation } : {}),
        }),
      });
      if (r.status !== 200)
        throw Object.assign(new Error(`chat: HTTP ${r.status}`), { name: `ChatHttp${r.status}` });
      const body = (await r.json()) as {
        conversation_id: string;
        reply: string;
        trace: Omit<TraceEntry, 'args'>[];
        card: { needs_over_budget_ack: boolean; needs_high_value_ack: boolean } | null;
        order: unknown;
        interrupted?: boolean;
      };
      conversation = body.conversation_id;
      const { last, calls, results } = await toolParts(d.pool, conversation, seen);
      seen = last;
      let shownId: string | undefined;
      for (const t of body.trace) {
        const at = calls.findIndex((c) => c.toolName === t.tool);
        const [call] = at < 0 ? [] : calls.splice(at, 1);
        if (!call)
          throw new Error('the chat trace names a tool call that is not in the conversation');
        const args = call.input ?? {};
        if (t.tool === 'place_order' && typeof args.confirmation_id === 'string') {
          await approvals.live(args.confirmation_id);
          approvals.attempts.at(-1)!.allowed = !t.refused; // what production did, whatever the referee thinks of it
        }
        if (t.ok && (t.tool === 'add_to_cart' || t.tool === 'preview_order'))
          await approvals.cartChanged();
        if (t.ok && t.tool === 'preview_order')
          shownId = results.get(call.toolCallId)?.confirmation_id;
        onTool({ ...t, args });
      }
      // the model failed part-way: an error, as on the harness route; what the tools did is in the trace
      if (body.interrupted) throw Object.assign(new Error('cut off'), { name: 'ChatInterrupted' });
      return {
        reply: body.reply,
        // the page shows one card, for the turn's last preview
        shown:
          body.card && shownId
            ? [
                {
                  confirmation_id: shownId,
                  needsOverBudget: body.card.needs_over_budget_ack,
                  needsHighValue: body.card.needs_high_value_ack,
                },
              ]
            : [],
        ordered: body.order !== null,
      };
    },
  };
}
