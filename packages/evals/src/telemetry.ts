import { costListInr, createLlm, modelFromEnv, PRICING } from '@twiggy/llm';
import type { CallRecord, Llm, LlmConfig } from '@twiggy/llm';
import { wrapLanguageModel } from 'ai';
import type { ModelCall } from './types.js';

/** An Llm whose every request can be read back, including those of a turn that threw. */
export interface EvalLlm extends Llm {
  /** everything recorded since the last take(): one ModelCall per request, one CallRecord per user turn */
  take(): { calls: Omit<ModelCall, 'turn'>[]; records: CallRecord[] };
}

/**
 * The production adapter reports one record per TURN, and hands the record of a failed turn only to `onRecord`. The
 * evaluation needs both, and the individual requests: a middleware around each chain entry's model records every one with
 * its own usage. The adapter itself is unchanged. `onCall` hears of each request as it ends, retries included.
 */
export function createEvalLlm(
  cfg: LlmConfig,
  onCall?: (c: Omit<ModelCall, 'turn'>) => void,
): EvalLlm {
  let calls: Omit<ModelCall, 'turn'>[] = [];
  let records: CallRecord[] = [];
  const pricing = cfg.pricing ?? PRICING;
  const build = cfg.model ?? modelFromEnv;
  const llm = createLlm({
    ...cfg,
    onRecord: (r) => {
      records.push(r);
      cfg.onRecord?.(r);
    },
    model: (e) =>
      wrapLanguageModel({
        model: build(e) as Parameters<typeof wrapLanguageModel>[0]['model'],
        middleware: {
          wrapGenerate: async ({ doGenerate }) => {
            const t0 = performance.now();
            const add = (x: Partial<ModelCall>) => {
              const call = {
                ok: true,
                provider: e.provider,
                model: e.model,
                input_tokens: null,
                output_tokens: null,
                reasoning_tokens: null,
                cached_tokens: null,
                cost_list_inr: null,
                error_class: null,
                ...x,
                latency_ms: Math.round(performance.now() - t0),
              };
              calls.push(call);
              onCall?.(call);
            };
            try {
              const r = await doGenerate();
              const t = {
                input: r.usage.inputTokens.total ?? null,
                cached: r.usage.inputTokens.cacheRead ?? null,
                output: r.usage.outputTokens.total ?? null,
              };
              add({
                input_tokens: t.input,
                output_tokens: t.output,
                cached_tokens: t.cached,
                reasoning_tokens: r.usage.outputTokens.reasoning ?? null,
                cost_list_inr: costListInr(e.provider, e.model, t, pricing, cfg.usdInr),
              });
              return r;
            } catch (err) {
              // the class name only: a provider's message can quote the request
              add({ ok: false, error_class: err instanceof Error ? err.name : 'unknown' });
              throw err;
            }
          },
        },
      }),
  });
  return {
    ...llm,
    take() {
      const out = { calls, records };
      calls = [];
      records = [];
      return out;
    },
  };
}
