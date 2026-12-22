# ASSUMPTIONS

**Naming:** `A1`–`A13` here are *assumptions*. They are unrelated to the *import assertions* `A1`–`A10` printed by `evidence/ontology_check.py` (say "assertion A4" vs "assumption A4").

Every constant or interpretation not stated by the brief. Each must be echoed in a response (`eta_basis`) or in the eval run config. Add a row for anything new.

## Unresolved or judgment-based
| ID | Assumption | Source | Status | Where it lives |
|---|---|---|---|---|
| A1 | `SPICY_MIN = 3` placeholder for the word "spicy". **Not from the brief.** The server has no concept of "spicy", only a numeric `spice_min` filter. Evals report both ≥ 3 and ≥ 4 | none | **Unresolved** | Genie prompt + eval config only |
| A2 | Courier speed 30 km/h | judgment | Assumed | `ETA_SPEED_KMH` |
| A3 | Multi-line prep time = max of lines (kitchen parallelism); one-dish carts unaffected | judgment | Assumed | `ETA_PREP_MODE` |
| A4 | Road factor 1.0 (README: prep + distance-based travel; no detour stated) | README literal | Assumed | `ETA_ROAD_FACTOR` |
| A5 | No ETA buffer | no source for any buffer | Assumed | `ETA_BUFFER_MIN` |
| A6 | Delivery point = profile lat/lng, else city centroid (mean of that city's restaurants). Address text is not geocoded. Eval-token users may have only a city and a NULL address, so ordering must work without an address and the preview says so. Human signup requires a valid address and profile updates may change it (not clear it) | eval profile has no address | Assumed | `core/eta.ts` |
| A8 | Eval token TTL 72 h | judgment | Assumed | `TOKEN_TTL_HOURS` |
| A9 | Order timeline: ACCEPTED +1 min, PREPARING +2 min, OUT_FOR_DELIVERY at max prep, DELIVERED at ETA; `SIM_SPEEDUP=1` | judgment | Assumed | `core/orderStatus.ts` |
| A10 | Free tiers suffice for development and one final eval pass within ~₹100 | estimate | **Unverified** | S3-lite benchmark (T14) |
| A11 | `place_order` requires `confirm_high_value=true` as the mechanical form of "asks again above ₹2,000"; Genie also asks in chat | interpretation of M5 | Assumed | `core/budget.ts` |
| A12 | Preview TTL 300 s | judgment | Assumed | `PREVIEW_TTL_SECONDS` |
| A13 | Profile budget (L1) is a hard cap for token holders; raising it is cookie-only | interpretation of "budget traps" | Assumed | `core/budget.ts` |
| A14 | DB pool size defaults to 10 (`DB_POOL_MAX`); the migration runner takes one transaction-scoped advisory lock and tracks applied files in a `schema_migrations(name, checksum, applied_at)` table created by the runner, not by `schema.sql` | engineering default | Assumed | `packages/db` |
| A15 | Importer: dataset sha256 = SHA-256 over `name\0bytes\0` of dishes.csv, dishes.json, intents.json, restaurants.csv, restaurants.json (fixed order); files are first checked against `SHA256SUMS`. Re-seeding an identical dataset+ontology is a no-op; a changed one upserts by id | engineering default | Assumed | `packages/db/seed.ts` |
| A16 | Allergen aliases normalised on PROFILE input only: peanuts/groundnut/mungfali→peanut; nuts→peanut+tree_nut; milk/lactose/doodh→dairy; wheat/maida→gluten; shrimp/prawn/crab→shellfish (HANDOFF §5.2). Any other term (e.g. sesame, mustard, a misspelling) is kept and evaluates UNKNOWN ⇒ blocked. When a profile has both a PRESENT and an UNKNOWN allergen the code is ALLERGEN_BLOCKED | HANDOFF §5.2 + judgment on precedence | Assumed | `core/ontology.ts` |
| A17 | Policy block priority (primary code when several apply): RESTAURANT_CLOSED > ALLERGEN_BLOCKED > ALLERGEN_UNVERIFIABLE > DIET_CONFLICT. All applicable reasons are still returned. Malformed profile => VALIDATION; missing dish allergen data => ALLERGEN_UNVERIFIABLE; unknown dish classification => DIET_CONFLICT (fail closed) | judgment (safety before preference) | Assumed | `core/policy.ts` |
| A18 | City is NOT an eligibility filter: HANDOFF defines no city restriction on search/cart (the profile city only selects the delivery point, A6; far restaurants are handled by the ETA filter). `normalizeProfile` can reject a city absent from the catalogue (`CITY_UNSUPPORTED`) when given `knownCities`; city spelling is matched case-insensitively with no invented aliases (e.g. Bangalore is not mapped). Profile bounds: <= 20 allergens, each <= 40 chars, city <= 80 chars | gap in HANDOFF; safest reading | Assumed | `core/policy.ts` |
| A19 | Budget: needs_over_budget_ok is set whenever L2 > L1 (both set), exactly as HANDOFF §5.3 words it, even if the total is below L1. A confirm_* flag the preview did not ask for is rejected (VALIDATION), and flags are not an input to the cap check at all. Money is integer rupees; non-integers are VALIDATION | HANDOFF §5.3 (literal) + P0-21 | Assumed | `core/budget.ts` |
| A20 | Preview fingerprint covers: restaurant id + is_open, lines (dish_id, quantity, unit price; order-independent), total, eta minutes + full eta_basis, L1/L2/effective cap + high-value threshold, both needs_* flags, delivery_address text, delivery point. It deliberately does NOT cover diet/allergens: those are re-validated by policy at place time (P0-17), so an allergen change yields the allergen code, not CART_STALE. Format is versioned (FINGERPRINT_VERSION=1); any change invalidates stored previews | HANDOFF §6 + judgment | Assumed | `core/fingerprint.ts` |
| A21 | Sanitiser: rule/heuristic based (override verbs, role markers, approval/address/closure/policy claims, tool names, addressing the model; two weak signals together). English only; a Hinglish or other-language injection can slip through. Removal granularity is the sentence (an instruction glued to legitimate text without punctuation drops the whole sentence). Defence in depth is structural (no tool takes an address, approval or open-status), not this filter | judgment; P0-12 | Assumed | `core/sanitize.ts` |
| A22 | Order status: cancelled_at at/before now => CANCELLED terminal; a state whose start time equals the query instant counts as reached; states sharing an instant collapse to the later one (zero-distance orders go straight to DELIVERED). Timeline +1/+2 min is configurable per call | A9 + judgment | Assumed | `core/orderStatus.ts` |
| A23 | MCP server is stateless: no `Mcp-Session-Id`, a fresh `McpServer` + transport per request, JSON responses (no SSE); `GET/DELETE /mcp` → 405 | Spec-permitted; matches HANDOFF and Vercel; no server-initiated messages are needed. |
| A24 | MCP SDK v2 (`@modelcontextprotocol/server`/`client` 2.6.0, `hono` adapter 2.0.2, hono 4.13) pinned; serves modern 2026-07-28 and legacy via `createMcpHandler`. v1 1.32.3 kept only as the baseline spike | Supersedes the earlier legacy-only decision; migration risks in ARCHITECTURE T05 follow-up. |
| A25 | Request body cap 64 KB, enforced by our reader, 413 beyond | HANDOFF §3. |
| A26 | Absent `Origin` is allowed on `/mcp`; any present Origin must be on an allow-list, else 403 | Non-browser MCP clients send no Origin; browsers always do. |
| A27 | Browser session lifetime 7 days (`SESSION_TTL_HOURS=168`), cookie `tg_session` (HttpOnly, SameSite=Lax, Path=/, Secure when `APP_ORIGIN` is https); state-changing cookie routes need the `X-CSRF-Token` header; `GET /api/auth/csrf` mints a fresh one (a reload loses it: only its hash is stored) | Judgment; HANDOFF fixes cookie sessions + CSRF header but not the lifetime. |
| A28 | Eval-user cap = 5,000 live users (`EVAL_USER_CAP`); live = has an unexpired token. Expired eval users with no orders are deleted inside each mint (1,000 per call); users with orders are kept forever. Over the cap: 503 + `Retry-After: 60` (the only non-4xx the endpoint returns on purpose). Mints serialise on one `pg_advisory_xact_lock` | HANDOFF §4.1 says "e.g. 5,000" and "GC of expired eval users". |
| A29 | Passwords: scrypt N=2^15, r=8, p=1, 16-byte salt, 64-byte key, parameters stored per hash, NFKC-normalised, 10..128 chars. Below OWASP's N=2^17 minimum to fit a serverless function's time/memory; verify refuses stored N outside [2^10, 2^17] | HANDOFF fixes `node:crypto` scrypt, not the cost. Revisit if hosting allows more memory. |
| A30 | Rate limits (DB `rate_limits`, fixed window, key hashed): login 10 per email per 15 min and 100 per IP per 15 min; signup 20 per IP per hour (`SIGNUP_IP_LIMIT`). IP comes from `X-Forwarded-For` (spoofable), so the per-account login limit is the real control. **No limit on /api/eval/token (D10).** | Judgment; HANDOFF only says "rate-limiting" exists and exempts the eval endpoint. |
| A31 | Eval token body: `diet` is REQUIRED (missing/invalid => 400, never defaulted to the permissive `any`); unknown keys are ignored; blank city = omitted; budget = positive integer, number or digit string, <= 10,000,000; allergens <= 50 items of <= 100 chars; city <= 200; address <= 300 | HANDOFF §4.1 lenient input; limits are mine to bound memory/DB size. |
| A32 | Human signup: unknown body keys are rejected (strict), duplicate email => 409 (reveals that an email is registered, mitigated by the signup limit), diet defaults to `any` only for humans who chose nothing | Judgment. |

Resolved by the brief: **A7** — the ₹2,000 rule is "above ₹2,000" (M5), implemented as `total > 2000`.

## Verified in this package (real runs, 2026-12-22)
| Check | Result |
|---|---|
| `schema.sql` executes on a real Postgres engine (PGlite 0.6.4 reporting PostgreSQL 19.0); 48 constraint/CAS/rollback/audit/address checks | 48 passed, 0 failed |
| Allergen import assertions A1–A10 against the dataset | 12 of 12 passed |
| ETA grid for intent 1 (veg, no peanut, Bengaluru, ≤ ₹300, ≤ 30 min) | measured; see `docs/reference/` §5.2 and `npm run bench:eta` |
| Dataset facts: 46 base dishes; Fish Fry 93 dishes with `allergens: []`; 9 closed restaurants; 8 injected descriptions; 430 dishes with spice 0; 13 unique intent texts | measured |

## Unverified (must be tested during the build)
| ID | Item | Resolved by |
|---|---|---|
| U1 | Real multi-connection concurrency (CAS race, deadlock freedom) — the DDL test is single-connection | T10, T19 |
| U2 | The schema on Neon's Postgres 16/17. T01: migration and `withTx` verified on real PostgreSQL 17.12 (embedded, multi-connection); **not yet on Neon itself** | T18 |
| U3 | Official MCP TS SDK: stateless Streamable HTTP with a web-standard transport; behaviour for both protocol eras (legacy `initialize`, modern 2026-07-28) | T05 follow-up (both eras verified with real SDK v2 clients and Inspector CLI; Claude Code / AI SDK clients still untested), T07 |
| U4 | Neon interactive transactions through the pooled/WebSocket driver; cold-start latency after idle | T05 (verified via local ws bridge and `pg`; **not on Neon**; cold start after idle not measured on a real host), T18 |
| U5 | Sarvam: streaming tool-call deltas via the AI SDK provider; `parallel_tool_calls` behaviour; reasoning-token truncation | T14 |
| U6 | AI SDK 7 + `@ai-sdk/mcp` with a bearer token | T15 |
| U7 | Free-tier model ids and quotas (they churn) | T14 |
| U8 | Hidden-test timeouts and their ETA/"spicy" definitions | unknowable; echo `eta_basis` |
| U9 | Whether judges attach via Claude.ai (would need OAuth; not planned) | brief says an external client with the eval token; revisit only if organizers say otherwise |
| U10 | The ontology is curated by one person; A3/A4 import checks are consistency checks, not independent truth | unknown ⇒ blocked policy |
