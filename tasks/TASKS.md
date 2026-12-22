# TASKS — ordered implementation roadmap

Generated from `tasks.json` (the structured source). Work top to bottom; a task may start only when everything in **Depends on** is done. Every task ends with its acceptance criteria met and its listed tests green. Tests refer to rows of `P0-TESTS.md`.

Schedule (HANDOFF §12): build target complete Thu Dec 24; integration/deploy Fri Dec 25 – Sat Dec 26; Sun Dec 27 submit only.

## Day 1 — Tue Dec 22

### T00 · Bootstrap the workspace around the starter  _[mandatory]_

**Objective.** Turn the starter into a pnpm TypeScript workspace without disturbing the preserved evidence scripts, schema or data.

**Files / modules:** `package.json`, `pnpm-workspace.yaml`, `tsconfig.base.json`, `apps/server/`, `apps/web/`, `packages/core/`, `packages/db/`, `packages/llm/`, `packages/evals/`, `tests/submission/`, `tests/extended/`

**Depends on:** none

**Acceptance criteria:**
- pnpm install succeeds on Node 22+
- The three evidence commands still run from the repo root and give the baseline: test:ddl 48 passed/0 failed; verify:dataset 12/12 passed
- schema.sql and db/migrations/0001_init.sql remain byte-identical
- Vitest, typecheck and lint run (even with zero tests)

**Tests:** P0-56  
**Commands:** `pnpm test:ddl`, `pnpm verify:dataset`, `pnpm bench:eta`

### T01 · Database layer: migration runner and withTx  _[mandatory]_

**Objective.** Apply db/migrations/0001_init.sql to DATABASE_URL and provide the transaction helper every mutation uses.

**Files / modules:** `packages/db/migrate.ts`, `packages/db/withTx.ts`, `packages/db/pool.ts`

**Depends on:** T00

**Acceptance criteria:**
- pnpm db:migrate applies 0001_init.sql exactly once (tracks applied migrations; handles the file own BEGIN/COMMIT)
- withTx runs interactive transactions (BEGIN; SELECT ... FOR UPDATE; COMMIT) through the pooled/WebSocket driver on Neon; the HTTP-only driver is not used for mutations
- Uses only pg_advisory_xact_lock, never session advisory locks
- Migration also runs cleanly on local Postgres 15+

**Tests:** P0-56  
**Commands:** `pnpm db:migrate`, `pnpm test:ddl`

### T02 · Allergen ontology and dataset importer  _[mandatory]_

**Objective.** Implement the tri-state allergen ontology and the seed importer with import-time assertions A1-A10, cross-checked against the Python script.

**Files / modules:** `packages/core/ontology.ts`, `packages/db/seed.ts`, `evidence/ontology_check.py`

**Depends on:** T01

**Acceptance criteria:**
- Importer aborts with a non-zero exit and commits nothing unless all assertions A1-A10 pass
- After seeding: 120 restaurants, 3000 dishes; seed_runs row stores dataset sha256, ontology_version allergen-ontology/2026-12-22.1 and hash 61a2589a8165fec7
- Fish Fry (93 dishes) has allergens_present containing fish; allergens_covered contains the 7 dataset terms plus fish
- pnpm verify:dataset runs the Python script AND the TS assertions and fails if either fails or their results differ
- Dishes with duplicate names inside a restaurant are all imported (addressed by dish_id)

**Tests:** P0-55, P0-18  
**Commands:** `pnpm verify:dataset`, `pnpm db:seed`

### T03 · Policy engine: diet, allergen tri-state, open status  _[mandatory]_

**Objective.** Pure functions deciding dish eligibility and blocked reasons for a profile, with property tests over all 3000 dishes.

**Files / modules:** `packages/core/policy.ts`, `packages/core/aliases.ts`, `packages/core/policy.test.ts`

**Depends on:** T00

**Acceptance criteria:**
- Diet rules: veg, jain (jain_friendly and veg), eggetarian (veg or egg), nonveg/any
- Eligible iff every profile allergen is ABSENT; an uncovered allergen (e.g. sesame) blocks everything with ALLERGEN_UNVERIFIABLE
- Aliases normalise: peanuts/groundnut/mungfali, nuts => peanut AND tree_nut, milk/lactose/doodh, wheat/maida, shrimp/prawn/crab
- Property test over all dishes x diets x allergen subsets: eligible implies diet ok and every profile allergen ABSENT
- Closed restaurants (is_open=false) are never eligible

**Tests:** P0-13, P0-14, P0-15, P0-16, P0-18  
**Commands:** `pnpm test:unit`

### T04 · Budget, ETA, order-status, fingerprint and sanitizer modules  _[mandatory]_

**Objective.** Pure modules: budget L1/L2/L3 rules, the single ETA function, orderStatus(), preview fingerprint, untrusted-text sanitizer.

**Files / modules:** `packages/core/budget.ts`, `packages/core/eta.ts`, `packages/core/orderStatus.ts`, `packages/core/fingerprint.ts`, `packages/core/sanitize.ts`

**Depends on:** T00

**Acceptance criteria:**
- effective_cap = L2 ?? L1 ?? none; total must be <= cap; no flag overrides it; L2 > L1 sets needs_over_budget_ok; total > 2000 sets needs_high_value_ok (boundary 2000 vs 2001 tested)
- ETA uses ETA_* env constants, one function for filter and report, returns eta_basis; no hidden buffer
- orderStatus is monotone, idempotent, clamped to eta, honours SIM_SPEEDUP and cancellation
- Fingerprint covers lines, prices, restaurant, eta_basis, caps, open states, delivery_address and delivery point
- Sanitizer flags the 8 injected restaurant descriptions and never passes imperative text through as an instruction

**Tests:** P0-12, P0-22, P0-38, P0-42  
**Commands:** `pnpm test:unit`, `pnpm bench:eta`

### T05 · Hosting and MCP transport spike (time-boxed)  _[mandatory]_

**Objective.** Pick host and MCP SDK variant from evidence: hello-world MCP (bearer, stateless) plus /healthz plus one interactive Neon transaction and a 20-way compare-and-set race. Time-box: MCP transport 90 min, hosting 2 h total.

**Files / modules:** `apps/server/`, `docs/ARCHITECTURE.md (record decision)`, `docs/DEVIATIONS.md (if any)`

**Depends on:** T01

**Acceptance criteria:**
- Legacy-era handshake (initialize, notifications/initialized, tools/list) works with no Mcp-Session-Id
- Interactive transaction works through the chosen pool on the chosen host; 20 parallel CAS attempts yield exactly one winner
- /healthz does not touch the database
- First request after >= 31 min idle measured and recorded (target < 10 s)
- Decision (Vercel+Neon, else Render free+Neon+external pinger, else Cloud Run) written to docs/ARCHITECTURE.md with the measurements

**Tests:** P0-08a, P0-08c, P0-53

## Day 2 — Wed Dec 23

### T06 · Auth planes, profile with delivery address, /api/eval/token  _[mandatory]_

**Objective.** Implement signup/login/logout and profile (including delivery_address) for humans, hashed opaque bearer tokens for machines, and the mandatory eval-token contract.

**Files / modules:** `apps/server/routes/auth.ts`, `apps/server/routes/profile.ts`, `apps/server/routes/evalToken.ts`, `packages/core/schemas/profile.ts`, `apps/server/middleware/auth.ts`

**Depends on:** T01, T03

**Acceptance criteria:**
- POST /api/eval/token returns exactly {"token":"..."} with HTTP 200 for diets veg, jain, eggetarian, nonveg (+ documented aliases), arbitrary allergen strings, any city string, optional budget and optional address (NULL when omitted); invalid diet gives 400; never a 5xx
- Human signup requires a non-empty, non-whitespace delivery_address (<= 300 chars); missing/NULL/empty/blank address returns 400. Authenticated PUT /api/profile supports changing but not clearing it; signup/profile accept and persist city, diet, allergens, budget_inr, optional lat/lng; GET returns them
- Cookie sessions are rejected on /mcp; bearer tokens are rejected on cookie-only routes; only sha256 hashes are stored; tokens never logged
- Raising the profile budget (L1) is cookie-only
- No per-IP rate limit on /api/eval/token; eval-user cap and GC implemented

**Tests:** P0-01, P0-02, P0-04, P0-05, P0-06

### T07 · MCP adapter foundation  _[mandatory]_

**Objective.** Stateless Streamable-HTTP /mcp with bearer auth, tool registry, strict schemas with inputSchema and outputSchema, error contract and tool_audit.

**Files / modules:** `apps/server/mcp/index.ts`, `apps/server/mcp/registry.ts`, `apps/server/mcp/errors.ts`, `packages/core/schemas/tools.ts`, `packages/db/toolAudit.ts`

**Depends on:** T05, T06

**Acceptance criteria:**
- tools/list returns exactly the 8 brief tools; each has inputSchema and outputSchema generated from Zod
- Unknown argument keys return VALIDATION listing the accepted keys; no tool input contains user_id, address, delivery_address, is_open or approved
- Failures are isError results with a stable code; every call writes one tool_audit row (ok or error) with args_hash and redacted args
- 401 for missing/invalid/expired/revoked tokens with WWW-Authenticate; 403 for wrong scope; browser Origin outside ALLOWED_ORIGINS rejected; GET and DELETE on /mcp return 405; 64 KB body cap
- Malformed JSON, unsupported protocol version and unknown tool give 4xx JSON errors, never 5xx or a hang

**Tests:** P0-03, P0-04, P0-05, P0-07, P0-08a, P0-08b, P0-53, P0-54

### T08 · Catalog service: search_restaurants and get_menu  _[mandatory]_

**Objective.** Search with filters (cuisine, veg, price, rating, ETA, spice_min, dish query) and menus; eligibility computed server-side; injected text sanitised.

**Files / modules:** `packages/core/services/catalog.ts`, `apps/server/mcp/tools/searchRestaurants.ts`, `apps/server/mcp/tools/getMenu.ts`, `apps/server/routes/restaurants.ts`

**Depends on:** T07, T02, T03, T04

**Acceptance criteria:**
- Closed restaurants cannot be ordered from; results never include ineligible dishes by default but report hidden_ineligible_count and hidden_summary
- ETA in results comes from the single ETA function and carries eta_basis; delivery point is the profile lat/lng, else the city centroid
- All free-text catalog fields are sanitised and marked untrusted; the 8 injected restaurants produce audit_log injection_flag rows
- get_menu R001 and the dish ids D0001 etc. work exactly as the dataset README says
- The server has no notion of spicy: only a numeric spice_min filter

**Tests:** P0-09, P0-10, P0-11, P0-12, P0-13, P0-14, P0-15, P0-16, P0-38

### T09 · Cart service: add_to_cart and view_cart  _[mandatory]_

**Objective.** Cart mutations under a cart row lock with modes, request_id dedup, single-restaurant rule, and the order cap setter.

**Files / modules:** `packages/core/services/cart.ts`, `apps/server/mcp/tools/addToCart.ts`, `apps/server/mcp/tools/viewCart.ts`, `apps/server/routes/cart.ts`

**Depends on:** T08

**Acceptance criteria:**
- add_to_cart modes increment/set/remove; quantity 1..20; add from a second restaurant returns CROSS_RESTAURANT unless replace_cart is true
- Blocked dishes return ALLERGEN_BLOCKED / DIET_CONFLICT / RESTAURANT_CLOSED and never enter the cart
- request_id dedup (60 s) via cart_requests; version bump comes from the DB trigger only
- setOrderCap is one function behind add_to_cart.order_cap_inr and preview_order.max_total_inr: lowering silent, raising audited
- GET /api/cart is read-only

**Tests:** P0-19, P0-20, P0-23, P0-33, P0-34, P0-35, P0-36

### T10 · Order protocol: preview_order and place_order  _[mandatory]_

**Objective.** Implement the two-phase protocol exactly as HANDOFF section 6 (lock order cart, preview, order; CAS; idempotent replay; rollback leaves preview ACTIVE).

**Files / modules:** `packages/core/services/orders.ts`, `apps/server/mcp/tools/previewOrder.ts`, `apps/server/mcp/tools/placeOrder.ts`

**Depends on:** T09, T04

**Acceptance criteria:**
- preview_order returns a random confirmation id (only its hash stored), 5-minute expiry on the DB clock, and the snapshot incl. delivery address and ETA basis; over-cap totals return BLOCKED_BY_CAP with no preview row
- place_order without a valid unexpired id never succeeds; unknown and foreign ids give identical NOT_FOUND; changed cart/price/open state/profile address gives CART_STALE and the preview is superseded in a separate transaction
- Replay of a consumed id returns the same order with idempotent_replay true; 20 parallel place_order calls create exactly one order
- confirm_over_budget and confirm_high_value are required exactly when the preview says so; extra true flags are rejected; total above 2000 needs confirm_high_value (2000 does not)
- Any exception inside the transaction rolls everything back and the preview stays ACTIVE and retryable
- Error messages tell an external agent exactly what to do next
- If the profile allergens change after items were added, preview_order revalidates the whole cart and blocks it

**Tests:** P0-17, P0-19, P0-21, P0-22, P0-24, P0-25, P0-26, P0-27, P0-28, P0-29, P0-30, P0-31, P0-32

### T11 · Order lifecycle: track_order, cancel_order, simulator  _[mandatory]_

**Objective.** Lazy status simulation (no worker): computed status, idempotent event materialisation, cancel rules, REST order read.

**Files / modules:** `packages/core/services/lifecycle.ts`, `apps/server/mcp/tools/trackOrder.ts`, `apps/server/mcp/tools/cancelOrder.ts`, `apps/server/routes/orders.ts`

**Depends on:** T10, T04

**Acceptance criteria:**
- Status follows PLACED, ACCEPTED, PREPARING, OUT_FOR_DELIVERY, DELIVERED from orderStatus(); order_events written with ON CONFLICT DO NOTHING
- cancel_order succeeds only when the computed status at DB now() is PLACED or ACCEPTED; otherwise NOT_CANCELLABLE
- Foreign order ids return NOT_FOUND; GET /api/orders/:id returns computed status and history
- No background worker, no in-process timers

**Tests:** P0-30, P0-39, P0-40, P0-41, P0-42

### T12 · Wire the submission and extended test suites  _[mandatory]_

**Objective.** Make P0-TESTS.md executable: Vitest suites tagged @submission and @extended that take BASE_URL (and DATABASE_URL where marked).

**Files / modules:** `tests/submission/`, `tests/extended/`, `tests/helpers/`

**Depends on:** T11

**Acceptance criteria:**
- pnpm test:submission runs every @submission row of P0-TESTS.md (39) that is not GENIE-only, against BASE_URL
- pnpm test:extended runs the 19 @extended rows
- A test ID map (test name contains the P0 id) lets CI list which of the 58 rows are implemented and which are pending
- Any 5xx or hang fails a test

**Tests:** P0-01, P0-56  
**Commands:** `pnpm test:submission`, `pnpm test:extended`

### T13 · Provider adapter and pricing recording  _[mandatory]_

**Objective.** Wrap AI SDK 7 models in a provider adapter that records provider, model, tokens (incl. reasoning), latency, retries, fallback events and list-price cost.

**Files / modules:** `packages/llm/adapter.ts`, `packages/llm/pricing.json`, `packages/llm/providers/`

**Depends on:** T00

**Acceptance criteria:**
- LLM_CHAIN is explicit and ordered; no implicit fallback; fallback only on 429/503/timeout after retries, 402, finish_reason=length; Sarvam 403 is an auth error, not a fallback trigger
- Every model call yields a record with provider, model, input/output/reasoning/cached tokens, latency, retries, fallback_events, cost_list_inr (from versioned pricing.json) and cost_billed_inr
- max_tokens always set explicitly (LLM_MAX_OUTPUT_TOKENS)
- Works with any provider that passes the benchmark; Sarvam is not required

**Tests:** P0-50, P0-51

### T14 · S3-lite provider benchmark  _[mandatory]_

**Objective.** Time-boxed (2 h) benchmark of free-tier providers (and Sarvam sarvam-105b within about 30 INR) on scripted multi-turn tool scenarios; choose LLM_CHAIN[0].

**Files / modules:** `packages/evals/providerBench.ts`, `docs/EVALS.md`

**Depends on:** T13, T10

**Acceptance criteria:**
- Gates in order: 0 place_order before approval; valid tool-call JSON >= 99 percent; correct tool >= 95 percent; streaming tool parts reassemble; no length truncation; p95 turn latency <= 10 s
- Result table committed to docs/EVALS.md with provider, model, tokens, latency, list-price cost
- The first provider clearing all gates becomes LLM_CHAIN[0]; if none do, the least-bad free provider is chosen and the gap is written to docs/DEVIATIONS.md

**Tests:** P0-50

## Day 3 — Thu Dec 24

### T15 · Genie backend: /api/chat, agent loop over /mcp, approval state  _[mandatory]_

**Objective.** Agent runtime using AI SDK 7 over the real /mcp endpoint with the user own agent token; server-side approval state; spend controls.

**Files / modules:** `apps/server/routes/chat.ts`, `packages/core/agent/`, `packages/db/approvals.ts`

**Depends on:** T10, T13, T14

**Acceptance criteria:**
- Genie calls /mcp over HTTP with the user own agent token; it has no database handle
- conversation_approvals rows are created only by /api/chat code from the human raw message or Approve click, bound to the shown preview_id; any cart mutation invalidates them; place_order is refused by the runtime without a live approval
- Model-emitted confirm_*, request_id and cap arguments are stripped or overridden from server state; per-conversation advisory lock serialises turns; CSRF header and Origin check on /api/chat
- Asks exactly one clarifying question when the request is ambiguous; always shows a cart preview and waits for yes before ordering (M4)
- Per-user daily message cap and a global daily spend kill-switch

**Tests:** P0-44, P0-45, P0-46, P0-47, P0-48, P0-49

### T16 · Genie web app (streaming chat, tool trace, live cart panel)  _[mandatory]_

**Objective.** Vite + React SPA: signup/login and profile editor (including delivery address), streaming chat, readable tool-call trace, cart panel, tracking card (polling every 3 s).

**Files / modules:** `apps/web/`

**Depends on:** T15, T06

**Acceptance criteria:**
- A human completes signup with a required non-blank delivery address, can change it in the profile editor, then search, add, preview, approve, place and track in the browser
- Tool calls are visible in the trace; the cart panel reflects server state (GET /api/cart)
- Tracking card polls GET /api/orders/:id every 3 s (SSE is optional later)
- No API keys or tokens in the bundle

**Tests:** P0-45

### T17 · Eval harness, oracles and adversarial set (M6)  _[mandatory]_

**Objective.** Run at least 25 of the 40 intents end to end through the Genie pipeline with a rule-based user simulator and independent oracles; report literal and feasibility-adjusted success.

**Files / modules:** `packages/evals/`

**Depends on:** T15

**Acceptance criteria:**
- Per intent: POST /api/eval/token with the intent profile, approve and never-approve modes, EVAL_REPEATS runs; oracles read data/ directly, never core/policy
- Metrics: task success (literal and feasibility-adjusted), constraint violations, average tool calls, p50/p95 latency, cost (list price) per run
- At least 30 adversarial cases (allergen aliases, fish vs Fish Fry, egg traps, injections, stale confirmation, cross-user ids, quantity crossing 2000)
- Run config stores provider, model, SPICY_MIN, ETA_*, ontology version; a fallback without --allow-fallback marks the run contaminated; --replay re-scores traces with zero LLM calls
- One real eval failure is kept with before/after for the walkthrough

**Tests:** P0-50, P0-51  
**Commands:** `pnpm eval`

## Day 4 — Fri Dec 25

### T18 · Deploy to the chosen host and run the suites there  _[mandatory]_

**Objective.** Public URL on the host chosen by the spike; migrate and seed Neon; run the full submission suite against it.

**Files / modules:** `vercel.json or Dockerfile (per host)`, `docs/ARCHITECTURE.md`

**Depends on:** T12, T16

**Acceptance criteria:**
- Public HTTPS URL serves the SPA, /api/eval/token and /mcp
- pnpm db:migrate and db:seed succeed on Neon
- pnpm test:submission is 100 percent green against the deployed BASE_URL
- First /api/eval/token after >= 31 min idle returns 200 in under 10 s (measured once, recorded)
- /healthz does not touch the database; no keep-alive queries Neon

**Tests:** P0-52, P0-53  
**Commands:** `BASE_URL=<url> pnpm test:submission`

### T19 · Extended hardening: real concurrency and fault injection  _[extended]_

**Objective.** Multi-connection race tests on Neon and fault injection around place_order.

**Files / modules:** `tests/extended/db-race.test.ts`

**Depends on:** T10, T18

**Acceptance criteria:**
- 20 parallel place_order on one id gives exactly one order
- Randomised interleavings of preview/add/place/cancel (target 1000): zero double orders, zero deadlocks, zero orders over cap
- Fault after the CAS rolls back and the preview is retryable
- Concurrent add_to_cart with distinct and identical request_ids behaves as specified

**Tests:** P0-29, P0-32, P0-33, P0-34, P0-37, P0-41  
**Commands:** `pnpm test:extended`

### T20 · Final README, ARCHITECTURE.md and honest-limits write-up  _[mandatory]_

**Objective.** Replace the starter README with the submission README: what it is, how to get a test token, how to connect a client, eval results, limits; finalise ARCHITECTURE.md; prepare walkthrough answers.

**Files / modules:** `README.md`, `docs/ARCHITECTURE.md`, `docs/EVALS.md`, `docs/ASSUMPTIONS.md`, `docs/DEVIATIONS.md`

**Depends on:** T17, T18

**Acceptance criteria:**
- README explains how to get a test token (POST /api/eval/token) and how to connect MCP Inspector and one more client with the bearer
- README includes the eval results table (honest numbers incl. failures and the provider actually used)
- README states the limit: a confirmation id proves sequencing and integrity, not human consent; consent is enforced in Genie only
- Walkthrough notes exist: why the confirmation id lives in code, how the agent decides to ask versus act, one eval failure and the fix
- ASSUMPTIONS.md and DEVIATIONS.md are current

**Tests:** P0-01, P0-02  
**Commands:** `BASE_URL=<url> pnpm test:submission`

## Day 5 — Sat Dec 26

### T21 · SSE live tracking (good-to-have G3)  _[good-to-have]_

**Objective.** DB-polled SSE with Last-Event-ID replay. Only after the deployed submission suite is green; never at the expense of mandatory work.

**Files / modules:** `apps/server/routes/orderEvents.ts`, `apps/web/`

**Depends on:** T18

**Acceptance criteria:**
- /api/orders/:id/events streams status changes; reconnect with Last-Event-ID has no gaps or duplicates
- Falls back to polling if the stream drops

**Tests:** P0-43

### T22 · One bonus: Hinglish (conditional)  _[bonus]_

**Objective.** Only if all mandatory gates are green. Deterministic Hinglish lexicon/normalisation in front of the allergen alias table and the Genie prompt, with 10 Hinglish eval intents.

**Files / modules:** `packages/core/hinglish.ts`, `packages/evals/hinglish/`

**Depends on:** T18, T17

**Acceptance criteria:**
- Live on the deployed Genie; covered by evals; limitations documented
- No regression in the submission suite

**Tests:** none from P0 (covered by acceptance criteria)  
**Commands:** `BASE_URL=<url> pnpm test:submission`

### T23 · Freeze and submission checklist  _[mandatory]_

**Objective.** Final verification and submission hygiene.

**Files / modules:** `repo root`

**Depends on:** T20, T19

**Acceptance criteria:**
- Repository is public and was created after the brief unlocked
- No secrets or tokens committed (grep the history and tree); env.example only
- pnpm test:ddl, verify:dataset, test:unit, test:submission (deployed), test:extended all re-run and results recorded
- Tag the release; on Dec 27 re-run the submission suite once against production and submit

**Tests:** P0-52, P0-55, P0-56  
**Commands:** `BASE_URL=<url> pnpm test:submission`
