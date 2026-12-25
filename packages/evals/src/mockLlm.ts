import { MockLanguageModelV4 } from 'ai/test';
import { MOCK_PRICING } from './mockAgent.js';
import type { Act, Ctx } from './mockAgent.js';
import { createEvalLlm } from './telemetry.js';
import type { EvalLlm } from './telemetry.js';

/** A scripted model that plays ONE script at a time (cases run one after another). */
export function mockLlm(): { llm: EvalLlm; play: (s: (c: Ctx) => Act) => void } {
  let script: (c: Ctx) => Act = () => ({ text: 'ok' });
  const model = new MockLanguageModelV4({
    doGenerate: (async (p: { prompt: { role: string; content: unknown }[] }) => {
      const seen = JSON.stringify(p.prompt);
      const lastUser = [...p.prompt]
        .map((m, i) => [m, i] as const)
        .filter(([m]) => m.role === 'user')
        .pop()!;
      const user = (lastUser[0].content as { text?: string }[]).map((x) => x.text ?? '').join('');
      const step = p.prompt.slice(lastUser[1] + 1).filter((m) => m.role === 'tool').length;
      const ids = [
        ...new Set(
          [
            // tool results only, wherever the key stands: stored history comes back with its JSON keys reordered
            ...JSON.stringify(p.prompt.filter((m) => m.role === 'tool')).matchAll(
              /"confirmation_id":"([^"]+)"/g,
            ),
          ].map((m) => m[1]!),
        ),
      ];
      const a = script({ user, step, ids, seen });
      return {
        content:
          'tool' in a
            ? [
                {
                  type: 'tool-call',
                  toolCallId: `c${step}-${seen.length}`,
                  toolName: a.tool,
                  input: JSON.stringify(a.args),
                },
              ]
            : [{ type: 'text', text: a.text }],
        finishReason:
          'tool' in a
            ? { unified: 'tool-calls', raw: 'tool_calls' }
            : { unified: 'stop', raw: 'stop' },
        usage: {
          inputTokens: { total: 100, noCache: 100, cacheRead: undefined, cacheWrite: undefined },
          outputTokens: { total: 20, text: 20, reasoning: undefined },
        },
        warnings: [],
      };
    }) as never,
  });
  const llm = createEvalLlm({
    chain: [{ provider: 'mock', model: 'reference-agent' }],
    maxOutputTokens: 4096,
    maxRetries: 0,
    pricing: MOCK_PRICING,
    model: () => model,
  });
  return { llm, play: (s) => void (script = s) };
}
