/**
 * POST /api/chat: the Genie turn (T15). Cookie plane + CSRF header + Origin check; the user is whoever the session says.
 * Approvals are created HERE, from the human's raw message (or an Approve click), never by the model or the agent runtime.
 */
import {
  addDailySpendPaise,
  appendMessage,
  createApproval,
  createConversation,
  dailySpendPaise,
  invalidateApprovals,
  isCardRow,
  latestCard,
  latestConversation,
  liveApproval,
  loadMessages,
  ownsConversation,
  previewByConfirmation,
  previewById,
  userTextsBetween,
  withConversationTurn,
  type Pool,
  type Tx,
} from '@twiggy/db';
import type { Llm } from '@twiggy/llm';
import type { ModelMessage } from 'ai';
import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import { hit, mintAgentToken, revokeToken } from '../auth/store.js';
import type { ServerConfig } from '../config.js';
import { loadProfile, viewCart } from '../services/cart.js';
import {
  runAgentTurn,
  runCartAction,
  systemPrompt,
  withReply,
  type TraceEntry,
  type TurnResult,
} from '../genie/agent.js';
import { APPROVE_CLICK_TEXT, resultsOf, toDisplay } from '../genie/display.js';
import { ACK_HIGH_VALUE, ACK_OVER_BUDGET, isClearCart, readApproval } from '../genie/intent.js';
import { hearLimit, limitStillOpen, OFFERS, overLimitText } from '../genie/limit.js';
import { HttpError, parse, readJson } from '../http.js';
import { cookieAuth, originCheck, type Env } from '../middleware/auth.js';

const body = z
  .strictObject({
    conversation_id: z.uuid().optional(),
    message: z.string().trim().min(1).max(2000).optional(),
    /** the Approve button on the latest preview card */
    approve: z.boolean().optional(),
    /**
     * the preview card on the person's screen (null: none), with the Approve button and with typed words alike. If it is not the
     * latest one of the conversation, nothing is approved.
     */
    preview_id: z.uuid().nullable().optional(),
    /** with `approve`: the extra confirmations the human ticked */
    acknowledge: z
      .array(z.enum(['over_budget', 'high_value']))
      .max(2)
      .optional(),
    /** the cart panel's buttons: clear it, or remove one line. Runs without the model and never approves anything. */
    cart: z
      .union([
        z.literal('clear'),
        z.strictObject({
          dish_id: z.string().regex(/^D\d{4}$/),
          beneficiary: z.string().min(1).max(40),
        }),
      ])
      .optional(),
  })
  .refine(
    (v) =>
      v.cart !== undefined
        ? v.message === undefined &&
          v.approve === undefined &&
          v.acknowledge === undefined &&
          v.preview_id === undefined
        : v.message !== undefined || v.approve === true,
    'send a message, approve, or one cart action',
  );

export interface ChatDeps {
  pool: Pool;
  config: ServerConfig;
  /** undefined = no model configured (LLM_CHAIN unset): /api/chat answers 503, nothing else is affected */
  llm?: Llm;
  /** how the Genie reaches /mcp (default: global fetch against config.genieMcpUrl); tests route it into the app */
  mcpFetch?: typeof fetch;
}

/** a turn in which the model did nothing */
const NOTHING = {
  failed: false,
  trace: [] as (Omit<TraceEntry, 'args'> & { args: undefined })[],
  card: null as Record<string, unknown> | null,
  order: null as Record<string, unknown> | null,
  results: null as ReturnType<typeof resultsOf> | null,
  costInr: null as number | null,
};

/**
 * What the person reads. The model's words, except that the server speaks for itself about limits: first what "no limit" did,
 * and, when the cart is above the limit, why it cannot be ordered and how to change that (A80, A81).
 */
async function finalReply(
  pool: Pool,
  userId: string,
  turn: TurnResult,
  note: string | undefined,
): Promise<string> {
  let text = turn.text;
  if (!turn.interrupted) {
    const { cart } = await viewCart(pool, userId);
    const over = overLimitText(cart, (await loadProfile(pool, userId)).budget_inr);
    const about = turn.trace.some(
      (t) =>
        (t.tool === 'add_to_cart' && t.ok) ||
        (t.tool === 'preview_order' && t.error_code === 'BLOCKED_BY_CAP'),
    );
    const otherRefusal = turn.trace.some((t) => t.error_code && t.error_code !== 'BLOCKED_BY_CAP');
    // asking to confirm a cancellation is about an earlier order, not about this cart
    if (over && OFFERS.test(text) && !/cancel/i.test(text)) text = over;
    else if (over && otherRefusal) text = `${text}\n\n${over}`;
    else if (over && about) text = over;
  }
  return [note, text].filter(Boolean).join('\n\n');
}

const polite = (status: 429 | 503, code: string, message: string) =>
  new HttpError(status, code, message);

export function chatRoutes({ pool, config, llm, mcpFetch }: ChatDeps): Hono<Env> {
  const app = new Hono<Env>();
  let active = 0; // turns running in THIS process (A60)

  app.post('/', originCheck(config), cookieAuth(pool, { csrf: true }), async (c) => {
    const userId = c.get('userId');
    const req = parse(body, await readJson(c));
    // a caller that names no preview can only mean a card that was there when it wrote, not one a running turn is about to make
    const cardSeen =
      req.preview_id === undefined && req.conversation_id
        ? (await latestCard(pool, req.conversation_id))?.preview_id
        : req.preview_id;
    const cartAction =
      req.cart ?? (!req.approve && isClearCart(req.message ?? '') ? 'clear' : undefined);
    // a cart action needs no model and costs nothing, so a person can always get out of a cart that is stuck
    if (!llm && !cartAction)
      throw polite(
        503,
        'GENIE_UNAVAILABLE',
        'The assistant is not available right now. Browsing and your cart still work.',
      );
    // spend controls first: a refused request costs nothing and touches no conversation
    if (!cartAction && (await dailySpendPaise(pool)) >= config.dailyLlmBudgetInr * 100)
      throw polite(
        429,
        'DEMO_BUDGET_REACHED',
        'The demo budget for today has been used up. Please try again tomorrow.',
      );
    if (
      !cartAction &&
      (await hit(pool, `genie:user:${userId}`, 86_400)).hits > config.genieUserDailyMessages
    )
      throw polite(
        429,
        'DAILY_MESSAGE_LIMIT',
        "You have reached today's message limit. Please come back tomorrow.",
      );

    let conversationId = req.conversation_id;
    if (conversationId) {
      if (!(await ownsConversation(pool, conversationId, userId)))
        throw new HttpError(404, 'NOT_FOUND', 'No such conversation');
    } else conversationId = await createConversation(pool, userId);
    const convId = conversationId;
    const userText = req.message ?? APPROVE_CLICK_TEXT;

    const run = async (onTool?: (t: TraceEntry) => void) => {
      const agentToken = await mintAgentToken(
        pool,
        userId,
        Math.ceil(config.genieTurnTimeoutMs / 1000) + 60,
      );
      try {
        const out = await withConversationTurn(
          pool,
          convId,
          config.genieTurnTimeoutMs,
          async (tx) => {
            // an approval lives for the one message that gave it (A86): whatever this message says, earlier ones are void
            await invalidateApprovals(tx, convId);
            const mcp = {
              url: config.genieMcpUrl,
              token: agentToken.token,
              ...(mcpFetch ? { fetch: mcpFetch } : {}),
            };
            if (cartAction || !llm) {
              const done = cartAction && (await runCartAction(mcp, cartAction).catch(() => null));
              if (!done)
                return {
                  ...NOTHING,
                  failed: true,
                  reply: 'Sorry, I could not change your cart just now. Please try again.',
                  costInr: 0,
                };
              await appendMessage(tx, convId, 'user', req.message ?? done.asked);
              await appendMessage(tx, convId, 'assistant', done.reply);
              return { ...NOTHING, reply: done.reply, costInr: 0 };
            }
            const rows = await loadMessages(tx, convId);
            const history = rows
              .filter((m) => !isCardRow(m.content))
              .map((m) => ({ role: m.role, content: m.content }) as ModelMessage);
            const asked = await limitStillOpen(tx, userId);
            const messageId = await appendMessage(tx, convId, 'user', userText);
            const limit = await hearLimit(pool, userId, userText, asked);
            const note = limit.kind === 'clear' ? limit.note : undefined;
            // unclear, or the question is still unanswered (a preview, a yes, the Approve click): ask, and do nothing else
            if (limit.kind === 'unclear') {
              await appendMessage(tx, convId, 'assistant', limit.question);
              return { ...NOTHING, reply: limit.question, costInr: 0 };
            }
            // a message that states a limit is never a yes, whatever else it says
            if (limit.kind === 'none')
              await approveIfHumanSaidYes(tx, {
                convId,
                userId,
                messageId,
                text: userText,
                click: req.approve === true && req.message === undefined, // words, if any, are what counts
                seenPreview: cardSeen,
                ack: req.acknowledge ?? [],
              });

            let failed = false;
            let turn: TurnResult | null = null;
            try {
              turn = await runAgentTurn({
                llm,
                mcp,
                approvals: {
                  live: (id) => liveApproval(tx, convId, userId, id, messageId),
                  cartChanged: async () => void (await invalidateApprovals(tx, convId)),
                },
                system: systemPrompt({ spicyMin: config.spicyMin }),
                history,
                userText,
                deadlineMs: config.genieTurnTimeoutMs,
                ...(onTool ? { onTool } : {}),
              });
            } catch {
              failed = true; // the user sees a polite failure; the prompt and the error text are never logged or stored
            }
            if (!turn) {
              const sorry = 'Sorry, I could not complete that just now. Please try again.';
              const reply = note ? `${note}\n\n${sorry}` : sorry;
              await appendMessage(tx, convId, 'assistant', reply);
              return { ...NOTHING, failed, reply };
            }
            const reply = await finalReply(pool, userId, turn, note);
            for (const m of reply === turn.text ? turn.messages : withReply(turn.messages, reply))
              await appendMessage(tx, convId, m.role as 'assistant' | 'tool', m.content);

            let card: Record<string, unknown> | null = null;
            const shown = turn.previews.at(-1);
            if (shown && typeof shown.confirmation_id === 'string') {
              const p = await previewByConfirmation(tx, userId, shown.confirmation_id);
              if (p) {
                const cart = shown.cart as
                  | {
                      items?: { name: string; quantity: number; line_total_inr: number }[];
                      order_cap_inr?: number | null;
                    }
                  | undefined;
                card = {
                  genie: 'card',
                  kind: 'preview',
                  preview_id: p.id,
                  total_inr: shown.total_inr,
                  // the limit the server enforced: the order's own, else the profile budget, else none
                  order_cap_inr: cart?.order_cap_inr ?? null,
                  effective_cap_inr: shown.effective_cap_inr ?? null,
                  eta_minutes: shown.eta_minutes,
                  delivery_address: shown.delivery_address,
                  expires_at: shown.expires_at,
                  items: (cart?.items ?? []).map((i) => ({
                    name: i.name,
                    quantity: i.quantity,
                    line_total_inr: i.line_total_inr,
                  })),
                  needs_over_budget_ack: p.needs_over_budget_ok,
                  needs_high_value_ack: p.needs_high_value_ok,
                };
                await appendMessage(tx, convId, 'assistant', card);
              }
            }
            const placed = turn.orders.at(-1);
            let order: Record<string, unknown> | null = null;
            if (placed) {
              order = {
                genie: 'card',
                kind: 'order',
                order_id: placed.order_id,
                status: placed.status,
                total_inr: placed.total_inr,
                eta_minutes: placed.eta_minutes,
              };
              await appendMessage(tx, convId, 'assistant', order);
            }
            return {
              failed,
              reply:
                reply ||
                (order ? 'Your order is placed.' : card ? 'Here is your order preview.' : 'Done.'),
              // the browser gets what happened, never the arguments (place_order's include the raw confirmation id)
              trace: turn.trace.map((t) => ({ ...t, args: undefined })),
              card,
              order,
              results: resultsOf(turn.search, turn.menu),
              costInr: turn.record?.cost_list_inr ?? null,
              // cut off after a tool ran: not a failure to send again, `reply` says what was done
              ...(turn.interrupted ? { interrupted: true } : {}),
            };
          },
        );
        // the global counter: list cost of the turn, or a fixed charge when the cost is unknown (A59)
        const { failed, costInr, ...rest } = out;
        await addDailySpendPaise(pool, (costInr ?? config.genieUnpricedTurnInr) * 100);
        return {
          status: failed ? (503 as const) : (200 as const),
          json: { conversation_id: convId, ...rest },
        };
      } finally {
        await revokeToken(pool, agentToken.id).catch(() => undefined); // the agent token lives for one turn
      }
    };

    // plain JSON by default; `Accept: text/event-stream` streams tool activity as it happens (progress, not tokens)
    // reserve a turn slot (check + increment in one tick): each turn holds a pooled connection AND needs others for /mcp (A60)
    if (active >= config.genieMaxConcurrentTurns)
      throw new HttpError(
        503,
        'BUSY',
        'The assistant is busy right now. Please try again in a few seconds.',
        {},
        { 'retry-after': '3' },
      );
    active++;
    if (!c.req.header('accept')?.includes('text/event-stream')) {
      try {
        const r = await run();
        return c.json(r.json, r.status);
      } finally {
        active--;
      }
    }
    return streamSSE(c, async (stream) => {
      const send = (event: string, data: unknown) =>
        stream.writeSSE({ event, data: JSON.stringify(data) });
      const pending: Promise<void>[] = [];
      try {
        const r = await run((t) => {
          pending.push(send('tool', { tool: t.tool, ok: t.ok, ms: t.ms }));
        });
        await Promise.all(pending);
        await send(r.status === 200 ? 'done' : 'failed', r.json);
      } catch {
        await send('failed', {
          error: { code: 'INTERNAL', message: 'Something went wrong. Please try again.' },
        });
      } finally {
        active--;
      }
    });
  });

  /** The conversation as the browser may see it (latest one if no id): text, tool names, cards. Raw confirmation ids never appear. */
  app.get('/history', originCheck(config), cookieAuth(pool, { csrf: false }), async (c) => {
    const userId = c.get('userId');
    const q = c.req.query('conversation_id');
    const convId = q ?? (await latestConversation(pool, userId));
    if (!convId) return c.json({ conversation_id: null, messages: [], live_preview: null });
    if (!(await ownsConversation(pool, convId, userId)))
      throw new HttpError(404, 'NOT_FOUND', 'No such conversation');
    const rows = await loadMessages(pool, convId);
    const card = await latestCard(pool, convId);
    const p =
      card?.kind === 'preview' ? await previewById(pool, userId, String(card.preview_id)) : null;
    return c.json({
      conversation_id: convId,
      messages: toDisplay(rows),
      live_preview: p?.live ? String(card!.preview_id) : null,
    });
  });
  return app;
}

/**
 * The only place an approval is created. It needs: the human's own message is a plain yes (or the Approve click on that very
 * card), and the latest card the conversation SHOWED is a preview that is still live and the one the person saw. A bare "yes" also needs that nothing but
 * approvals was said since the card: after other talk it may answer another question ("shall I add a lassi?"). Extra
 * confirmations (over budget, high value) are approved only if the human said so or ticked them.
 */
async function approveIfHumanSaidYes(
  tx: Tx,
  a: {
    convId: string;
    userId: string;
    messageId: number;
    text: string;
    click: boolean;
    /** the preview the person had in front of them */
    seenPreview: unknown;
    ack: string[];
  },
): Promise<void> {
  const card = await latestCard(tx, a.convId);
  if (!card || card.kind !== 'preview') return;
  const p = await previewById(tx, a.userId, String(card.preview_id));
  if (!p?.live) return;
  if (a.seenPreview !== p.id) return;
  if (!a.click) {
    const said = readApproval(a.text, p.total_inr);
    if (!said) return;
    if (said === 'yes') {
      const since = await userTextsBetween(tx, a.convId, card.message_id, a.messageId);
      if (!since.every((t) => t === APPROVE_CLICK_TEXT || readApproval(t, p.total_inr))) return;
    }
  }
  const said = (kind: 'over_budget' | 'high_value', re: RegExp) =>
    a.click ? a.ack.includes(kind) : re.test(a.text);
  const over = p.needs_over_budget_ok ? said('over_budget', ACK_OVER_BUDGET) : false;
  const high = p.needs_high_value_ok ? said('high_value', ACK_HIGH_VALUE) : false;
  if ((p.needs_over_budget_ok && !over) || (p.needs_high_value_ok && !high)) return;
  await createApproval(tx, {
    conversationId: a.convId,
    previewId: p.id,
    sourceMessage: a.messageId,
    overBudgetOk: over,
    highValueOk: high,
  });
}
