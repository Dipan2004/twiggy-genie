/**
 * Provider adapter (T13, HANDOFF 9.1): one place that calls a model, so every call is the same shape and every call leaves
 * a record. `LLM_CHAIN` is explicit and ordered; the chain is the ONLY source of models (nothing is added implicitly).
 * Fallback happens only on 429 / 503 / timeout after the retries, on 402, and on finish_reason=length. Auth errors
 * (401 / 403, including Sarvam's 403) are surfaced, never papered over. max output tokens is always set explicitly.
 * What is retried or moved to the next model is ONE model request, never the turn around it: a tool that has run is not run
 * again, and the next attempt carries the same history with its calls and results.
 */
import {
  generateText,
  streamText,
  type GenerateTextResult,
  type LanguageModel,
  type StreamTextResult,
  type ToolSet,
} from 'ai';
import { parseChain, type ChainEntry } from './chain.js';
import {
  classify,
  LlmAuthError,
  LlmCallError,
  LlmChainExhausted,
  type FallbackEvent,
} from './errors.js';
import { costListInr, PRICING, type PricingTable, type Tokens } from './pricing.js';
import { KNOWN_PROVIDERS, modelFromEnv } from './providers/index.js';

type GenArgs = Omit<
  Parameters<typeof generateText>[0],
  'model' | 'maxOutputTokens' | 'maxRetries' | 'abortSignal' | 'timeout'
>;
type StreamArgs = Omit<
  Parameters<typeof streamText>[0],
  'model' | 'maxOutputTokens' | 'maxRetries' | 'abortSignal' | 'timeout' | 'onError'
>;

/** One generate() or stream() (every step, with its retries and fallbacks) as the eval report and the cost report see it. */
export interface CallRecord {
  ok: boolean;
  /** the model that answered (or the last one tried, when ok is false) */
  provider: string;
  model: string;
  finish_reason: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  /** part of output_tokens */
  reasoning_tokens: number | null;
  /** part of input_tokens */
  cached_tokens: number | null;
  /** wall time across every attempt and fallback */
  latency_ms: number;
  /** calls made in total, and how many of them were retries of the same model */
  attempts: number;
  retries: number;
  fallback_events: FallbackEvent[];
  /** a fallback fired and the run did not allow it: the eval must be marked contaminated */
  contaminated: boolean;
  max_output_tokens: number;
  cost_list_inr: number | null;
  cost_billed_inr: number | null;
  pricing_version: string;
  /** true when no price entry exists for this model (cost_list_inr is then null, never 0) */
  pricing_missing: boolean;
  error_class: string | null;
}

export interface LlmConfig {
  chain: ChainEntry[];
  /** required and explicit: LLM_MAX_OUTPUT_TOKENS (reasoning tokens count against it) */
  maxOutputTokens: number;
  /** builds the model of a chain entry, on first use (default: from the environment) */
  model?: (e: ChainEntry) => LanguageModel;
  /** eval runs: false (default) means a fallback marks the call contaminated */
  allowFallback?: boolean;
  /** retries of one request on 429 / 503 / timeout before falling back (default 2) */
  maxRetries?: number;
  /** per model request (default 60 s) */
  timeoutMs?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
  /** providers whose free tier bills nothing: cost_billed_inr is 0 for them (default none: billed = list) */
  freeProviders?: readonly string[];
  usdInr?: number;
  pricing?: PricingTable;
  onRecord?: (r: CallRecord) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export function llmConfigFromEnv(env: Record<string, string | undefined> = process.env): LlmConfig {
  const max = Number(env.LLM_MAX_OUTPUT_TOKENS ?? 4096);
  if (!Number.isSafeInteger(max) || max < 1)
    throw new Error('LLM_MAX_OUTPUT_TOKENS must be a positive integer');
  const usd = env.LLM_USD_INR === undefined ? undefined : Number(env.LLM_USD_INR);
  if (usd !== undefined && !(usd > 0)) throw new Error('LLM_USD_INR must be a positive number');
  return {
    chain: parseChain(env.LLM_CHAIN, KNOWN_PROVIDERS),
    maxOutputTokens: max,
    model: (e) => modelFromEnv(e, env),
    allowFallback: env.LLM_ALLOW_FALLBACK === 'true',
    freeProviders: (env.LLM_FREE_PROVIDERS ?? 'groq,gemini')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    ...(usd !== undefined ? { usdInr: usd } : {}),
  };
}

const redact = (s: string) => s.slice(0, 200).replace(/[A-Za-z0-9_-]{24,}/g, '[redacted]');
const sleepReal = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/* eslint-disable @typescript-eslint/no-explicit-any -- the SDK result types carry generic parameters we do not constrain */
export type TextResult = GenerateTextResult<ToolSet, any, any>;
export type StreamResult = StreamTextResult<ToolSet, any, any>;
/* eslint-enable @typescript-eslint/no-explicit-any */

/** Wraps the chain as one model for the SDK's tool loop. */
type Model = Extract<LanguageModel, { specificationVersion: 'v4' }>;

export interface Llm {
  chain: ChainEntry[];
  /** `deadlineMs`: no model request starts, or runs on, after this long */
  generate(
    args: GenArgs,
    o?: { deadlineMs?: number },
  ): Promise<{ result: TextResult; record: CallRecord }>;
  stream(args: StreamArgs): Promise<{ result: StreamResult; record: Promise<CallRecord> }>;
}

export function createLlm(cfg: LlmConfig): Llm {
  if (!cfg.chain.length) throw new Error('the chain is empty');
  if (!Number.isSafeInteger(cfg.maxOutputTokens) || cfg.maxOutputTokens < 1)
    throw new Error('maxOutputTokens must be set explicitly (a positive integer)');
  const maxRetries = cfg.maxRetries ?? 2;
  const timeoutMs = cfg.timeoutMs ?? 60_000;
  const now = cfg.now ?? (() => performance.now());
  const sleep = cfg.sleep ?? sleepReal;
  const pricing = cfg.pricing ?? PRICING;
  const free = new Set(cfg.freeProviders ?? []);
  const build = cfg.model ?? ((e: ChainEntry) => modelFromEnv(e));
  const models = new Map<string, LanguageModel>();
  const modelOf = (e: ChainEntry) => {
    const k = `${e.provider}:${e.model}`;
    let m = models.get(k);
    if (!m) models.set(k, (m = build(e)));
    return m;
  };

  /** One generate() or stream(). It never goes back to a model it has given up on. */
  interface Turn {
    started: number;
    deadline: number;
    /** the chain entry in use */
    at: number;
    events: FallbackEvent[];
    attempts: number;
    retries: number;
    /** what each answered request used, cut-off answers included: they are billed too */
    spent: (Tokens & { entry: ChainEntry; reasoning: number | null })[];
  }
  const begin = (deadlineMs = Infinity): Turn => {
    const started = now();
    return {
      started,
      deadline: started + deadlineMs,
      at: 0,
      events: [],
      attempts: 0,
      retries: 0,
      spent: [],
    };
  };
  const entryOf = (t: Turn) => cfg.chain[Math.min(t.at, cfg.chain.length - 1)]!;

  /** Get one request answered. `attempt` sends it and reports why the answer should not be used (finish_reason) if that is so. */
  async function walk<T>(
    t: Turn,
    attempt: (
      entry: ChainEntry,
      timeoutMs: number,
    ) => Promise<{ value: T; finishReason?: string | undefined }>,
  ): Promise<T> {
    for (; t.at < cfg.chain.length; t.at++) {
      const entry = entryOf(t);
      let tries = 0;
      for (;;) {
        const left = t.deadline === Infinity ? Infinity : t.deadline - now();
        if (left <= 0) {
          t.events.push({ ...entry, reason: 'timeout', attempts: tries });
          throw new LlmChainExhausted(t.events);
        }
        tries++;
        t.attempts++;
        try {
          const r = await attempt(entry, Math.ceil(Math.min(timeoutMs, left)));
          if (r.finishReason !== 'length') return r.value;
          t.events.push({ ...entry, reason: 'length', attempts: tries });
          break;
        } catch (e) {
          const v = classify(e);
          if (v.kind === 'auth') throw new LlmAuthError(entry.provider, entry.model, v.status);
          if (v.kind === 'fatal') throw fatal(entry, e, v.status);
          if (v.kind === 'retry' && tries <= maxRetries) {
            t.retries++;
            const backoff = Math.min(
              (cfg.retryBaseMs ?? 500) * 2 ** (tries - 1),
              cfg.retryMaxMs ?? 8000,
            );
            await sleep(Math.min(v.retryAfterMs ?? backoff, cfg.retryMaxMs ?? 8000));
            continue;
          }
          t.events.push({
            ...entry,
            reason: v.reason,
            ...(v.status !== undefined ? { status: v.status } : {}),
            attempts: tries,
          });
          break;
        }
      }
    }
    throw new LlmChainExhausted(t.events);
  }

  const fatal = (entry: ChainEntry, e: unknown, status?: number) =>
    new LlmCallError(
      entry.provider,
      entry.model,
      status,
      redact(e instanceof Error ? `${e.name}: ${e.message}` : 'non-error thrown'),
    );

  function finish(t: Turn, end: { reason: string | undefined } | { error: Error }): CallRecord {
    const ok = 'reason' in end;
    const entry = entryOf(t);
    const total = (k: 'input' | 'output' | 'cached' | 'reasoning') => {
      const known = t.spent.map((s) => s[k]).filter((n) => n !== null);
      return known.length ? known.reduce((a, b) => a + b, 0) : null;
    };
    // each request at the price of the model that answered it. Unknown once a turn has failed: the last request may be billed
    const cost = (billed: boolean) =>
      ok
        ? t.spent.reduce<number | null>((sum, s) => {
            const c =
              billed && free.has(s.entry.provider)
                ? 0
                : costListInr(s.entry.provider, s.entry.model, s, pricing, cfg.usdInr);
            return sum === null || c === null ? null : sum + c;
          }, 0)
        : null;
    const r: CallRecord = {
      ok,
      ...entry,
      finish_reason: ok ? (end.reason ?? null) : null,
      input_tokens: total('input'),
      output_tokens: total('output'),
      reasoning_tokens: total('reasoning'),
      cached_tokens: total('cached'),
      latency_ms: Math.round(now() - t.started),
      attempts: t.attempts,
      retries: t.retries,
      fallback_events: t.events,
      contaminated: t.events.length > 0 && !cfg.allowFallback,
      max_output_tokens: cfg.maxOutputTokens,
      cost_list_inr: cost(false),
      cost_billed_inr: cost(true),
      pricing_version: pricing.version,
      pricing_missing: [entry, ...t.spent.map((s) => s.entry)].some(
        (e) => !pricing.models[`${e.provider}:${e.model}`],
      ),
      error_class: ok ? null : end.error.name,
    };
    cfg.onRecord?.(r);
    return r;
  }
  /** Records the failure and gives back the error to throw. */
  const fail = (t: Turn, e: unknown): Error => {
    const error =
      e instanceof LlmAuthError || e instanceof LlmCallError || e instanceof LlmChainExhausted
        ? e
        : fatal(entryOf(t), e);
    finish(t, { error });
    return error;
  };

  return {
    chain: cfg.chain,
    /** One answer, tools included. Each model request is retried, then falls back down the chain on the closed list of reasons. */
    async generate(args: GenArgs, o: { deadlineMs?: number } = {}) {
      const t = begin(o.deadlineMs);
      const model: Model = {
        specificationVersion: 'v4',
        provider: 'chain',
        modelId: 'chain',
        supportedUrls: {},
        doGenerate: (request) =>
          walk(t, async (entry, ms) => {
            const timeout = AbortSignal.timeout(ms);
            const value = await (modelOf(entry) as Model).doGenerate({
              ...request,
              abortSignal: request.abortSignal
                ? AbortSignal.any([request.abortSignal, timeout])
                : timeout,
            });
            t.spent.push({
              entry,
              input: value.usage.inputTokens.total ?? null,
              cached: value.usage.inputTokens.cacheRead ?? null,
              output: value.usage.outputTokens.total ?? null,
              reasoning: value.usage.outputTokens.reasoning ?? null,
            });
            return { value, finishReason: value.finishReason.unified };
          }),
        doStream: () => Promise.reject(new Error('generate() does not stream')),
      };
      try {
        const result = await generateText({
          ...args,
          model,
          maxOutputTokens: cfg.maxOutputTokens,
          maxRetries: 0,
        } as Parameters<typeof generateText>[0]);
        return {
          result: result as TextResult,
          record: finish(t, { reason: result.finishReason }),
        };
      } catch (e) {
        throw fail(t, e);
      }
    },
    /**
     * A streamed answer. A model that fails BEFORE its first part is retried / replaced like generate(); once a part has
     * been delivered, and so before any tool can run, the call is committed to that model (a length cut-off mid-stream or a
     * failure in a later step is not retried or replaced).
     * `record` settles when the stream has finished.
     */
    async stream(args: StreamArgs): Promise<{ result: StreamResult; record: Promise<CallRecord> }> {
      const t = begin();
      const result = await walk(t, async (entry) => {
        const result = streamText({
          ...args,
          model: modelOf(entry),
          maxOutputTokens: cfg.maxOutputTokens,
          maxRetries: 0,
          timeout: timeoutMs,
          onError: () => {},
        } as Parameters<typeof streamText>[0]);
        const peek = result.fullStream[Symbol.asyncIterator]();
        // 'start' and 'start-step' are bookkeeping: the first real part decides whether this model is usable
        let first = await peek.next();
        while (!first.done && (first.value.type === 'start' || first.value.type === 'start-step'))
          first = await peek.next();
        await peek.return?.();
        if (!first.done && first.value.type === 'error') throw first.value.error;
        return { value: result as StreamResult };
      }).catch((e: unknown) => {
        throw fail(t, e);
      });
      const record = Promise.all([result.totalUsage, result.finishReason]).then(([u, f]) => {
        t.spent.push({
          entry: entryOf(t),
          input: u.inputTokens ?? null,
          cached: u.inputTokenDetails.cacheReadTokens ?? null,
          output: u.outputTokens ?? null,
          reasoning: u.outputTokenDetails.reasoningTokens ?? null,
        });
        return finish(t, { reason: f });
      });
      // a caller that only reads the stream and drops `record` must not get an unhandled rejection when the stream breaks;
      // a caller that awaits `record` still sees the rejection
      record.catch(() => undefined);
      return { result, record };
    },
  };
}

/** A run is contaminated if any call fell back while fallback was not allowed (P0-51). */
export const isContaminated = (records: readonly CallRecord[]): boolean =>
  records.some((r) => r.contaminated);
