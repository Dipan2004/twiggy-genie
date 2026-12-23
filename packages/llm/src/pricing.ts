import table from './pricing.json' with { type: 'json' };

export interface ModelPrice {
  currency: 'USD' | 'INR';
  /** per 1,000,000 tokens */
  input: number;
  cached_input: number | null;
  /** reasoning tokens are part of output and billed at this rate */
  output: number;
  verified: boolean;
  note?: string;
}
export interface PricingTable {
  version: string;
  usd_inr: { rate: number };
  models: Record<string, ModelPrice>;
}
export const PRICING = table as unknown as PricingTable;

export interface Tokens {
  input: number | null;
  /** part of `input` that was served from the provider's cache */
  cached: number | null;
  /** includes reasoning tokens */
  output: number | null;
}

/** List-price cost in INR, or null when the model has no price entry or the provider did not report tokens. Never 0 by default. */
export function costListInr(
  provider: string,
  model: string,
  t: Tokens,
  pricing: PricingTable = PRICING,
  usdInr: number = pricing.usd_inr.rate,
): number | null {
  const p = pricing.models[`${provider}:${model}`];
  if (!p || t.input === null || t.output === null) return null;
  const cached = Math.min(t.cached ?? 0, t.input);
  const amount =
    ((t.input - cached) * p.input + cached * (p.cached_input ?? p.input) + t.output * p.output) /
    1e6;
  return p.currency === 'INR' ? amount : amount * usdInr;
}
