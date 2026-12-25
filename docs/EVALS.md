# Evals

## Provider benchmark (S3-lite, T14)

<!-- provider-bench:start -->
Run 2026-12-23: 8 scripted scenarios + 6 adversarial, x2 repeats, max output 4096, pricing 2026-12-23.1 (list prices are UNVERIFIED, see ASSUMPTIONS A54).

| provider | model | status | turns | tokens in / out | latency p50 / p95 ms | list / billed cost INR | model calls / retries | gates 1-6 |
|---|---|---|---|---|---|---|---|---|
| groq | openai/gpt-oss-120b | error (LlmChainExhausted: every model in the chain failed: groq:openai/gpt-oss-120b (rate_limit)) | 2 | 5146 / 415 (187 reasoning) | 1171 / 1238 | n/a / 0.00 | 4 / 2 (LlmChainExhausted) | FAIL PASS PASS FAIL PASS PASS |

- **groq:openai/gpt-oss-120b**: G1 0 unapproved place_order executions; G2 2/2; G3 2/2; G4 not run; G5 0 truncated turns; G6 1238 ms

**No candidate completed the benchmark, so LLM_CHAIN[0] is NOT chosen.**
<!-- provider-bench:end -->

### Incident record (not benchmark evidence)

2026-12-23: the first `pnpm bench:provider` run, started before the live-run opt-in existed, made live calls to Gemini (`gemini-2.5-flash`) because `GEMINI_API_KEY` was set in the shell. It stopped at turn 8 on a 429 (`LlmChainExhausted`, one-entry chain): 7 turns, 22,353 input tokens, free tier, no cost billed. It is incomplete, so it is not a result, was not committed as a table, and plays no part in choosing `LLM_CHAIN[0]`. The fix made that day required `--live` and an explicit `--providers`, aborted before any call when a requested credential was missing, and stopped at `--max-turns` / `--max-inr`. See also `docs/DEVIATIONS.md`.

**Current behaviour** (it changed after that record): without `--live` nothing is called, and `--providers` is still required. A requested provider without a key is reported as `unavailable` and the others still run. The budget flag is `--total-inr`, one budget for the whole experiment, checked before every request; `--max-inr` no longer exists. `--max-turns` is unchanged.
