export interface ChainEntry {
  provider: string;
  model: string;
}

/** `LLM_CHAIN="groq:openai/gpt-oss-120b,gemini:gemini-2.5-flash"`: explicit and ordered. Nothing is ever added implicitly. */
export function parseChain(spec: string | undefined, known: readonly string[]): ChainEntry[] {
  const parts = (spec ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!parts.length) throw new Error('LLM_CHAIN is empty: name at least one provider:model');
  const seen = new Set<string>();
  return parts.map((p) => {
    const i = p.indexOf(':');
    const provider = p.slice(0, i);
    const model = p.slice(i + 1);
    if (i <= 0 || !model) throw new Error(`LLM_CHAIN entry "${p}" must look like provider:model`);
    if (!known.includes(provider))
      throw new Error(
        `LLM_CHAIN names unknown provider "${provider}" (known: ${known.join(', ')})`,
      );
    if (seen.has(p)) throw new Error(`LLM_CHAIN lists "${p}" twice`);
    seen.add(p);
    return { provider, model };
  });
}
