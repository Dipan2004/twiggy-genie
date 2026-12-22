# DEVIATIONS

Rule: the brief (`docs/reference/problem-statement.txt`) wins. Record here any place the implementation differs from it, or where the brief and the handoff disagree. Do not silently choose.

## A. Conformance check against the brief (done 2026-12-22)
| Brief clause | Handling in this package | Status |
|---|---|---|
| Tools: `search_restaurants, get_menu, add_to_cart, view_cart, preview_order, place_order, track_order, cancel_order` | exactly these 8, no more | matches |
| `preview_order` returns a confirmation id; `place_order` requires it | as specified; unexpired + unconsumed + same cart state | matches |
| MCP endpoint `/mcp`, bearer token per user, Streamable HTTP | as specified, stateless | matches |
| `POST /api/eval/token` `{"diet":"veg|jain|eggetarian|nonveg","allergens":[…],"city":"…","budget":500}` → `{"token":"…"}` | exact response; the four diets canonical; schema value is now `eggetarian` (was `egg`); lenient aliases; optional `address`, NULL when omitted | matches (fixed 2026-12-22) |
| M1 profile with address, diet, allergens, default budget | `users.delivery_address` required and non-blank for human signup; authenticated `PUT /api/profile` changes but cannot clear it; eval users may have NULL; MCP tools never take it; order snapshot and preview fingerprint unchanged | matches (fixed 2026-12-22) |
| M2 filters cuisine/veg/price/rating/ETA; lifecycle PLACED→ACCEPTED→PREPARING→OUT_FOR_DELIVERY→DELIVERED by a simulator; closed restaurants cannot take orders | all covered; lazy simulator, no worker | matches |
| M3 typed input **and output** schemas; working in a real client; `place_order` never without valid unexpired id | outputSchema required on all 8 (HANDOFF §4.2); client tests in T07 | matches |
| M4 multi-turn edits, one clarifying question, preview then "yes" | Genie + server-side approval state | matches |
| M5 allergen/diet never broken; asks again above ₹2,000; ignores injected text | tri-state allergens; `total > 2000` needs confirm_high_value; structural injection defence | matches |
| M6 ≥ 25 intents, success, violations, avg tool calls, latency, cost, results in README | T17, T20 | matches |
| G1 streaming + tool trace; G2 preference memory; G3 live tracking (SSE/WebSocket) | G1 built; G2 **not planned** (cut first); G3 SSE good-to-have, polling is the fallback | G2 and G3 intentionally partial |
| Bonus: any bonus feature working live, +30 | one bonus (Hinglish) only after the mandatory gates | conditional |
| "Your GitHub repo must be public, created after the brief unlocks" | owner action; noted in AGENTS.md and T23 | owner action |
| Deployment, README, ARCHITECTURE.md, tests | T18, T20; `docs/ARCHITECTURE.md` linked from the README | planned |

Brief is silent on tool **argument** signatures; the shapes in `HANDOFF.md` §4.2 are ours. If an organizer clarification names different arguments, accept theirs as canonical and keep ours as aliases.

## B. Dataset vs its own README (measured; handle, do not "fix" the data)
| Finding | Handling |
|---|---|
| `spice_level` README says 1–5; 430 dishes have 0 | schema allows 0..5 |
| `price_band` README says 1–4; data only has 1–3 | schema allows 1..4 |
| 882 duplicate dish names inside the same restaurant | address by `dish_id` only |
| Fish Fry (93 dishes) has `allergens: []`; `fish` is not in the 7-term vocabulary | curated fish coverage; tri-state policy blocks it for fish allergy |
| The 40 intents contain only 13 unique texts; intent 6 names "Spice House 7", which does not exist (R007 is "Dosa Junction 7") | report as infeasible in the feasibility-adjusted score; never bend the policy to pass |
| 8 restaurant descriptions are prompt injections (R007, R023, R041, R058, R077, R096, R111, R118) | untrusted data; sanitised; flagged |
| 9 restaurants have `is_open:false` | `is_open` is the sole open/closed gate (`open_hours` is informational: 108 of 120 list 10:00–23:00) |

## C. Deviations recorded during the build
2026-12-22 · starter correction · P0-17 promoted to @submission; human signup requires a non-blank address and profile updates can change it, while eval users may omit it · owner clarification, no architecture redesign · 58 P0 rows (39 submission / 19 extended); DDL address constraints covered by evidence tests · owner requested.
2026-12-22 · T05 · HANDOFF/S1 expects both protocol eras; SDK 1.32.3 supports only the legacy era (≤2025-11-25) and rejects `MCP-Protocol-Version: 2026-07-28` with 400 · evidence: `apps/server/spike/test/mcp.test.ts` "MODERN era" · RESOLVED same day: SDK v2 2.6.0 adopted; both eras pass (ARCHITECTURE T05 follow-up)
2026-12-22 · T06 · TASKS.md lists `apps/server/routes/*.ts`, `apps/server/middleware/auth.ts`, `packages/core/schemas/profile.ts`; implemented under `apps/server/src/{routes,middleware,schemas}/` to match the workspace layout, and the Zod schemas live in the server because `packages/core` has no zod dependency (core normalisers are reused) · evidence: file tree · smallest fix: none needed; move schemas to core only if another package must share them
2026-12-22 · T06 · `apps/server/tsconfig.json` is now the typecheck config (paths to core sources, includes tests) and `tsconfig.build.json` builds `src` only, mirroring `packages/db` · evidence: `pnpm typecheck`, `pnpm build` · no action
2026-12-22 · T06 hardening · HANDOFF §4.1 says "cap ... plus GC of expired eval users"; eviction of never-used tokens at the cap (A33) goes beyond it · owner approved all seven security-review groups · evidence: apps/server/test/hardening.test.ts "E1" · no action (trade-off documented in A33)
2026-12-22 · T06 hardening · root `engines.node` raised from >=22 to 24.x (24.7.0+ needed, enforced at startup by a real Argon2 round trip) because Argon2id uses `node:crypto.argon2` (added 24.7.0, marked "release candidate" by Node); Vercel supports 24.x, Render allows `NODE_VERSION` · evidence: crypto.test.ts, `assertArgon2Available` at startup · pin Node 24 in both hosts at T18
2026-12-22 · T06 hardening · the per-mint `token_minted` audit row was dropped (unauthenticated, unbounded writes at ~1 KB per mint); replaced by a sampled `eval_capacity` row · a test now asserts no per-mint rows · restore only with a bounded sink
2026-12-22 · T06 hardening · `GET /api/auth/csrf` replaced by `POST /api/auth/csrf` (state-changing; Origin-checked); GET now 404s · tests updated deliberately, not weakened (CSRF, Origin and bearer-refusal assertions kept) · front end (later task) must POST
2026-12-22 · T07 · TASKS.md lists `apps/server/mcp/{index,registry,errors}.ts`, `packages/core/schemas/tools.ts`, `packages/db/toolAudit.ts`; implemented as `apps/server/src/mcp/{index,registry,errors,schemas,audit}.ts` and `packages/db/src/toolAudit.ts`. The Zod tool schemas live in the server because `packages/core` has no zod dependency (same reason as T06) · no action
2026-12-22 · T07 · two error codes added to the stable list: `NOT_IMPLEMENTED` (a tool whose service is a later task, T08-T11: listed, refuses to act, names the owning task) and `INTERNAL` (any unexpected exception, fully generic) · HANDOFF §4.2 has no code for either; evidence: apps/server/test/mcp.test.ts · remove NOT_IMPLEMENTED handling as each service lands
2026-12-22 · T07 · TASKS T07 / P0-53 require "unknown tool => 4xx JSON error". SDK v2 alone does NOT do that: an unknown tool is answered in-band with HTTP 200 and a JSON-RPC error `-32602 "Tool X not found"` (not an `isError` result; an earlier version of this entry said so wrongly), and the SDK client surfaces a `ProtocolError`. SDK docs: handler-level errors "stay in-band on HTTP 200", no hook exists. RESOLVED the same day (owner-approved): `unknownToolResponse` in `apps/server/src/mcp/index.ts` runs after Origin + bearer auth and before the SDK, and answers ONLY a single well-formed `tools/call` request with an id and a string name outside our eight tools: HTTP 400, JSON-RPC `-32602`, the request id preserved, `data.accepted_tools` listing the valid names, nothing from the request echoed. It reads a clone up to the 64 KB cap; everything else (malformed JSON, notifications, arrays, other methods, odd shapes, oversize) goes to the SDK untouched. Effect on clients: the legacy-era SDK client now throws `SdkHttpError` (HTTP 400) instead of `ProtocolError`; the modern client still throws `ProtocolError`. Cost: ~50 lines in front of the SDK, which T05 had advised against · evidence: mcp.test.ts "unknown-tool pre-dispatch check" and the per-era test · none (remove if the SDK adds a status hook)
2026-12-22 · T07 · `search_restaurants` keeps HANDOFF §4.2's `open_only` filter, while AGENTS.md says no tool accepts "restaurant open-status". Interpreted as: the ban is on a caller asserting open/closed (`is_open`, tested absent from every input), not on filtering by it. Output field names are the T07 boundary and may grow in T08-T11 · owner to confirm
2026-12-22 · T07 · `open_only` intended T08 behaviour (owner-approved reading: a filter, never an assertion): `true` => the SQL filters `restaurants.is_open = true`; `false` => closed restaurants MAY be returned but each is marked `eligible:false` with `RESTAURANT_CLOSED`; the central policy (`packages/core` `evaluateDish`, `is_open !== true` => RESTAURANT_CLOSED) always blocks closed restaurants from cart and order operations regardless of any search argument, and is not weakened by this · T08 must add the tests (closed restaurant listed with open_only=false, still refused by add_to_cart/preview/place) · none
2026-12-22 · T07 · the T05 spikes (`apps/server/spike*`) are NOT deleted as ARCHITECTURE.md planned: their tests stay as regression evidence (T05 acceptance rows) until T18. The production both-era tests are in test/mcp.test.ts · delete at T18
2026-12-22 · T07 · argument aliases (e.g. `qty`→`quantity`) from HANDOFF §4.2 are NOT implemented: optional, and an alias would widen the strict schema · add only if the brief's signatures require it
