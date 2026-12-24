/**
 * Per-request budget protection for the benchmark (harness only).
 *
 * Before EVERY HTTP request (retries and streams included) `budgetedFetch` reserves the request's WORST-CASE list cost at
 * the model's list price:
 *   reservation = input_upper(request bytes) x input price + output ceiling x output price
 *   input_upper(bytes) = bytes + ceil(bytes / 4) + 256            (tokens)
 * `bytes` is the UTF-8 length of the ENTIRE serialized request body (messages, history, tool schemas, options). Every BPE or
 * sentencepiece token covers at least one byte of the text it was made from, so the byte length bounds the token count of
 * that text from above; the 25% + 256 margin is for what the server adds that we cannot see (chat-template role markers,
 * tool schemas rendered into the prompt). This is a conservative bound, NOT a token count: no tokenizer for these models is
 * available offline, and real prompts are ~4 bytes per token, so it overestimates the input by about 4x on purpose.
 * Cached tokens are priced as full input. A request whose size cannot be known (a body that is not a string or bytes) is refused.
 *
 * If charged + reserved + this reservation would pass the limit, the request is NOT sent. When the adapter reports a
 * finished call its reservations are replaced by the ACTUAL list cost (once); a failed call, one with no usage, or one that
 * never reported (an interrupted stream) stays charged at its reservation because the provider may have billed it.
 *
 * Reserving is synchronous (check and add in one step), and the wrapper refuses a request that starts while another is still
 * waiting for its response, so one balance can never be spent twice. The ledger assumes ONE sequential caller (the harness).
 *
 * This is an ESTIMATE against list prices, not a billing cap: pricing.json is unverified, a provider may not honour the
 * output ceiling (e.g. count reasoning tokens outside it), and the provider's real invoice can differ.
 */
import type { CallRecord } from '@twiggy/llm';

export class BudgetStop extends Error {
  override name = 'BudgetStop';
}

/** Upper bound on the input tokens of a request body of `bytes` UTF-8 bytes (see the file header). Not an exact count. */
export const inputTokensUpper = (bytes: number): number => bytes + Math.ceil(bytes / 4) + 256;

export class Ledger {
  /** actual list cost of finished calls + the reserved worst case of failed ones */
  charged = 0;
  /** why the ledger refused a request (null until it does) */
  stopped: string | null = null;
  private open: number[] = [];
  private readonly settled = new WeakSet<object>();
  constructor(readonly limit: number) {}
  /** reserved for requests sent and not yet settled (an interrupted stream stays here for good) */
  get reserved(): number {
    return this.open.reduce((a, b) => a + b, 0);
  }
  get openCount(): number {
    return this.open.length;
  }
  /** charged + reserved: what the run may already owe */
  get committed(): number {
    return this.charged + this.reserved;
  }
  reserve(cost: number): void {
    if (!Number.isFinite(cost) || cost < 0) {
      this.stopped = 'a request cost could not be estimated';
      throw new BudgetStop(this.stopped);
    }
    if (this.committed + cost > this.limit) {
      this.stopped = `next request could cost up to INR ${cost.toFixed(4)} and only INR ${(this.limit - this.committed).toFixed(4)} of INR ${this.limit} is left`;
      throw new BudgetStop(this.stopped);
    }
    this.open.push(cost);
  }
  /** a finished call (one generate / stream): swap its reservations for the real cost, or keep them when the cost is unknown. A record counts once. */
  settle(r: Pick<CallRecord, 'ok' | 'cost_list_inr'>): void {
    if (this.settled.has(r)) return;
    this.settled.add(r);
    this.charged += r.ok && r.cost_list_inr !== null ? r.cost_list_inr : this.reserved;
    this.open = [];
  }
}

const bodyBytes = (b: unknown): number | null =>
  typeof b === 'string'
    ? Buffer.byteLength(b, 'utf8')
    : b instanceof ArrayBuffer || ArrayBuffer.isView(b)
      ? b.byteLength
      : null;

/** Wraps fetch so every request reserves its worst-case cost first. `price` returns INR for (input, output) tokens, or null if unpriced. */
export function budgetedFetch(
  real: typeof fetch,
  ledger: Ledger,
  price: (inputTokens: number, outputTokens: number) => number | null,
  fallbackMaxOut: number,
): typeof fetch {
  let waiting = 0; // requests sent whose response has not arrived yet
  const refuse = (why: string): never => {
    ledger.stopped = why;
    throw new BudgetStop(why);
  };
  return (async (input: string | URL | Request, init?: RequestInit) => {
    if (waiting > 0)
      refuse('overlapping requests are not supported: the reservation accounting is sequential');
    const bytes = bodyBytes(init?.body);
    if (bytes === null || input instanceof Request)
      refuse('the request body is not a string or bytes, so its size cannot be bounded');
    let out = fallbackMaxOut;
    try {
      const j = JSON.parse(String(init!.body)) as {
        max_tokens?: unknown;
        max_completion_tokens?: unknown;
      };
      const m = j.max_tokens ?? j.max_completion_tokens;
      if (typeof m === 'number' && m > 0) out = Math.max(out, m);
    } catch {
      /* not JSON: the configured ceiling stands */
    }
    const cost = price(inputTokensUpper(bytes!), out);
    if (cost === null) refuse('no price for this model, so a request cannot be reserved');
    ledger.reserve(cost!);
    waiting++;
    try {
      return await real(input, init);
    } finally {
      waiting--;
    }
  }) as typeof fetch;
}
