/**
 * Genie persistence (T15): conversations, messages, human approvals, and the global daily LLM spend counter.
 * Used ONLY by the /api/chat route; the agent runtime never receives a database handle.
 * The raw confirmation id is never stored: previews are found by sha256 (order_previews.token_hash), as in place_order.
 */
import { createHash } from 'node:crypto';
import type { Pool, Tx } from './pool.js';
import { withTx } from './withTx.js';

type Db = Pool | Tx;
const sha = (s: string): Buffer => createHash('sha256').update(s).digest();

export interface StoredMessage {
  id: number;
  role: 'user' | 'assistant' | 'tool';
  content: unknown;
}
/** A server-written row (a preview card, a placed-order card). Never sent to the model. */
export interface CardRow {
  genie: 'card';
  kind: 'preview' | 'order';
  [k: string]: unknown;
}
export const isCardRow = (c: unknown): c is CardRow =>
  !!c && typeof c === 'object' && !Array.isArray(c) && (c as { genie?: unknown }).genie === 'card';

/**
 * A server-written row (T13): this turn is finished, and this was its answer. It is not a card, and `loadMessages` leaves it out,
 * so neither the model nor the page ever sees it.
 */
export interface FinishedTurn {
  genie: 'turn';
  client_message_id: string;
  body_sha256: string;
  /** what the browser was sent */
  reply: { conversation_id: string; [k: string]: unknown };
}
/** The finished turn of this user's message, in whichever of their conversations it ran. */
export async function finishedTurn(db: Db, userId: string, clientMessageId: string): Promise<FinishedTurn | null> {
  const { rows } = await db.query<{ content: FinishedTurn }>(
    `SELECT m.content FROM messages m JOIN conversations c ON c.id = m.conversation_id
     WHERE c.user_id = $1 AND m.content ->> 'genie' = 'turn' AND m.content ->> 'client_message_id' = $2 LIMIT 1`,
    [userId, clientMessageId],
  );
  return rows[0]?.content ?? null;
}

export async function createConversation(db: Db, userId: string): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    'INSERT INTO conversations (user_id) VALUES ($1) RETURNING id',
    [userId],
  );
  return rows[0]!.id;
}
export async function ownsConversation(db: Db, id: string, userId: string): Promise<boolean> {
  const { rowCount } = await db.query('SELECT 1 FROM conversations WHERE id = $1 AND user_id = $2', [id, userId]);
  return rowCount === 1;
}
export async function appendMessage(
  db: Db,
  conversationId: string,
  role: StoredMessage['role'],
  content: unknown,
): Promise<number> {
  const { rows } = await db.query<{ id: string }>(
    'INSERT INTO messages (conversation_id, role, content) VALUES ($1, $2, $3::jsonb) RETURNING id',
    [
      conversationId,
      role,
      // a model can write a NUL or half an emoji, which jsonb refuses: repair it (the escape, not the same letters typed as text)
      JSON.stringify(content).replace(
        /(?<!\\)((?:\\\\)*)\\u(0000|d[89a-f][0-9a-f]{2})/g,
        (_, before: string, code: string) => before + (code === '0000' ? '' : '\ufffd'),
      ),
    ],
  );
  return Number(rows[0]!.id);
}
/** The most recent `limit` rows in order, starting at a user message so a tool call is never separated from its result. */
export async function loadMessages(db: Db, conversationId: string, limit = 60): Promise<StoredMessage[]> {
  const { rows } = await db.query<{ id: string; role: StoredMessage['role']; content: unknown }>(
    `SELECT id, role, content FROM (
       SELECT id, role, content FROM messages
       WHERE conversation_id = $1 AND NOT content @> '{"genie":"turn"}' ORDER BY id DESC LIMIT $2
     ) m ORDER BY id`,
    [conversationId, limit],
  );
  const all = rows.map((r) => ({ id: Number(r.id), role: r.role, content: r.content }));
  const first = all.findIndex((m) => m.role === 'user' && !isCardRow(m.content));
  return first < 0 ? [] : all.slice(first);
}
/** The last thing the assistant said is a question about allergies. Objects are the server's own cards and turn records. */
const ASKS_ALLERGIES = `(role = 'assistant' AND content::text ~* '(allerg|intoleran|avoid)[^.!?]*[?]')`;
export async function askedAllergies(db: Db, conversationId: string): Promise<boolean> {
  const { rows } = await db.query<{ asked: boolean }>(
    `SELECT ${ASKS_ALLERGIES} AS asked FROM messages
     WHERE conversation_id = $1 AND role IN ('user', 'assistant') AND jsonb_typeof(content) <> 'object' ORDER BY id DESC LIMIT 1`,
    [conversationId],
  );
  return rows[0]?.asked ?? false;
}
/** Every message the person typed in this conversation, however old, and every line the server itself wrote (plain strings only). */
export async function plainLines(db: Db, conversationId: string): Promise<{ role: 'user' | 'assistant'; text: string; asked: boolean }[]> {
  const { rows } = await db.query<{ role: 'user' | 'assistant'; text: string; asked: boolean }>(
    `SELECT role, content #>> '{}' AS text, asked FROM (
       SELECT id, role, content, coalesce(lag(${ASKS_ALLERGIES}) OVER (ORDER BY id), false) AS asked FROM messages
       WHERE conversation_id = $1 AND role IN ('user', 'assistant') AND jsonb_typeof(content) <> 'object'
     ) m WHERE jsonb_typeof(content) = 'string' ORDER BY id`,
    [conversationId],
  );
  return rows;
}
/**
 * What the user has typed since the server last asked one of `questions`, in ANY of their conversations (they share one cart), or
 * null if it was never asked, and the conversation it was asked in. Only the server stores a plain string as an assistant row, so the model cannot forge one.
 */
export async function textsSinceQuestion(db: Db, userId: string, questions: string[]): Promise<{ conversation: string; texts: string[] } | null> {
  const { rows } = await db.query<{ conversation: string | null; texts: string[] }>(
    `WITH mine AS (
       SELECT m.id, m.conversation_id, m.role, m.content FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.user_id = $1
     ), q AS (
       SELECT max(id) AS id FROM mine WHERE role = 'assistant' AND jsonb_typeof(content) = 'string' AND content #>> '{}' = ANY($2)
     )
     SELECT (SELECT conversation_id FROM mine WHERE mine.id = q.id) AS conversation,
            ARRAY(SELECT content #>> '{}' FROM mine WHERE role = 'user' AND id > q.id ORDER BY id) AS texts
     FROM q`,
    [userId, questions],
  );
  const { conversation, texts } = rows[0]!;
  return conversation ? { conversation, texts } : null;
}
export async function latestCard(db: Db, conversationId: string): Promise<(CardRow & { message_id: number }) | null> {
  const { rows } = await db.query<{ id: string; content: CardRow }>(
    `SELECT id, content FROM messages
     WHERE conversation_id = $1 AND jsonb_typeof(content) = 'object' AND content ->> 'genie' = 'card'
     ORDER BY id DESC LIMIT 1`,
    [conversationId],
  );
  return rows[0] ? { ...rows[0].content, message_id: Number(rows[0].id) } : null;
}

export interface TurnLocks {
  /** the user and the browser's id for the message: a repeat of it waits here for the first one, even with no conversation yet */
  message?: string | undefined;
  /** absent for a first message: its conversation is created inside this transaction, so nobody else can know it */
  conversation?: string | undefined;
}
/**
 * One chat turn at a time per conversation, and per message. The transaction exists to hold `pg_advisory_xact_lock` for the whole
 * turn (HANDOFF §8). Always message first, then conversation, at most one of each: turns cannot deadlock. It runs under timeouts sized for an LLM turn, not the 15 s defaults meant for cart transactions.
 */
export function withConversationTurn<T>(
  pool: Pool,
  locks: TurnLocks,
  turnTimeoutMs: number,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  return withTx(
    async (tx) => {
      const keys = [locks.message && `genie-message:${locks.message}`, locks.conversation && `genie:${locks.conversation}`];
      for (const key of keys)
        if (key) await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [key]);
      return fn(tx);
    },
    {
      pool,
      timeouts: { statementMs: 15_000, lockMs: turnTimeoutMs, idleInTxMs: turnTimeoutMs + 30_000 },
    },
  );
}

export interface PreviewRef {
  id: string;
  live: boolean;
  needs_over_budget_ok: boolean;
  needs_high_value_ok: boolean;
  total_inr: number;
  /** above the saved budget when positive; null without one */
  over_budget_by_inr: number | null;
}
/**
 * Can still be approved: ACTIVE, unexpired, and the cart has not changed since (the version only ever goes up, and every line or
 * cap change bumps it). place_order checks all of this again under the cart lock; here it stops a dead card offering Approve.
 */
const LIVE = `(status = 'ACTIVE' AND expires_at > now()
        AND cart_version = (SELECT version FROM carts WHERE carts.id = order_previews.cart_id))`;
/** The caller's own preview for a raw confirmation id (foreign or unknown ids find nothing). */
export async function previewByConfirmation(db: Db, userId: string, raw: string): Promise<PreviewRef | null> {
  const { rows } = await db.query<PreviewRef>(
    `SELECT id, ${LIVE} AS live, needs_over_budget_ok, needs_high_value_ok, total_inr,
            total_inr - profile_budget_inr AS over_budget_by_inr
     FROM order_previews WHERE token_hash = $1 AND user_id = $2`,
    [sha(raw), userId],
  );
  return rows[0] ?? null;
}
export async function previewById(db: Db, userId: string, id: string): Promise<PreviewRef | null> {
  const { rows } = await db.query<PreviewRef>(
    `SELECT id, ${LIVE} AS live, needs_over_budget_ok, needs_high_value_ok, total_inr,
            total_inr - profile_budget_inr AS over_budget_by_inr
     FROM order_previews WHERE id = $1 AND user_id = $2`,
    [id, userId],
  );
  return rows[0] ?? null;
}

/** What the person typed in this conversation after message `after` and before message `before`. */
export async function userTextsBetween(
  db: Db,
  conversationId: string,
  after: number,
  before: number,
): Promise<string[]> {
  const { rows } = await db.query<{ t: string }>(
    `SELECT content #>> '{}' AS t FROM messages
     WHERE conversation_id = $1 AND role = 'user' AND id > $2 AND id < $3 ORDER BY id`,
    [conversationId, after, before],
  );
  return rows.map((r) => r.t);
}

/** One row per preview: approving the same preview again renews it, bound to the newest message that approved. */
export async function createApproval(
  db: Db,
  a: { conversationId: string; previewId: string; sourceMessage: number; overBudgetOk: boolean; highValueOk: boolean },
): Promise<void> {
  await db.query(
    `INSERT INTO conversation_approvals (conversation_id, preview_id, source_message, over_budget_ok, high_value_ok)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (conversation_id, preview_id) DO UPDATE
       SET source_message = EXCLUDED.source_message, over_budget_ok = EXCLUDED.over_budget_ok,
           high_value_ok = EXCLUDED.high_value_ok, created_at = now(), invalidated_at = NULL`,
    [a.conversationId, a.previewId, a.sourceMessage, a.overBudgetOk, a.highValueOk],
  );
}
/**
 * The approval given by message `sourceMessage` (the one this turn answers) for THIS confirmation id: not invalidated, and the
 * preview still ACTIVE and unexpired. An approval from any earlier message finds nothing.
 */
export async function liveApproval(
  db: Db,
  conversationId: string,
  userId: string,
  rawConfirmation: string,
  sourceMessage: number,
): Promise<{ previewId: string; overBudgetOk: boolean; highValueOk: boolean } | null> {
  const { rows } = await db.query<{ id: string; over_budget_ok: boolean; high_value_ok: boolean }>(
    `SELECT p.id, a.over_budget_ok, a.high_value_ok
     FROM conversation_approvals a JOIN order_previews p ON p.id = a.preview_id
     WHERE a.conversation_id = $1 AND a.invalidated_at IS NULL AND a.source_message = $4
       AND p.token_hash = $2 AND p.user_id = $3 AND p.status = 'ACTIVE' AND p.expires_at > now()`,
    [conversationId, sha(rawConfirmation), userId, sourceMessage],
  );
  const r = rows[0];
  return r ? { previewId: r.id, overBudgetOk: r.over_budget_ok, highValueOk: r.high_value_ok } : null;
}
export async function invalidateApprovals(db: Db, conversationId: string): Promise<number> {
  const { rowCount } = await db.query(
    'UPDATE conversation_approvals SET invalidated_at = now() WHERE conversation_id = $1 AND invalidated_at IS NULL',
    [conversationId],
  );
  return rowCount ?? 0;
}

// Global daily LLM spend, in paise (1/100 INR), in the existing fixed-window counter table: no schema change.
const SPEND_KEY = 'genie:llm_spend_paise';
export async function dailySpendPaise(db: Db): Promise<number> {
  const { rows } = await db.query<{ hits: number }>(
    `SELECT hits FROM rate_limits WHERE key = $1 AND window_start = date_trunc('day', now())`,
    [SPEND_KEY],
  );
  return rows[0]?.hits ?? 0;
}
export async function addDailySpendPaise(db: Db, paise: number): Promise<void> {
  await db.query(
    `INSERT INTO rate_limits (key, window_start, hits) VALUES ($1, date_trunc('day', now()), $2)
     ON CONFLICT (key, window_start) DO UPDATE SET hits = rate_limits.hits + $2`,
    [SPEND_KEY, Math.max(0, Math.ceil(paise))],
  );
}

/** The user's most recent conversation (the web app reopens it on load), or null. */
export async function latestConversation(db: Db, userId: string): Promise<string | null> {
  const { rows } = await db.query<{ id: string }>(
    'SELECT id FROM conversations WHERE user_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1',
    [userId],
  );
  return rows[0]?.id ?? null;
}
