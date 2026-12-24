/**
 * Providers are OpenAI-compatible endpoints behind one AI SDK package: no provider SDK is required, and none is special.
 * A model is built only when its chain entry is first used. Keys come from the environment and are never logged.
 */
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { LanguageModel } from 'ai';
import type { ChainEntry } from '../chain.js';

interface ProviderSpec {
  baseURL: string;
  keyEnv: string;
  /** how the key is sent; Sarvam wants `api-subscription-key` */
  header?: string;
  /** last-mile edit of the JSON request body for ONE provider (never applied to the others) */
  transformBody?: (body: Record<string, unknown>) => Record<string, unknown>;
}

/**
 * Groq answers 400 ("property 'reasoning_content' is unsupported") when an assistant message in the history carries the
 * reasoning the model produced, which the SDK echoes back on the next step of a tool turn. Drop ONLY that one property from
 * assistant messages; content, tool_calls, tool_call_id and every other message are left exactly as they were.
 */
export function dropAssistantReasoning(body: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(body.messages)) return body;
  return {
    ...body,
    messages: body.messages.map((m: Record<string, unknown>) => {
      if (m.role !== 'assistant' || !('reasoning_content' in m)) return m;
      const rest = { ...m };
      delete rest.reasoning_content;
      return rest;
    }),
  };
}
export const PROVIDERS: Record<string, ProviderSpec> = {
  groq: {
    baseURL: 'https://api.groq.com/openai/v1',
    keyEnv: 'GROQ_API_KEY',
    transformBody: dropAssistantReasoning,
  },
  gemini: {
    baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai/',
    keyEnv: 'GEMINI_API_KEY',
  },
  sarvam: {
    baseURL: 'https://api.sarvam.ai/v1',
    keyEnv: 'SARVAM_API_KEY',
    header: 'api-subscription-key',
  },
  // same account and key; V2 is the endpoint that serves glm5.3-flash and deepseekv4.1-flash-1214
  'sarvam-v2': {
    baseURL: 'https://api.sarvam.ai/v2',
    keyEnv: 'SARVAM_API_KEY',
    header: 'api-subscription-key',
  },
};
export const KNOWN_PROVIDERS = Object.keys(PROVIDERS);

export function modelFromEnv(
  e: ChainEntry,
  env: Record<string, string | undefined> = process.env,
): LanguageModel {
  const spec = PROVIDERS[e.provider];
  if (!spec) throw new Error(`unknown provider "${e.provider}"`);
  const key = env[spec.keyEnv]?.trim();
  if (!key)
    throw new Error(`${spec.keyEnv} is not set, so ${e.provider}:${e.model} cannot be used`);
  const p = createOpenAICompatible({
    name: e.provider,
    baseURL: spec.baseURL,
    ...(spec.transformBody ? { transformRequestBody: spec.transformBody } : {}),
    ...(spec.header ? { headers: { [spec.header]: key } } : { apiKey: key }),
  });
  return p.chatModel(e.model);
}
