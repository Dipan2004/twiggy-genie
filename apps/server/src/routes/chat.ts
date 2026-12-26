/**
 * POST /api/chat: the Genie turn (T15). Cookie plane + CSRF header + Origin check; the user is whoever the session says.
 * Approvals are created HERE, from the human's raw message (or an Approve click), never by the model or the agent runtime.
 */
import { createHash } from 'node:crypto';
import { setImmediate as nextTick } from 'node:timers/promises';
import {
  addDailySpendPaise,
  appendMessage,
  askedAllergies,
  createApproval,
  createConversation,
  dailySpendPaise,
  finishedTurn,
  invalidateApprovals,
  isCardRow,
  isDbTimeout,
  latestCard,
  latestConversation,
  liveApproval,
  loadMessages,
  ownsConversation,
  plainLines,
  previewByConfirmation,
  previewById,
  textsSinceQuestion,
  userTextsBetween,
  withConversationTurn,
  type FinishedTurn,
  type Pool,
  type Tx,
} from '@twiggy/db';
import { formatInr, type Diet } from '@twiggy/core';
import type { Llm } from '@twiggy/llm';
import type { ModelMessage } from 'ai';
import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import type { Logger } from 'pino';
import { z } from 'zod';
import { createGate } from '../auth/hasher.js';
import { tighten, type Restrictions } from '../auth/restrictions.js';
import { hit, mintAgentToken, revokeToken, tightenProfile } from '../auth/store.js';
import type { ServerConfig } from '../config.js';
import { loadProfile, viewCart } from '../services/cart.js';
import {
  previewForModel,
  runAgentTurn,
  runCartAction,
  systemPrompt,
  unfinishedText,
  withReply,
  type Approvals,
  type TraceEntry,
  type TurnResult,
} from '../genie/agent.js';
import { APPROVE_CLICK_TEXT, resultsOf, toDisplay } from '../genie/display.js';
import {
  ACK_HIGH_VALUE,
  ACK_OVER_BUDGET,
  asksTotal,
  isClearCart,
  limitQuestion,
  readApproval,
} from '../genie/intent.js';
import {
  dishNames,
  hearLimit,
  limitStillOpen,
  OFFERS,
  OVER_LIMIT,
  overLimitText,
} from '../genie/limit.js';
import {
  allergyQuestion,
  answersAllergy,
  appliedText,
  asAnswer,
  beyond,
  describe,
  isSaveQuestion,
  namesNoFood,
  noneSaved,
  ownAllergies,
  readRestrictions,
  readSaveAnswer,
  restrictionsIn,
  safetyText,
  saveQuestion,
  whichQuestion,
  withoutFalseSaves,
  withoutRemoved,
  withoutSafetyLines,
} from '../genie/restrictions.js';
import { HttpError, parse, readJson } from '../http.js';
import { cookieAuth, originCheck, type Env } from '../middleware/auth.js';

const body = z
  .strictObject({
    conversation_id: z.uuid().optional(),
    /** the browser's own id for this request, the same one when it sends the request again: a finished turn is not run twice */
    client_message_id: z.uuid().optional(),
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
  logger: Logger;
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
  /** every allergy and diet stated in this conversation */
  stated: Restrictions,
): Promise<string> {
  const profile = await loadProfile(pool, userId);
  let text = withoutFalseSaves(turn.text, profile.profile, beyond(profile.profile, stated));
  const total = turn.previews.at(-1)?.total_inr;
  const hasTotal = (t: string) => t.replace(/,/g, '').includes(String(total));
  // the total stood in a sentence that was taken out
  if (typeof total === 'number' && hasTotal(turn.text) && !hasTotal(text))
    text = `${text || 'Here is your order preview.'}\nTotal: ${formatInr(total)}.`;
  else if (!text && !turn.previews.length)
    // it only copied the server's line: then the server says what applies
    text = turn.orders.length
      ? turn.text && 'Your order is placed.'
      : turn.text
        ? `Applied in this chat: ${describe(tighten(profile.profile, stated)) || 'no allergies or diet'}.`
        : unfinishedText(turn.trace);
  if (!turn.interrupted) {
    const { cart } = await viewCart(pool, userId);
    const over = overLimitText(cart, profile.budget_inr);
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

/** The server's line about applied allergies is in the stored reply, but it is not the model's: the model does not see it there. */
const forModel = (m: ModelMessage): ModelMessage =>
  m.role === 'assistant' && typeof m.content !== 'string'
    ? {
        ...m,
        content: m.content.map((p) =>
          p.type === 'text' ? { ...p, text: withoutSafetyLines(p.text) } : p,
        ),
      }
    : m;

/** Did the last answer, everything after the person's last message, say that the cart is over the limit? */
const saidOverLimit = (history: ModelMessage[]): boolean =>
  history
    .slice(history.findLastIndex((m) => m.role === 'user') + 1)
    .some(
      (m) =>
        m.role === 'assistant' &&
        (typeof m.content === 'string'
          ? OVER_LIMIT.test(m.content)
          : m.content.some((p) => p.type === 'text' && OVER_LIMIT.test(p.text))),
    );

/** The answer this message already got, or null if its turn never finished. The same id for another request is refused. */
async function savedReply(
  db: Pool | Tx,
  userId: string,
  id: string,
  bodySha256: string,
): Promise<FinishedTurn['reply'] | null> {
  const turn = await finishedTurn(db, userId, id);
  if (turn && turn.body_sha256 !== bodySha256)
    throw new HttpError(
      409,
      'MESSAGE_ID_REUSED',
      'This client_message_id was already used for a different request. Send a new message with a new id.',
    );
  return turn?.reply ?? null;
}

const polite = (status: 429 | 503, code: string, message: string) =>
  new HttpError(status, code, message);

/** Turns that may wait for a slot, and for how long (A93). A waiting turn holds no database connection. */
const MAX_WAITING_TURNS = 8;
const MAX_WAIT_MS = 10_000;
/** Turns one person may have running or waiting, so that nobody fills the queue alone (A95). */
const MAX_TURNS_EACH = 2;

export function chatRoutes({ pool, config, logger, llm, mcpFetch }: ChatDeps): Hono<Env> {
  const app = new Hono<Env>();
  // turns running in THIS process (A60)
  const turns = createGate(config.genieMaxConcurrentTurns, MAX_WAITING_TURNS, {
    maxWaitMs: MAX_WAIT_MS,
    refusal: () =>
      new HttpError(
        503,
        'BUSY',
        'The assistant is busy right now. Please try again in a few seconds.',
        {},
        { 'retry-after': '3' },
      ),
  });
  /** turns running or waiting, per person. A repeat of a message waits in `claim` and is not counted here. */
  const mine = new Map<string, number>();
  /** Waits for a turn slot. Returns the function that gives it back. */
  const takeSlot = async (userId: string): Promise<() => void> => {
    const n = mine.get(userId) ?? 0;
    if (n >= MAX_TURNS_EACH)
      throw new HttpError(
        429,
        'TOO_MANY_MESSAGES',
        'I am still working on your last messages. Please wait for an answer, then send this again.',
        {},
        { 'retry-after': '3' },
      );
    mine.set(userId, n + 1);
    const uncount = () => {
      const left = mine.get(userId)! - 1;
      if (left) mine.set(userId, left);
      else mine.delete(userId);
    };
    try {
      const leave = await new Promise<() => void>((got, refused) => {
        turns.run(() => new Promise<void>((done) => got(done))).catch(refused);
      });
      return () => {
        uncount();
        leave();
      };
    } catch (e) {
      uncount();
      throw e;
    }
  };
  /** messages being answered in THIS process. A repeat waits here, holding no turn slot and no connection */
  const running = new Map<string, Promise<void>>();
  /** Waits until nobody is answering this message, then claims it. Returns the release (safe to call twice). */
  const claim = async (key: string): Promise<() => void> => {
    while (running.has(key)) await running.get(key);
    let done!: () => void;
    const mine = new Promise<void>((r) => (done = r));
    running.set(key, mine);
    return () => {
      if (running.get(key) === mine) running.delete(key);
      done();
    };
  };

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
    const { client_message_id: messageKey, ...asked } = req;
    const bodySha256 = createHash('sha256').update(JSON.stringify(asked)).digest('hex');
    const turnKey = messageKey && `${userId} ${messageKey}`;
    const streamed = c.req.header('accept')?.includes('text/event-stream') ?? false;
    const userText = req.message ?? APPROVE_CLICK_TEXT;

    /** Throws if this turn may not run; otherwise it has a slot, and the caller calls the result to give it back. */
    const admit = async () => {
      // a cart action needs no model and costs nothing, so a person can always get out of a cart that is stuck
      if (!llm && !cartAction)
        throw polite(
          503,
          'GENIE_UNAVAILABLE',
          'The assistant is not available right now. Browsing and your cart still work.',
        );
      if (req.conversation_id && !(await ownsConversation(pool, req.conversation_id, userId)))
        throw new HttpError(404, 'NOT_FOUND', 'No such conversation');
      // each turn holds a pooled connection AND needs others for /mcp (A60)
      const leave = await takeSlot(userId);
      try {
        // spend controls after the wait, so they count what the turns before this one cost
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
        return leave;
      } catch (e) {
        leave();
        throw e;
      }
    };

    /** The turn itself, inside its transaction. What the tools do is committed by /mcp on its own, whatever happens here. */
    const answer = async (
      tx: Tx,
      convId: string,
      token: string,
      said: Said,
      onTool?: (t: TraceEntry) => void,
    ) => {
      // an approval lives for the one message that gave it (A86): whatever this message says, earlier ones are void
      await invalidateApprovals(tx, convId);
      const mcp = {
        url: config.genieMcpUrl,
        token,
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
        // a click is not the person's own words (they may hold a dish name): stored as a part, which no reader of words looks at
        const click = [{ type: 'text', text: done.asked }];
        await appendMessage(tx, convId, 'user', req.message ?? click);
        await appendMessage(tx, convId, 'assistant', done.reply);
        return { ...NOTHING, reply: done.reply, costInr: 0 };
      }
      const rows = await loadMessages(tx, convId);
      const history = rows
        .filter((m) => !isCardRow(m.content))
        .map((m) => ({ role: m.role, content: m.content }) as ModelMessage);
      const asking = await limitStillOpen(tx, userId);
      const chat = await hearRestrictions(tx, { userId, convId, said, text: req.message ?? '' });
      const messageId = await appendMessage(tx, convId, 'user', userText);
      if (chat.reply) {
        await appendMessage(tx, convId, 'assistant', chat.reply);
        const saved = chat.saved ? { profile_saved: true } : {};
        return { ...NOTHING, reply: chat.reply, costInr: 0, ...saved };
      }
      // while it is not known what an allergy is about, nothing else is done: no preview, no yes, no Approve click
      const allergyAnswered =
        said.allergyOpen && answersAllergy(userText, said.asked, said.onlyAsked);
      // "none" answers the allergy question, which was asked last, and not the one about the limit
      const limit =
        asking && allergyAnswered && !said.now.allergens.length
          ? { kind: 'unclear' as const, question: limitQuestion }
          : await hearLimit(pool, userId, userText, asking, saidOverLimit(history));
      const { profile } = await loadProfile(tx, userId);
      if (said.allergyOpen ? !allergyAnswered : namesNoFood(userText)) {
        const lines = [
          chat.applied,
          limit.kind === 'clear' && limit.note,
          limit.kind === 'unclear' && limit.question,
          allergyQuestion, // last, so that the next message is read as its answer
        ].filter((l) => typeof l === 'string');
        for (const l of lines) await appendMessage(tx, convId, 'assistant', l);
        return { ...NOTHING, reply: lines.join('\n\n'), costInr: 0 };
      }
      const none =
        ownAllergies(userText) &&
        !profile.allergens.length &&
        !said.now.allergens.length &&
        !said.lines.includes(noneSaved)
          ? noneSaved
          : undefined;
      // its own row, so that it is known to be said
      if (none) await appendMessage(tx, convId, 'assistant', none);
      const note =
        [limit.kind === 'clear' && limit.note, chat.note].filter(Boolean).join('\n\n') || undefined;
      // unclear, or the question is still unanswered (a preview, a yes, the Approve click): ask, and do nothing else
      if (limit.kind === 'unclear') {
        if (chat.applied) await appendMessage(tx, convId, 'assistant', chat.applied);
        await appendMessage(tx, convId, 'assistant', limit.question);
        const reply = [none, chat.applied, limit.question].filter(Boolean).join('\n\n');
        return { ...NOTHING, reply, costInr: 0 };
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

      const approvals: Approvals = {
        live: (id) => liveApproval(tx, convId, userId, id, messageId),
        cartChanged: async () => void (await invalidateApprovals(tx, convId)),
      };
      let failed = false;
      let turn: TurnResult | null = null;
      try {
        turn = await runAgentTurn({
          llm,
          mcp,
          approvals,
          system: systemPrompt({ spicyMin: config.spicyMin, restrictions: chat.described }),
          history: history.map(forModel),
          userText,
          turnKey,
          deadlineMs: config.genieTurnTimeoutMs,
          ...(onTool ? { onTool } : {}),
        });
      } catch {
        failed = true; // the user sees a polite failure; the prompt and the error text are never logged or stored
      }
      if (!turn) {
        const sorry = 'Sorry, I could not complete that just now. Please try again.';
        const reply = [note, chat.applied, sorry].filter(Boolean).join('\n\n');
        await appendMessage(tx, convId, 'assistant', reply);
        return { ...NOTHING, failed, reply: [none, reply].filter(Boolean).join('\n\n') };
      }
      // The total was asked for, or an allergy or diet added, and the model did not preview: the server does. Not after a turn
      // that was cut off (what it did is not known) or that ordered or cancelled something. It never approves or places.
      if (
        limit.kind === 'none' &&
        !turn.interrupted &&
        !turn.previews.length &&
        // refused, and the cart is as it was: asking again gets the same answer
        turn.trace.findLast((t) => t.tool === 'preview_order' || (t.tool === 'add_to_cart' && t.ok))
          ?.tool !== 'preview_order' &&
        !turn.orders.length &&
        !turn.trace.some((t) => t.ok && t.tool === 'cancel_order') &&
        (chat.applied || asksTotal(req.message ?? '', await dishNames(pool)))
      )
        await previewForModel(mcp, turn, approvals, onTool).catch(() => undefined);
      const shown = turn.previews.at(-1);
      const p =
        typeof shown?.confirmation_id === 'string'
          ? await previewByConfirmation(tx, userId, shown.confirmation_id)
          : null;
      const applied = shown?.applied_restrictions as Applied | undefined;
      // the same words above Approve and in the reply, written here from what preview_order checked: the model has no part in them
      const safety =
        p && applied
          ? safetyText(
              applied,
              (await loadProfile(tx, userId)).profile,
              shown!.allergens_in_cart as string[],
            )
          : undefined;
      const words = await finalReply(pool, userId, turn, note, said.now);
      const reply = safety ? [words || 'Here is your order preview.', safety].join('\n\n') : words;
      for (const m of reply === turn.text ? turn.messages : withReply(turn.messages, reply))
        await appendMessage(tx, convId, m.role as 'assistant' | 'tool', m.content);
      // its own row, a plain string: the model cannot write one, so the next yes is known to answer the server
      if (chat.question) await appendMessage(tx, convId, 'assistant', chat.question);

      let card: Record<string, unknown> | null = null;
      if (shown && p) {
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
          // no amount when only the limit, and not the total, is above the saved budget
          ...(p.needs_over_budget_ok && (p.over_budget_by_inr ?? 0) > 0
            ? { over_budget_by_inr: p.over_budget_by_inr }
            : {}),
          needs_high_value_ack: p.needs_high_value_ok,
          safety,
        };
        await appendMessage(tx, convId, 'assistant', card);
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
        reply: [
          none,
          reply || (order ? 'Your order is placed.' : 'Here is your order preview.'),
          chat.question,
        ]
          .filter(Boolean)
          .join('\n\n'),
        // the browser gets what happened, never the arguments (place_order's include the raw confirmation id)
        trace: turn.trace.map((t) => ({ ...t, args: undefined })),
        card,
        order,
        results: resultsOf(turn.search, turn.menu),
        costInr: turn.record?.cost_list_inr ?? null,
        // cut off after a tool ran: not a failure to send again, `reply` says what was done
        ...(turn.interrupted ? { interrupted: true } : {}),
      };
    };

    const run = async (onTool?: (t: TraceEntry) => void) => {
      let agentToken: { token: string; id: string } | undefined;
      try {
        const out = await withConversationTurn(
          pool,
          { message: turnKey, conversation: req.conversation_id },
          config.genieTurnTimeoutMs,
          async (tx) => {
            // another server process may have finished this message while this one waited for the lock
            const saved = messageKey && (await savedReply(tx, userId, messageKey, bodySha256));
            if (saved) return { status: 200 as const, json: saved, costInr: 0 };
            const convId = req.conversation_id ?? (await createConversation(tx, userId));
            // read under the conversation's lock: everything the person ever stated here goes into the token of this turn
            const lines = await plainLines(tx, convId);
            let before = restrictionsIn([]);
            for (const l of lines)
              if (l.role === 'user') {
                before = restrictionsIn([l.asked ? asAnswer(l.text) : l.text], before);
                await nextTick(); // a long chat must not hold up everyone else's requests
              }
            const text = req.message ?? '';
            const asked = await askedAllergies(tx, convId);
            const said: Said = {
              before,
              now: restrictionsIn([asked ? asAnswer(text) : text], before),
              asked,
              onlyAsked: onlyAllergyAsked(lines, lines.length),
              allergyOpen: await allergyStillOpen(tx, userId, lines),
              lines: lines.filter((l) => l.role === 'assistant').map((l) => l.text),
              last: lines.at(-1)?.role === 'assistant' ? lines.at(-1)!.text : '',
            };
            agentToken = await mintAgentToken(
              pool,
              userId,
              Math.ceil(config.genieTurnTimeoutMs / 1000) + 60,
              said.now,
            );
            const { failed, costInr, ...rest } = await answer(
              tx,
              convId,
              agentToken.token,
              said,
              onTool,
            );
            const json = { conversation_id: convId, ...rest };
            // saved with the turn or not at all. A failed turn is not finished: it may be sent again
            if (messageKey && !failed)
              await appendMessage(tx, convId, 'assistant', {
                genie: 'turn',
                client_message_id: messageKey,
                body_sha256: bodySha256,
                reply: json,
              } satisfies FinishedTurn);
            return { status: failed ? (503 as const) : (200 as const), json, costInr };
          },
        );
        // the global counter: list cost of the turn, or a fixed charge when the cost is unknown (A59)
        await addDailySpendPaise(pool, (out.costInr ?? config.genieUnpricedTurnInr) * 100);
        return out;
      } finally {
        if (agentToken) await revokeToken(pool, agentToken.id).catch(() => undefined); // the agent token lives for one turn
      }
    };

    const release = turnKey ? await claim(turnKey) : () => undefined;
    let leave: () => void;
    try {
      const saved = messageKey && (await savedReply(pool, userId, messageKey, bodySha256));
      if (saved) {
        release();
        return streamed
          ? streamSSE(c, (stream) =>
              stream.writeSSE({ event: 'done', data: JSON.stringify(saved) }),
            )
          : c.json(saved);
      }
      leave = await admit();
    } catch (e) {
      release();
      throw e;
    }
    // plain JSON by default; `Accept: text/event-stream` streams tool activity as it happens (progress, not tokens)
    if (!streamed) {
      try {
        const r = await run();
        return c.json(r.json, r.status);
      } finally {
        leave();
        release();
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
      } catch (e) {
        // the status is sent already, so app.onError never sees this
        const busy = isDbTimeout(e);
        if (busy)
          logger.warn({ code: (e as { code?: string }).code ?? 'pool' }, 'database unavailable');
        else logger.error({ err: (e as Error).message }, 'chat turn failed'); // message only
        await send('failed', {
          error: {
            code: busy ? 'DB_BUSY' : 'INTERNAL',
            message: 'Something went wrong. Please try again.',
          },
        });
      } finally {
        leave();
        release();
      }
    });
  });

  /** The conversation as the browser may see it (latest one if no id): text, tool names, cards. Raw confirmation ids never appear. */
  app.get('/history', originCheck(config), cookieAuth(pool, { csrf: false }), async (c) => {
    const userId = c.get('userId');
    const id = (name: string) => parse(z.uuid().optional(), c.req.query(name) || undefined);
    const q = id('conversation_id');
    // after a dropped connection the page asks whether the turn of its message finished, and gets the conversation it ran in
    const sent = id('client_message_id');
    const finished = sent ? await finishedTurn(pool, userId, sent) : null;
    const known = sent ? { turn_finished: finished !== null } : {};
    const convId = finished?.reply.conversation_id ?? q ?? (await latestConversation(pool, userId));
    if (!convId)
      return c.json({ conversation_id: null, messages: [], live_preview: null, ...known });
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
      ...known,
    });
  });
  return app;
}

/** what preview_order says it checked every dish against */
type Applied = { diet: Diet; allergens: string[] };

type Lines = Awaited<ReturnType<typeof plainLines>>;
/** Just before line `i` stands the allergy question, and the same answer asked nothing else (the limit question comes first). */
const onlyAllergyAsked = (lines: Lines, i: number): boolean => {
  const [before, last] = [lines[i - 2], lines[i - 1]];
  return (
    last?.role === 'assistant' &&
    last.text === allergyQuestion &&
    !(before?.role === 'assistant' && before.text.includes('?'))
  );
};
/** The question was asked in these lines: has it been answered after the last time? Null if it was not asked. */
const allergyAnsweredIn = (lines: Lines): boolean | null => {
  const at = lines.findLastIndex((l) => l.role === 'assistant' && l.text === allergyQuestion);
  if (at < 0) return null;
  return lines.some(
    (l, i) =>
      i > at && l.role === 'user' && answersAllergy(l.text, l.asked, onlyAllergyAsked(lines, i)),
  );
};
/**
 * Open in this conversation, or, as all of a person's conversations share one cart, the last time it was asked in any of them.
 * Read from the stored messages, never from the model.
 */
async function allergyStillOpen(tx: Tx, userId: string, lines: Lines): Promise<boolean> {
  if (allergyAnsweredIn(lines) === false) return true;
  const since = await textsSinceQuestion(tx, userId, [allergyQuestion]);
  if (!since || since.texts.some((t) => answersAllergy(t, true))) return false;
  // a bare "no" counts only where the question was asked
  return !allergyAnsweredIn(await plainLines(tx, since.conversation));
}

/** What the person stated in this conversation, before this message and with it. */
interface Said {
  before: Restrictions;
  now: Restrictions;
  /** the assistant's last words were a question about allergies */
  asked: boolean;
  /** they were the server's question, and nothing else was asked with it */
  onlyAsked: boolean;
  /** the server asked which food an allergy is about, and has no answer yet */
  allergyOpen: boolean;
  /** the server's own lines, and the very last line if it is one */
  lines: string[];
  last: string;
}
/**
 * The allergies and diet of this conversation, beyond the profile (T5). The token already enforces them; here the server says so,
 * asks before it saves them, and reads the answer. Only a clear yes to that question saves. A bare yes right after the question is
 * never an approval of an order, and the words that approve an order never save. `reply`: the whole answer; the model is not asked.
 */
async function hearRestrictions(
  tx: Tx,
  a: { userId: string; convId: string; said: Said; text: string },
): Promise<{
  reply?: string;
  /** the profile changed */
  saved?: boolean;
  /** goes before the model's words */
  note?: string;
  /** this message added something: said even if there is no room for the question */
  applied?: string;
  question?: string;
  described: string;
}> {
  const { before, now, lines, last } = a.said;
  const { profile } = await loadProfile(tx, a.userId);
  const extra = beyond(profile, now);
  const question = extra ? saveQuestion(extra) : undefined;

  if (withoutRemoved(a.text, before)) {
    const rest = extra ? `Still in this chat: ${describe(extra)}.` : 'Nothing else is left here.';
    return {
      reply: `Removed from this chat. ${rest} What is on your profile still applies; you can change that in your profile.`,
      described: '',
    };
  }

  const said = readSaveAnswer(a.text);
  const asked = !!question && lines.includes(question);
  const justAsked = isSaveQuestion(last);
  if (justAsked && said === 'yes') {
    const card = await latestCard(tx, a.convId);
    const p =
      card?.kind === 'preview' ? await previewById(tx, a.userId, String(card.preview_id)) : null;
    if (p?.live || last === whichQuestion) return { reply: whichQuestion, described: '' };
  }
  if (said === 'save' ? lines.some(isSaveQuestion) : justAsked && said === 'yes') {
    if (!extra || !question) return { reply: 'That is already on your profile.', described: '' };
    if (!asked) return { reply: question, described: '' }; // the profile changed since: name what is left to save
    await tightenProfile(tx, a.userId, extra);
    return {
      reply: `Saved to your profile: ${describe(extra)}. It now covers new chats and your other apps too.`,
      saved: true,
      described: '',
    };
  }
  if (extra && (justAsked ? said === 'no' || said === 'dont' : asked && said === 'dont'))
    return {
      reply: `Not saved. It still applies in this chat, and only here: ${describe(extra)}.`,
      described: '',
    };

  const added = extra && JSON.stringify(beyond(profile, before)) !== JSON.stringify(extra);
  const { denied } = readRestrictions(a.text);
  const held = denied.filter((x) => now.allergens.includes(x) && !profile.allergens.includes(x));
  const names = held.map((x) => x.replace(/_/g, ' ')).join(' and ');
  const note = held.length
    ? `I still block ${names} in this chat, because you said so earlier. If that was a mistake, say "remove the ${names} restriction".`
    : denied.some((x) => profile.allergens.includes(x))
      ? 'That allergy is on your profile, so it still applies. Only you can remove it, in your profile.'
      : undefined;
  return {
    ...(note ? { note } : {}),
    ...(added ? { applied: appliedText(extra) } : {}),
    ...(question && (added || !asked) ? { question } : {}),
    described: extra ? describe(extra) : '',
  };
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
  // "over budget" or "high value" about a preview that does not ask for it is a misunderstanding, not a yes
  const readYes = (t: string) =>
    (ACK_OVER_BUDGET.test(t) && !p.needs_over_budget_ok) ||
    (ACK_HIGH_VALUE.test(t) && !p.needs_high_value_ok)
      ? null
      : readApproval(t, p.total_inr);
  if (!a.click) {
    const said = readYes(a.text);
    if (!said) return;
    if (said === 'yes') {
      const since = await userTextsBetween(tx, a.convId, card.message_id, a.messageId);
      if (!since.every((t) => t === APPROVE_CLICK_TEXT || readYes(t))) return;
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
