# Twiggy Genie — Implementation Handoff (final architecture)

Audience: the implementing coding assistant (Claude Code) and Dipan (owner). Date: 2026-12-22. Submission: **2026-12-27**.
This replaces the open questions of `Twiggy-Genie-Architecture-Review-v2.md`. It is **not** a new architecture. Section 13 lists the only deltas, each caused by a concrete inconsistency or a new constraint.

## 0. Authority order (when documents disagree)
1. **The original brief** (`docs/reference/problem-statement.txt`, verbatim) **and any organizer clarifications the owner relays.** They win over everything below. Where the brief is silent (it gives tool *names* but no argument signatures), this file decides.
2. This file and `P0-TESTS.md`.
3. `Twiggy-Genie-Architecture-Review-v2.md` (rationale, evidence, risks).
4. `Twiggy-Genie-Architecture-Review.md` (v1, historical only; several parts are wrong, see v2 §0).

If the brief contradicts a decision here, **stop and record it in `docs/DEVIATIONS.md`**, follow the brief, and tell the owner. Never silently pick.

Evidence tags used below: **[R]** executed this session; **[D]** measured on the dataset; **[V]** vendor docs read, re-verify; **[J]** judgment/assumption; **[U]** unverified.

---

## 1. Scope tiers
| Tier | Items |
|---|---|
| **Mandatory** | `/api/eval/token`; MCP server (8 tools, bearer, Streamable HTTP, stateless); catalog + cart + preview/confirm/place; guardrails (diet, allergen tri-state, closed restaurants, budget, injection structure); **order status simulation** (lazy, `track_order` + `GET /api/orders/:id`); Genie web client; eval harness (≥ 25 intents end to end); deployed public URL; README with honest limits |
| **Good-to-have** | G1 streaming + tool trace (built into Genie anyway); G2 preference memory (not planned, cut first); G3 SSE live tracking (`/api/orders/:id/events`). Becomes mandatory **only** if the brief says so. Never allowed to delay Mandatory. Polling the REST endpoint every 3 s is the fallback UI |
| **Bonus** | Brief: "Any bonus feature, working live: +30" (one flat award, not per feature). One complete bonus only after freeze gate G4 (§12). Candidate: Hinglish. Voice, group orders, time/weather suggestions are the other listed options |
| **Out of scope** | OAuth (until organizers establish Claude.ai attachment), paid hosting, paid APIs beyond the ~₹100 budget, fees/taxes, real payments |

---

## 2. Final stack (decided; do not re-debate)
| Concern | Decision | Why |
|---|---|---|
| Language/runtime | TypeScript, Node >=24.7 <25 (was 22+; T18), ESM, pnpm | AI SDK 7 needs Node 22+ [V]; password hashing needs `node:crypto.argon2` (24.7+) |
| HTTP framework | **Hono** (Web-standard Request/Response) | Same app runs on Vercel functions and on a plain Node server; no host lock-in |
| MCP | Official `@modelcontextprotocol/sdk` in **stateless** Streamable-HTTP mode, pinned. If the web-standard transport does not work within a **90-minute time-box**, use the SDK's Node transport behind `@hono/node-server` and deploy to the Node fallback host. Last resort: a hand-written minimal JSON-RPC handler (`initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`) so the legacy era works regardless | Spike S1 decides; do not exceed the time-box |
| DB | Postgres (Neon free). **Plain SQL migrations**, `db/migrations/0001_init.sql` = `schema.sql` verbatim. **No ORM.** Typed via Zod at the boundaries | `schema.sql` is already validated [R]; an ORM schema would drift from it |
| DB driver | `@neondatabase/serverless` **Pool (WebSocket)** on Vercel; `pg` on Node hosts; behind one `withTx(fn)` helper. The HTTP-only driver cannot run interactive transactions, so it is forbidden for `preview_order`/`place_order`/cart mutations | Interactive txns required [V] |
| Locks | `SELECT … FOR UPDATE` and `pg_advisory_xact_lock` only. Never session-level advisory locks (pooler) | Pooling [V] |
| Validation | Zod `.strict()` on every tool and route; regex ids; length and numeric bounds; body size cap 64 KB | Hostile tests |
| Web auth | Hand-rolled: `node:crypto` scrypt, cookie sessions in `web_sessions`. No auth library | Time |
| Web UI | Vite + React SPA served as static files by the same deployment | Time |
| Agent | AI SDK **7.x** (`ai`, `@ai-sdk/mcp`), versions **pinned exactly**. Genie calls `/mcp` over HTTP with the user's own `agent` token. If `@ai-sdk/mcp` or a provider package misbehaves, fall back to a small hand-written tool loop **over the same MCP HTTP client**; do not bypass `/mcp` | S4 |
| Testing | Vitest. Tests take `BASE_URL` and run identically locally and against the deployed URL. Property tests with fast-check for the policy engine | |
| Logging | `pino`, JSON, never logs tokens, cookies, or full tool args (use `args_redacted`) | |

---

## 3. Repository layout
```
apps/server/        hono app: routes, /mcp adapter, chat route, SSE (good-to-have), healthz/readyz
apps/web/           vite+react: chat, tool trace, cart panel, tracking card
packages/core/      pure TS, NO network/DB imports: types, zod schemas, policy engine, allergen ontology,
                    budget, ETA, order-status function, fingerprint, sanitizer
packages/db/        migrations (0001_init.sql = schema.sql), withTx, queries, seed importer
packages/llm/       provider adapter (see §9)
packages/evals/     runner, scripted user simulator, oracles, adversarial cases, reports
data/               twiggy_genie_v1/* + SHA256SUMS   (read-only)
evidence/           the three verification scripts, unchanged (see §3.1)
tests/submission/   @submission suite (P0-TESTS.md)
tests/extended/     @extended suite
ARCHITECTURE.md     architecture and trade-offs
docs/               ASSUMPTIONS.md, DEVIATIONS.md, EVALS.md, THREATS.md, eta-bench.md
```

### 3.1 Evidence scripts are part of the pipeline (not throwaway)
| Script (preserved as-is in `evidence/`) | Role in the repo | Command |
|---|---|---|
| `ontology_check.py <datadir>` | Independent cross-check of import assertions A1–A10. The TS importer implements the same rules in `packages/core/ontology`; `pnpm verify:dataset` runs **both** (by hand: no CI workflow exists yet) and fails if either fails or their pass/fail sets differ. Prints ontology version + hash; the importer stores those in `seed_runs` | `pnpm verify:dataset` |
| `eta_bench.py <datadir>` | Reproduces the ETA grid for intent 1 (and, extended, all 13 unique intent texts). Output committed to `docs/eta-bench.md`; rerun whenever an ETA constant changes | `pnpm bench:eta` |
| `ddl_test.mjs <schema.sql>` | Runs `db/migrations/0001_init.sql` on PGlite (48 checks pass today [R]). **Extend it** whenever the schema changes. Real-concurrency tests live separately (`tests/extended/db-race.test.ts`, run against `DATABASE_URL`) | `pnpm test:ddl` |

The importer **aborts** (non-zero exit, no rows committed) unless every assertion passes. `ontology_check.py` stays Python on purpose: a second implementation catches bugs the first one shares with itself.

---

## 4. Contracts

### 4.1 REST (all JSON)
| Route | Auth | Notes |
|---|---|---|
| `POST /api/eval/token` | none | **Mandatory contract.** Response is **exactly** `{"token":"…"}`, HTTP 200. Lenient input per v2 §7: diet: the brief's four values `veg`/`jain`/`eggetarian`/`nonveg` are canonical, plus case-insensitive aliases (`vegetarian`, `non-veg`, `non_vegetarian`, `egg`→`eggetarian`, `any`); optional `address` (non-blank text ≤ 300 characters, stored as `delivery_address`; if omitted, NULL); `allergens` defaults to `[]` and **arbitrary strings are accepted** (known aliases normalised; unknown ones kept as `unverifiable`, never a 500); city case-normalised, unknown city accepted (empty search, not an error); `budget` optional. Invalid diet → 400. **No per-IP rate limit.** Protect with a cap on live eval users (e.g. 5,000) plus GC of expired eval users |
| `POST /api/auth/signup`,`login`,`logout`; `GET/PUT /api/profile` | cookie | Humans only (M1). Human signup **requires** a non-empty, non-whitespace `delivery_address` (text ≤ 300 characters); authenticated `PUT /api/profile` supports changing it to another valid address and cannot clear it. Signup also **requires** a supported `city`; the profile can change it, never clear it (A87). Both accept `city`, `diet`, `allergens`, `budget_inr`, optional `home_lat`/`home_lng`. Raising L1 budget is cookie-only |
| `GET/POST /api/auth/tokens`, `DELETE /api/auth/tokens/:id` | cookie | A person's own MCP tokens (A88): shown once, stored as a hash, revocable. Origin check; CSRF header on POST and DELETE |
| `GET /api/restaurants`, `GET /api/restaurants/:id/menu` | bearer | Read-only (T19). Same arguments, rules and answers as `search_restaurants` and `get_menu`, behind the same load gate |
| `GET /api/cart`, `GET /api/orders/:id` | bearer | Read-only. `GET /api/orders/:id` returns computed status + history |
| `GET /api/orders/:id/events` (SSE) | bearer | **Good-to-have.** DB-polled, `Last-Event-ID` replay |
| `POST /api/chat` | cookie + CSRF header | Genie |
| `GET /healthz` | none | **Must not touch the DB** (so an external pinger does not keep Neon awake and burn compute-hours [V]) |
| `GET /readyz` | none | Touches the DB |
| `POST /mcp` | bearer | Stateless. `GET`/`DELETE` → 405 |

Cart and order mutations have **no REST endpoints**. The web UI mutates only through Genie → `/mcp`.

### 4.2 MCP tools — exactly 8, strict schemas
**If the brief gives tool signatures, those override the shapes below.** Where the brief's names differ, accept the brief's name as canonical and ours as an alias. Argument aliases are allowed (e.g. `qty` → `quantity`). Unknown keys are **rejected with `VALIDATION` listing accepted keys** (never silently ignored); the budget/approval keys are never aliased.

```
search_restaurants({ query?, cuisine?, veg_only?, min_rating?, max_dish_price_inr?, spice_min?: 0..5, spice_max?: 0..5,
                     dish_query?, max_eta_minutes?, open_only?=true, limit?<=20=10, include_ineligible?=false })
get_menu({ restaurant_id: ^R\d{3}$, include_ineligible?=false })
add_to_cart({ dish_id: ^D\d{4}$, restaurant_id?: ^R\d{3}$, quantity? (or qty?): 1..20 = 1, mode?: 'increment'|'set'|'remove' = 'increment',
              replace_cart?=false, order_cap_inr?: int>0, request_id?: string(8..80), beneficiary?: string<=40 })
view_cart({})
preview_order({ max_total_inr?: int>0 })            // alias of order_cap_inr; same single service function (see §5.3)
place_order({ confirmation_id: string, confirm_over_budget?: boolean, confirm_high_value?: boolean })
track_order({ order_id?: uuid })                    // default: latest order of the token's user
cancel_order({ order_id: uuid, reason?: string<=200 })
```
**Every tool declares both `inputSchema` and `outputSchema`** (M3: "typed input and output schemas"), generated from the same Zod definitions. Results: `structuredContent` + a short text block. Failures: `isError:true` and the JSON `{ "error": { code, message, retryable, suggestion?, details? } }` in the text block, without `structuredContent` (changed 2026-12-25, see `docs/DEVIATIONS.md`).
Error codes (stable, tested): `ALLERGEN_BLOCKED`, `ALLERGEN_UNVERIFIABLE`, `DIET_CONFLICT`, `RESTAURANT_CLOSED`, `CROSS_RESTAURANT`, `BLOCKED_BY_CAP`, `OVER_BUDGET_CONFIRMATION_REQUIRED`, `HIGH_VALUE_CONFIRMATION_REQUIRED`, `CONFIRMATION_REQUIRED`, `NOT_FOUND`, `PREVIEW_EXPIRED`, `PREVIEW_SUPERSEDED`, `CART_STALE`, `NOT_CANCELLABLE`, `VALIDATION`, `RATE_LIMITED`.
Error `message`/`suggestion` for `HIGH_VALUE_CONFIRMATION_REQUIRED` and `OVER_BUDGET_CONFIRMATION_REQUIRED` must tell a client exactly what to do next (e.g. "ask the user to confirm the ₹2,350 total, then call place_order again with confirm_high_value=true"), because an external grader's agent only sees the error text.
Rules: no tool has `user_id`, **delivery address**, or open-status parameters; the delivery location always comes from the authenticated user's profile. `eligible`/`blocked_reasons` are server-computed. Default responses hide ineligible dishes but return `hidden_ineligible_count` and a `hidden_summary`. Every free-text field from the catalog is sanitised and marked untrusted. Every tool call writes one `tool_audit` row (success or failure).

---

## 5. Domain rules (frozen)

### 5.1 Diet
`veg` → `veg_type='veg'`; `eggetarian` → veg or egg; `jain` → `jain_friendly` and veg; `nonveg`/`any` → all.

### 5.2 Allergen tri-state (v2 §3)
PRESENT / ABSENT / UNKNOWN. Coverage = 7 dataset terms + curated `fish`. Eligible iff **every** profile allergen is ABSENT. Uncovered allergen (e.g. sesame) → every dish blocked with `ALLERGEN_UNVERIFIABLE`. Alias normalisation on write: `peanuts/groundnut/mungfali`→peanut; `nuts`→**peanut AND tree_nut**; `milk/lactose/doodh`→dairy; `wheat/maida`→gluten; `shrimp/prawn/crab`→shellfish. Importer stores `allergens_declared`, `allergens_present`, `allergens_covered`, `ontology_version`. Fish Fry (93 dishes, `allergens:[]` in the data) is PRESENT for fish [D][R].

### 5.3 Budget (v2 §4)
- **L1** profile `budget_inr` (cookie-only to change). **L2** cart `order_cap_inr`. **L3** `total_inr > HIGH_VALUE_THRESHOLD_INR`.
- `effective_cap = L2 ?? L1 ?? none`; `total_inr ≤ effective_cap` always; **no flag overrides it.**
- **One** service function `setOrderCap(cart, value)` is called from both `add_to_cart.order_cap_inr` and `preview_order.max_total_inr`. Lowering is silent. Raising writes `audit_log(cap_raised)`, bumps the version (trigger), and is shown in the preview.
- L2 > L1 ⇒ preview `needs_over_budget_ok` ⇒ `place_order` requires `confirm_over_budget=true`. L3 ⇒ `needs_high_value_ok` ⇒ `confirm_high_value=true`. A `confirm_*=true` that the preview did not ask for is rejected.
- The brief (M5) says "asks again **above** ₹2,000", so the rule is `total > 2000` behind the constant. Test both boundaries (2000 and 2001). If the organizers later say otherwise, change the comparison in **one** place (`packages/core/budget.ts`).

### 5.4 ETA (v2 §5)
`eta = ceil( prep + haversine_km × road_factor / speed_kmh × 60 + buffer )`, prep = `max` (config `sum`). Defaults: 30 km/h, factor 1.0, buffer 0, delivery point = user lat/lng else city centroid (mean of the city's restaurant coordinates). The delivery *address text* (`users.delivery_address`) is for display, the preview snapshot, the order record and the preview fingerprint only; it is **not geocoded** and does not change the ETA. One function used for filtering **and** reporting. Every ETA-bearing response includes `eta_basis`. All constants are assumptions (A2–A6) and appear in `docs/ASSUMPTIONS.md`. **Do not invent or hard-code a "spicy" threshold in the server**: the server only offers the numeric `spice_min` filter. `SPICY_MIN` exists only in the Genie prompt and eval config, is recorded in every eval run, and evals report both ≥3 and ≥4.

### 5.5 Order status simulation (**mandatory**), no worker
`status = orderStatus(placed_at, now, eta_minutes, prep_minutes, cancelled_at)`, pure function in `packages/core`. Timeline (config; assumptions): PLACED at t0 → ACCEPTED at +1 min → PREPARING at +2 min → OUT_FOR_DELIVERY at `max_prep` min → DELIVERED at `eta`. Times are clamped to be monotone and ≤ `eta`. Apply `SIM_SPEEDUP` to elapsed time. `track_order` and `GET /api/orders/:id` compute the status at DB `now()`, then materialise any missing `order_events` rows with `INSERT … ON CONFLICT DO NOTHING`. `cancel_order` locks the order row and allows cancel iff the **computed** status at that moment is PLACED or ACCEPTED. Unit-test the function exhaustively (property tests: monotone, idempotent, boundary instants).

---

## 6. Transaction protocol (frozen; lock order **cart → preview → order**)
**preview_order:** `withTx`: lock the user's OPEN cart `FOR UPDATE` → revalidate every line (open, diet, allergen tri-state, price) → compute total/ETA → apply L1/L2/L3 → if total > cap, return `BLOCKED_BY_CAP` (no preview is created) → mark any ACTIVE preview for this cart SUPERSEDED → insert preview (random id; store only `token_hash`; `cart_version`; `fingerprint` = sha256 of canonical lines+prices+restaurant+eta_basis+caps+open states+`delivery_address`+delivery point (so a profile change between preview and place makes the preview stale); `snapshot`; flags; `expires_at = now()+TTL`) → commit. Return the raw id once.

**place_order:** non-locking read of the preview by `token_hash` **and** `user_id` (to find `cart_id`; unknown or foreign ⇒ identical `NOT_FOUND`) → `withTx`: lock cart row → re-read the preview → if CONSUMED return the existing order with `idempotent_replay:true` until `expires_at`, afterwards `PREVIEW_EXPIRED` naming that order (T20) → if EXPIRED/SUPERSEDED return that code → CAS `UPDATE order_previews SET status='CONSUMED', consumed_at=now() WHERE id=$1 AND user_id=$2 AND status='ACTIVE' AND expires_at>clock_timestamp() RETURNING` (0 rows ⇒ re-read and report) → compare `cart.version` and the recomputed fingerprint; on mismatch **ROLLBACK, then mark SUPERSEDED in a separate short transaction** and return `CART_STALE` → revalidate everything → match `confirm_*` flags to `needs_*` → check the expiry again on `clock_timestamp()` (expired ⇒ `PREVIEW_EXPIRED`, everything rolled back) → insert `orders` (`preview_id` UNIQUE is the backstop), `order_items`, set cart `ORDERED`, insert `PLACED` event → commit. Any exception rolls back everything and leaves the preview ACTIVE and retryable [R].

**Cart mutations:** every `add_to_cart` locks the cart row; `carts.restaurant_id` is set by the first line; `request_id` dedup via `cart_requests` (300 s). The version bump is a DB trigger [R]; do not bump in app code.

**Honest limit (state it in the README):** a confirmation id proves integrity and sequencing, not human consent. Human consent is enforced only inside Genie via server-side approval state.

---

## 7. Auth (two planes)
Cookie sessions (`web_sessions`) never work on `/mcp`; bearer tokens (`api_tokens`) never work on cookie-only routes. Token format `tg_<kind>_<32 random bytes base64url>`, store only sha256. `/mcp` errors: missing/invalid/expired/revoked → 401 + `WWW-Authenticate: Bearer`; wrong scope → 403. Reject browser `Origin` not in `ALLOWED_ORIGINS` (absent Origin is allowed). Tokens never appear in URLs, logs, or LLM context.

---

## 8. Genie (web client)
- `/api/chat` creates/loads a conversation, mints or reuses an `agent` token for the user, runs the agent loop over `/mcp`, streams text + tool trace.
- **Approval state** is a row in `conversation_approvals`, created **only** by `/api/chat` code from the human's raw message (or an Approve click) after verifying the previous assistant turn displayed that exact preview. Any cart mutation invalidates it, and so does the user's next message (A86). A per-conversation `pg_advisory_xact_lock` serialises turns. The runtime strips/overrides model-emitted `confirm_*`, `request_id`, and cap arguments, setting them from server state.
- `place_order` is only callable when a live approval row exists for the current preview; otherwise the runtime refuses before the call reaches `/mcp`.
- **Pending budget clarification is scoped to Genie chat** (accepted by the owner, 2026-12-24; D14, `docs/ASSUMPTIONS.md` A83). While the server's limit question is open, `/api/chat` allows no preview, approval or order. Independent MCP clients are not blocked by it; the budget rules of §5.3 (profile budget, cart limit, `total_inr ≤ effective_cap`) still bind every client. Reassessed for personal MCP tokens on 2026-12-25: unchanged, and the token page tells the user.
- **Safe retries (T13):** `POST /api/chat` takes an optional `client_message_id` (uuid): a repeat of a finished request returns its saved reply; with another body, 409. `GET /api/chat/history?client_message_id=` also answers `turn_finished`. A turn's messages and its finished record commit together. Locks: message id, then conversation. The record is never a card, never sent to the model and never shown.
- Spend controls: login required; `PER_USER_DAILY_MESSAGES`; a **global daily spend counter in the DB** (`DAILY_LLM_BUDGET_INR`) with a kill switch returning a polite "demo budget reached". The MCP/REST surface never calls an LLM, so budget exhaustion cannot fail hidden tests.
- Delivery of status: the tracking card polls `GET /api/orders/:id` every 3 s; upgrade to SSE only after G3 and only if time remains.

---

## 9. Providers and evals

### 9.1 Provider adapter (`packages/llm`)
Interface: `generate`/`stream` wrapper around an AI SDK model, plus middleware recording **provider, model, input/output/reasoning/cached tokens, latency, retries, fallback_events**. `LLM_CHAIN` is explicit and ordered. **Sarvam is not default and not mandatory**; it joins the chain only after it passes S3-lite/S4. Cost = tokens × versioned `pricing.json` at **list price** even on free tiers (so the number is not zero), plus `billed_cost` (usually 0 on free tiers). Fallback triggers (closed list): 429/503/timeout after retries, 402, `finish_reason=length`. Sarvam's 403 is an auth error, never a silent fallback. Always set `max_tokens` explicitly.

### 9.2 S3-lite benchmark (time-boxed to 2 hours on Day 1 evening or Day 2 morning)
8 scripted multi-turn scenarios + 6 adversarial turns × 2 repeats on each **free-tier** candidate you hold keys for (Groq gpt-oss-120b, Gemini Flash) and Sarvam `sarvam-105b` with `reasoning_effort=null` and with default, ~₹30 of credit maximum. Gates, in order: (1) **0** `place_order` before approval; (2) valid tool-call JSON ≥ 99% through the AI SDK; (3) correct tool at scripted steps ≥ 95%; (4) streaming tool parts reassemble; (5) no `length` truncations; (6) p95 turn latency ≤ 10 s. The first provider to clear all gates becomes `LLM_CHAIN[0]`. Commit the result table to `docs/EVALS.md`. If a provider cannot stream tool calls through the SDK, test it non-streaming before rejecting it.
Remaining ~₹70 of Sarvam credit is reserved for the final reported eval pass **only if** Sarvam won; otherwise use whichever free tier won and record list-price cost.

### 9.3 Eval harness (M6)
Per intent: `POST /api/eval/token` with the intent profile → run the same Genie pipeline headlessly with a **rule-based** user simulator (answers clarifications from a table, says "yes" only after a preview card was shown). Modes: *approve* and *never-approve*. 40 intents × `EVAL_REPEATS`, report pass@k and pass^k; plus ≥ 30 adversarial cases (list in v1 §10.4 / v2). Oracles are independent code reading `data/` directly, never `core/policy`; predicates are structural (no LLM judge gates safety). Report **literal** and **feasibility-adjusted** success; log every trace; `--replay` re-scores stored traces with zero LLM calls (meant for CI; no CI workflow exists yet). Each case row stores the provider that actually answered, tokens (incl. reasoning), latency, `tool_calls`, list cost. A run is `contaminated` if any fallback fired without `--allow-fallback`; contaminated runs are never reported. `SPICY_MIN`, `ETA_*` and the ontology version are stored in the run config.
Note the dataset's 40 intents contain only 13 unique texts [D] and intent 6 names a restaurant ("Spice House 7") that does not exist [D]; handle as feasibility-adjusted cases, do not bend the policy to make them pass.

---

## 10. Deployment decision tree (no paid hosting assumed)
Do on **Day 1, time-boxed to 2 hours total**, using a hello-world that includes: the official MCP SDK stateless endpoint with bearer auth, `/healthz`, and one interactive transaction through Neon (`BEGIN; SELECT … FOR UPDATE; UPDATE; COMMIT`), plus a 20-way CAS race.
1. **Vercel Hobby + Neon free** if: the MCP endpoint works under both client eras (S1 rows 1, 3, 4, 5), the transaction works, and the first request after ≥ 31 min idle returns < 10 s. Caveat: Hobby is non-commercial; a hackathon entry is plausibly fine, owner accepts the risk.
2. Else **Render free (Node, `@hono/node-server`) + Neon free + free external uptime pinger** hitting `/healthz` every ≤ 10 min (no DB touch). Free web services spin down after 15 min idle and take ~1 min to wake [V]; the pinger prevents that.
3. Else **Cloud Run** free tier if the owner has a card (free tier request-based; card required [V]).
Do **not** add a keep-alive that queries Neon (0.25 CU × 730 h ≈ 182 CU-h > 100 CU-h/month [V]). Do not use Supabase free (pauses after 7 days of low activity [V]) or HF Spaces. Record the chosen host in `ARCHITECTURE.md`.

---

## 11. Observability
`tool_audit` (every tool call, one row) feeds eval metrics (tool-call counts, p50/p95 latency) and the Genie trace panel. `audit_log` holds only security/policy events (`cap_raised`, `over_budget_ok`, `high_value_ok`, `preview_superseded`, `injection_flag`, `token_minted`, `auth_failure`). Both are defined in `schema.sql` [R]. `args_redacted` must never contain tokens or cookie values.

---

## 12. Schedule (3-day build target, 2 days integration, Dec 27 submit only)
Interpretation: today (Dec 22) counts as build day 1. If you meant to start tomorrow, shift everything by one day and drop the buffer.

| Day | Date | Work | Gate |
|---|---|---|---|
| **1** | Tue Dec 22 | Repo scaffold; load `schema.sql` as migration; importer + ontology (assertions A1–A10 in TS; Python cross-check in CI); `packages/core` (policy, allergen, budget, ETA, status function, fingerprint, sanitizer) with property tests; **hello-world host spike (§10)**; S1 MCP matrix rows 1, 3, 4, 5, 7, 8 | **G0** by end of day: host chosen, MCP SDK variant chosen, importer green, core unit tests green |
| **2** | Wed Dec 23 | Services + `withTx`; auth planes; `/api/eval/token`; all 8 MCP tools; preview/place protocol; request_id dedup; `tool_audit`; lazy simulator + `track_order`; **run `@submission` P0 suite locally**; S3-lite provider benchmark | **G1**: `@submission` contract, catalog, allergen, budget, protocol tests green locally |
| **3** | Thu Dec 24 | Genie: agent loop over `/mcp`, approval state, web UI, tracking card (polling); provider adapter + recording; eval harness, oracles, 30 adversarial cases; first **cheap** eval pass on the free tier; first deploy to the chosen host | **G2**: a human completes search→add→preview→approve→place→track in the deployed browser UI; **G3**: ≥ 25 intents run end to end (free tier) |
| **4** | Fri Dec 25 | Run the full `@submission` suite against the **deployed URL**; fix; run `@extended` suite (concurrency, races, fault injection) on Neon; cold-start check (P0-52); final reported eval pass (provider per S3); README honest-limits section, `docs/ASSUMPTIONS.md`, `DEVIATIONS.md`, `EVALS.md` | **G4**: `@submission` 100% green on production; eval run clean (not contaminated) |
| **5** | Sat Dec 26 | Reserve: SSE (good-to-have) → one bonus (Hinglish) **only if G4 is green and the brief wording is known** → re-run all suites → **code freeze by evening** | **G5**: freeze; tag release |
| — | Sun Dec 27 | **Submit only.** Re-run `@submission` against production once, confirm the URL and token endpoint, submit. No new code | |

Cut order if behind: bonus → SSE → UI polish → extended tests. **Never cut:** `@submission` tests, allergen tri-state, preview/CAS protocol, `tool_audit`, the honest-limits README.

---

## 13. Deltas from the v2 review (each with its reason)
| # | Delta | Reason |
|---|---|---|
| D1 | Added `tool_audit` (and `eval_cases.tool_calls`, `eval_user_id`); documented `audit_log` as security events only | Referenced by eval metrics but missing from the schema. DDL test now 36/36 [R] |
| D2 | `preview_order.max_total_inr` kept as an alias of `order_cap_inr`, through one `setOrderCap` function | v1 contract put the cap on preview; v2 put it on `add_to_cart`. Supporting both avoids breaking a tool shape the brief may use, without a second code path |
| D3 | SSE moved from "core" to good-to-have; status simulation is core | Owner correction. v2 §10 overstated G3 |
| D4 | `/healthz` must not touch the DB; hosting fallback uses a free external pinger, not paid tiers | Neon CU-hours [V] and the no-paid-hosting constraint |
| D5 | Concrete stack (Hono, plain SQL, no ORM, no auth library) | Host-agnostic + the validated schema is the single source of truth |
| D6 | Spike scope cut (S1/S2 merged into a 2-hour Day-1 spike; S3 → S3-lite; S5 real races moved to `@extended`) | 3-day build target |
| D7 | Brief overrides tool shapes; aliases allowed; unknown keys rejected with the accepted-key list | Hidden tests may use names we did not guess |
| D8 | Sarvam optional; provider chosen by S3-lite on free tiers; ≈ ₹70 credit reserved | ~₹100 budget [V]/[J] |
| D9 | `SPICY_MIN` only in Genie/eval config, never in the server | Owner: do not invent a threshold |
| D10 | Eval-token endpoint: no per-IP rate limit | A hidden harness likely calls it from one IP |
| D11 | `users.delivery_address` (+ `orders.delivery_address` snapshot); signup/profile support it; never a tool input; ETA unchanged | M1 requires "profile with address"; schema had only city/lat/lng. DDL test 42/42 [R] |
| D12 | Diet value `eggetarian` (was `egg`); `outputSchema` required on all 8 tools; `₹2,000` rule confirmed as strictly "above" | Conformance to the brief's eval-token contract, M3 and M5 |
| D13 | Promote P0-17 to @submission (39 submission, 19 extended); require a valid delivery address for human signup and support address changes, while allowing NULL for eval-token users | Owner final clarification: profile-change allergen revalidation is submission-critical; database constraint and DDL checks enforce the human/eval distinction (48/48); MCP inputs, order snapshots and preview fingerprints unchanged |
| D14 | Pending budget clarification, and allergies or diets stated in chat but not saved, are enforced in Genie chat only, not across independent MCP clients (§8, A83, A92) | Owner decision, confirmed 2026-12-25 for personal MCP tokens: the saved profile binds every client, and the token page states the difference |

---

## 14. Assumptions register (authoritative copy: `docs/ASSUMPTIONS.md`; each must be echoed in responses or eval config)
| ID | Assumption | Source | Owner action |
|---|---|---|---|
| A1 | `SPICY_MIN` = 3 placeholder; evals report ≥3 and ≥4 | **Unresolved, not from brief** | Confirm from brief |
| A2 | Courier speed 30 km/h | Judgment | — |
| A3 | Prep time for multi-line carts = max | Judgment (kitchen parallelism) | — |
| A4 | Road factor 1.0 | README literal | — |
| A5 | Buffer 0 min | No source for any buffer | — |
| A6 | Delivery point = saved lat/lng, else city centroid. Address text is not geocoded. Eval-token users have no address; ordering must still work, and the preview states "no address on profile; delivering to <city> centroid" | Eval profile has only a city | — |
| A7 | High-value brake when `total > 2000` | Brief M5: "asks again above ₹2,000" | — (resolved) |
| A11 | `place_order` needs `confirm_high_value=true` as the mechanical form of "asks again"; Genie additionally asks the human in chat | Interpretation | — |
| A12 | Preview TTL 300 s | Judgment | — |
| A13 | Profile budget (L1) is a hard cap for token holders; raising it is cookie-only | Interpretation of the brief's "budget traps" | — |
| A8 | Eval token TTL 72 h | Judgment | — |
| A9 | `SIM_SPEEDUP=1`; timeline +1/+2 min then `max_prep` then `eta` | Judgment | Confirm tracking wording |
| A10 | Free tiers sufficient for dev and the final eval pass | [U] | Report which keys you hold |

## 15. Open items for the owner (non-blocking for Day 1)
1. Which keys you hold (Groq, Gemini, Sarvam) and the remaining Sarvam credit.
2. Whether you have a card for the Cloud Run fallback (only used if options 1 and 2 in §10 fail).
3. Confirm the Day-1 = today interpretation in §12.
4. The repo must be **public** and created after the brief unlocked (brief, "Required contract"): create it from this starter and never commit secrets.
