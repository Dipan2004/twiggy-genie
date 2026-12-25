/** T17 / M4 corrections (High 2, Medium 4): every request to a model is recorded, including those of a turn that failed. */
import { MockLanguageModelV4 } from 'ai/test';
import { APICallError, isStepCount, jsonSchema, tool } from 'ai';
import { describe, expect, it } from 'vitest';
import { createEvalLlm } from '../src/telemetry.js';

const usage = {
  inputTokens: { total: 100, noCache: 90, cacheRead: 10, cacheWrite: undefined },
  outputTokens: { total: 20, text: 15, reasoning: 5 },
};
const text = {
  content: [{ type: 'text', text: 'hi' }],
  finishReason: { unified: 'stop', raw: 'stop' },
  usage,
  warnings: [],
};
const toolCall = {
  content: [{ type: 'tool-call', toolCallId: 't1', toolName: 'look', input: '{}' }],
  finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
  usage,
  warnings: [],
};
const http = (statusCode: number) =>
  new APICallError({ message: 'nope', url: 'http://x', requestBodyValues: {}, statusCode });
const model = (...steps: unknown[]) => {
  let n = 0;
  return new MockLanguageModelV4({
    doGenerate: (async () => {
      const s = steps[Math.min(n++, steps.length - 1)];
      if (s instanceof Error) throw s;
      return s;
    }) as never,
  });
};
const pricing = {
  version: 't',
  usd_inr: { rate: 1 },
  models: Object.fromEntries(
    ['a:m', 'b:m'].map((k) => [
      k,
      { currency: 'INR' as const, input: 1000, cached_input: null, output: 1000, verified: false },
    ]),
  ),
};
const args = {
  messages: [{ role: 'user' as const, content: 'x' }],
  tools: {
    look: tool({ inputSchema: jsonSchema({ type: 'object' }), execute: async () => 'seen' }),
  },
  stopWhen: isStepCount(8),
};
const make = (models: Record<string, MockLanguageModelV4>, o: object = {}) =>
  createEvalLlm({
    chain: Object.keys(models).map((p) => ({ provider: p, model: 'm' })),
    maxOutputTokens: 100,
    maxRetries: 0,
    retryBaseMs: 1,
    pricing,
    model: (e) => models[e.provider]!,
    ...o,
  });

describe('the recording model', () => {
  it('one user turn of two steps is two model calls, each with its own tokens and cost', async () => {
    const llm = make({ a: model(toolCall, text) });
    await llm.generate(args);
    const t = llm.take();
    expect(t.records).toHaveLength(1);
    expect(t.calls).toHaveLength(2);
    expect(t.calls[0]).toMatchObject({
      ok: true,
      provider: 'a',
      model: 'm',
      input_tokens: 100,
      output_tokens: 20,
      reasoning_tokens: 5,
      cached_tokens: 10,
      error_class: null,
    });
    expect(t.calls[0]!.cost_list_inr).toBeCloseTo(0.12, 6);
    expect(llm.take()).toEqual({ calls: [], records: [] }); // taken once
  });

  it('a turn that dies on its second step keeps the first step’s tokens and the adapter’s failure record', async () => {
    const llm = make({ a: model(toolCall, http(400)) });
    await expect(llm.generate(args)).rejects.toThrow();
    const t = llm.take();
    expect(t.calls.map((c) => [c.ok, c.input_tokens, c.error_class])).toEqual([
      [true, 100, null],
      [false, null, 'AI_APICallError'],
    ]);
    expect(t.records).toEqual([
      expect.objectContaining({ ok: false, error_class: 'LlmCallError' }),
    ]);
  });

  it('a fallback before a failure stays visible: both providers, the event, and contaminated', async () => {
    const llm = make({ a: model(http(429)), b: model(http(429)) });
    await expect(llm.generate(args)).rejects.toThrow();
    const t = llm.take();
    expect(t.calls.map((c) => c.provider)).toEqual(['a', 'b']);
    expect(t.records[0]!.fallback_events).toHaveLength(2);
    expect(t.records[0]!.contaminated).toBe(true);
  });

  it('a retry is a model call too', async () => {
    const llm = make({ a: model(http(503), text) }, { maxRetries: 1 });
    await llm.generate(args);
    expect(llm.take().calls.map((c) => c.ok)).toEqual([false, true]);
  });

  it('still calls the caller’s own onRecord', async () => {
    const seen: unknown[] = [];
    await make({ a: model(text) }, { onRecord: (r: unknown) => seen.push(r) }).generate(args);
    expect(seen).toHaveLength(1);
  });
});
