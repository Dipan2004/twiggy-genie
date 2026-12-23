/**
 * Provider adapter (T13, HANDOFF 9.1): one place that calls a model, so every call is the same shape and every call leaves
 * a record. `LLM_CHAIN` is explicit and ordered; the chain is the ONLY source of models (nothing is added implicitly).
 * Fallback happens only on 429 / 503 / timeout after the retries, on 402, and on finish_reason=length. Auth errors
 * (401 / 403, including Sarvam's 403) are surfaced, never papered over. max output tokens is always set explicitly.
 */
import {
  generateText,
  streamText,
  type GenerateTextResult,
  type LanguageModel,
  type LanguageModelUsage,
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
import { costListInr, PRICING, type PricingTable } from './pricing.js';
import { KNOWN_PROVIDERS, modelFromEnv } from './providers/index.js';

type GenArgs = Omit<
  Parameters<typeof generateText>[0],
  'model' | 'maxOutputTokens' | 'maxRetries' | 'abortSignal' | 'timeout'
>;
type StreamArgs = Omit<
  Parameters<typeof streamText>[0],
  'model' | 'maxOutputTokens' | 'maxRetries' | 'abortSignal' | 'timeout' | 'onError'
>;

/** One model call (with its retries and fallbacks) as the eval report and the cost report see it. */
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
  /** retries of one model on 429 / 503 / timeout before falling back (default 2) */
  maxRetries?: number;
  /** per attempt (default 60 s) */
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

export interface Llm {
  chain: ChainEntry[];
  generate(args: GenArgs): Promise<{ result: TextResult; record: CallRecord }>;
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

  interface Won<T> {
    value: T;
    entry: ChainEntry;
    events: FallbackEvent[];
    attempts: number;
    retries: number;
    started: number;
  }

  /** Walk the chain. `attempt` makes one call and reports why it should not be used (finish_reason) if that is so. */
  async function walk<T>(
    attempt: (model: LanguageModel) => Promise<{ value: T; finishReason?: string | undefined }>,
  ): Promise<Won<T>> {
    const started = now();
    const events: FallbackEvent[] = [];
    let attempts = 0;
    let retries = 0;
    let last: ChainEntry = cfg.chain[0]!;
    try {
      for (const entry of cfg.chain) {
        last = entry;
        let tries = 0;
        for (;;) {
          tries++;
          attempts++;
          try {
            const r = await attempt(modelOf(entry));
            if (r.finishReason === 'length') {
              events.push({ ...entry, reason: 'length', attempts: tries });
              break;
            }
            return { value: r.value, entry, events, attempts, retries, started };
          } catch (e) {
            const v = classify(e);
            if (v.kind === 'auth') throw new LlmAuthError(entry.provider, entry.model, v.status);
            if (v.kind === 'fatal')
              throw new LlmCallError(
                entry.provider,
                entry.model,
                v.status,
                redact(e instanceof Error ? `${e.name}: ${e.message}` : 'non-error thrown'),
              );
            if (v.kind === 'retry' && tries <= maxRetries) {
              retries++;
              const backoff = Math.min(
                (cfg.retryBaseMs ?? 500) * 2 ** (tries - 1),
                cfg.retryMaxMs ?? 8000,
              );
              await sleep(Math.min(v.retryAfterMs ?? backoff, cfg.retryMaxMs ?? 8000));
              continue;
            }
            events.push({
              ...entry,
              reason: v.reason,
              ...(v.status !== undefined ? { status: v.status } : {}),
              attempts: tries,
            });
            break;
          }
        }
      }
      throw new LlmChainExhausted(events);
    } catch (e) {
      cfg.onRecord?.(failure(last, e, events, attempts, retries, now() - started));
      throw e;
    }
  }

  const failure = (
    e: ChainEntry,
    err: unknown,
    events: FallbackEvent[],
    attempts: number,
    retries: number,
    latency: number,
  ): CallRecord => ({
    ok: false,
    ...e,
    finish_reason: null,
    input_tokens: null,
    output_tokens: null,
    reasoning_tokens: null,
    cached_tokens: null,
    latency_ms: Math.round(latency),
    attempts,
    retries,
    fallback_events: events,
    contaminated: events.length > 0 && !cfg.allowFallback,
    max_output_tokens: cfg.maxOutputTokens,
    cost_list_inr: null,
    cost_billed_inr: null,
    pricing_version: pricing.version,
    pricing_missing: !pricing.models[`${e.provider}:${e.model}`],
    error_class: err instanceof Error ? err.name : 'unknown',
  });

  function success(
    w: Won<unknown>,
    usage: LanguageModelUsage,
    finish: string | undefined,
  ): CallRecord {
    const t = {
      input: usage.inputTokens ?? null,
      cached: usage.inputTokenDetails.cacheReadTokens ?? null,
      output: usage.outputTokens ?? null,
    };
    const list = costListInr(w.entry.provider, w.entry.model, t, pricing, cfg.usdInr);
    const r: CallRecord = {
      ok: true,
      ...w.entry,
      finish_reason: finish ?? null,
      input_tokens: t.input,
      output_tokens: t.output,
      reasoning_tokens: usage.outputTokenDetails.reasoningTokens ?? null,
      cached_tokens: t.cached,
      latency_ms: Math.round(now() - w.started),
      attempts: w.attempts,
      retries: w.retries,
      fallback_events: w.events,
      contaminated: w.events.length > 0 && !cfg.allowFallback,
      max_output_tokens: cfg.maxOutputTokens,
      cost_list_inr: list,
      cost_billed_inr: free.has(w.entry.provider) ? 0 : list,
      pricing_version: pricing.version,
      pricing_missing: !pricing.models[`${w.entry.provider}:${w.entry.model}`],
      error_class: null,
    };
    cfg.onRecord?.(r);
    return r;
  }

  return {
    chain: cfg.chain,
    /** One answer. Retries, then falls back down the chain on the closed list of reasons. */
    async generate(args: GenArgs) {
      const w = await walk(async (model) => {
        const result = await generateText({
          ...args,
          model,
          maxOutputTokens: cfg.maxOutputTokens,
          maxRetries: 0,
          timeout: timeoutMs,
        } as Parameters<typeof generateText>[0]);
        return { value: result, finishReason: result.finishReason };
      });
      const record = success(w, w.value.totalUsage ?? w.value.usage, w.value.finishReason);
      return { result: w.value as TextResult, record };
    },
    /**
     * A streamed answer. A model that fails BEFORE its first part is retried / replaced like generate(); once a part has
     * been delivered the call is committed to that model (a length cut-off mid-stream is only recorded, not replaced).
     * `record` settles when the stream has finished.
     */
    async stream(args: StreamArgs): Promise<{ result: StreamResult; record: Promise<CallRecord> }> {
      const w = await walk(async (model) => {
        const result = streamText({
          ...args,
          model,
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
        return { value: result };
      });
      const result = w.value as StreamResult;
      const record = Promise.all([result.totalUsage, result.finishReason]).then(([u, f]) =>
        success(w, u, f),
      );
      return { result, record };
    },
  };
}

/** A run is contaminated if any call fell back while fallback was not allowed (P0-51). */
export const isContaminated = (records: readonly CallRecord[]): boolean =>
  records.some((r) => r.contaminated);
