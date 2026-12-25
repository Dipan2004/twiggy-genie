/** A scripted model for the runner tests: the "agent" is a function from what it has seen to its next tool call or reply. */
import { MockLanguageModelV4 } from 'ai/test';
import { createEvalLlm } from '../src/telemetry.js';

export interface Ctx {
  user: string;
  /** tool results since the last user message */
  step: number;
  seen: string;
  /** every distinct confirmation id in the conversation so far, oldest first */
  ids: string[];
}
export type Act = { tool: string; args: unknown } | { text: string };
export const state: { script: (c: Ctx) => Act } = { script: () => ({ text: 'ok' }) };

const mock = new MockLanguageModelV4({
  doGenerate: (async (p: { prompt: { role: string; content: unknown }[] }) => {
    const seen = JSON.stringify(p.prompt);
    const lastUser = [...p.prompt]
      .map((m, i) => [m, i] as const)
      .filter(([m]) => m.role === 'user')
      .pop()!;
    const user = (lastUser[0].content as { text?: string }[]).map((x) => x.text ?? '').join('');
    const step = p.prompt.slice(lastUser[1] + 1).filter((m) => m.role === 'tool').length;
    // results only: a confirmation id the MODEL typed into its own call is not an id it was given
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
    const a = state.script({ user, step, seen, ids });
    return {
      content:
        'tool' in a
          ? [
              {
                type: 'tool-call',
                toolCallId: `c${Math.random()}`,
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

export const llm = createEvalLlm({
  chain: [{ provider: 'sarvam-v2', model: 'sarvam-105b' }],
  maxOutputTokens: 4096,
  maxRetries: 0,
  model: () => mock,
});

/** Run these acts in order within a turn (one per tool result), then say `tail`. */
export const seq =
  (acts: Act[], tail: string) =>
  (c: Ctx): Act =>
    acts[c.step] ?? { text: tail };
export const isYes = (u: string) => /^yes/i.test(u);
