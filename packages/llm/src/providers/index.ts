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
}
export const PROVIDERS: Record<string, ProviderSpec> = {
  groq: { baseURL: 'https://api.groq.com/openai/v1', keyEnv: 'GROQ_API_KEY' },
  gemini: {
    baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai/',
    keyEnv: 'GEMINI_API_KEY',
  },
  sarvam: {
    baseURL: 'https://api.sarvam.ai/v1',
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
    ...(spec.header ? { headers: { [spec.header]: key } } : { apiKey: key }),
  });
  return p.chatModel(e.model);
}
