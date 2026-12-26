# ARCHITECTURE

Frozen 2026-12-22. This is the working architecture document; `HANDOFF.md` holds the full contracts and `docs/reference/` the rationale. Final host and MCP SDK variant are recorded at the bottom by task T05.

## 1. System
```
 External agent / hidden-test client / Claude Code / MCP Inspector
        │  Authorization: Bearer <api_tokens: kind mcp|eval|agent>
        ▼
 ┌───────────────────────── one deployable, stateless, host-agnostic (Hono) ─────────────────────────┐
 │  POST /mcp   Streamable HTTP, stateless          REST: /api/eval/token, /api/auth/*, /api/profile, │
 │       │                     /api/restaurants, /api/cart, /api/orders/:id, /api/chat, …             │
 │       └──────────────┬─────────────────────────────────┘ (thin adapters)                           │
 │                      ▼                                                                              │
 │   SERVICE LAYER: catalog · cart · orders · lifecycle                                                │
 │   POLICY (pure, packages/core): diet · allergen tri-state · open · budget L1/L2/L3 · ETA · sanitizer│
 └──────────────────────────────────────────┬──────────────────────────────────────────────────────┘
                                            ▼
                         Postgres (Neon): all state, no in-process state
 Genie (web) = MCP client of the same /mcp using the user's own `agent` token; approval state is a DB row
 created only by /api/chat from the human's raw message.
```
Properties: one service layer so no adapter can bypass policy; the agent has no database handle; no background worker (order status is a pure function of elapsed time, materialised lazily and idempotently); any instance can serve any request.

## 2. Three actors, three trust levels
| Actor | Trust | Controls |
|---|---|---|
| Dataset text (descriptions, names) | **Untrusted data** | sanitiser, structural capability removal (no tool takes an address or open-status), never forwarded as instructions |
| LLM output | Untrusted | strict Zod validation; server computes eligibility; runtime strips `confirm_*`/cap args; approval state held outside the model |
| Token holder (any MCP client) | The user's own authority only | user-scoped queries; caps cannot be bypassed by any parameter; confirmation protocol |

## 3. Data model (`schema.sql`, 21 tables, validated: DDL test 48/48)
| Group | Tables | Key points |
|---|---|---|
| Identity | `users`, `web_sessions`, `api_tokens`, `rate_limits` | `users` holds diet (`veg|jain|eggetarian|nonveg|any`), allergens, city, **`delivery_address`** (required and non-blank for humans, nullable for eval users, ≤ 300), lat/lng, `budget_inr`. Sessions and tokens are separate tables; only hashes stored |
| Catalog | `restaurants`, `dishes`, `seed_runs` | dishes carry `allergens_declared ⊆ allergens_present ⊆ allergens_covered`, `ontology_version`; `seed_runs` records dataset hash + ontology hash |
| Cart | `carts`, `cart_lines`, `cart_requests` | one OPEN cart per user; composite FKs make a cross-restaurant line impossible; PK `(cart_id, dish_id, beneficiary_key)`; version bumped by trigger |
| Orders | `order_previews`, `orders`, `order_items`, `order_events` | one ACTIVE preview per cart; `orders.preview_id UNIQUE`; `orders.delivery_address` snapshot; events idempotent via PK |
| Observability | `tool_audit` (every tool call), `audit_log` (security/policy events) | |
| Genie | `conversations`, `messages`, `conversation_approvals` | approval bound to `preview_id` and the human message id |
| Evals | `eval_runs`, `eval_cases` | provider/model/tokens/latency/cost per case; `contaminated` runs |

## 4. Critical flows
- **Allergen eligibility:** per (dish, allergen) PRESENT/ABSENT/UNKNOWN; eligible iff every profile allergen is ABSENT; uncovered allergens block everything.
- **Budget:** `effective_cap = L2 ?? L1`; `total ≤ cap` always; no flag overrides it; L2 > L1 and total > ₹2,000 each need an explicit confirmation flag that the preview itself demands.
- **Order protocol:** `preview_order` (lock cart → revalidate → caps → supersede old preview → insert preview) then `place_order` (lock cart → CAS `ACTIVE→CONSUMED` with `expires_at > clock_timestamp()` → compare version + fingerprint → revalidate → insert order). Failures roll back and leave the preview ACTIVE. Fingerprint includes the delivery address and delivery point.
- **Genie order:** the human's own message or Approve click → the server stores an approval for one live preview → only then does the runtime pass `place_order` to `/mcp`. Details under T15 below.
- **Delivery location:** from the authenticated profile (lat/lng, else city centroid). Human signup requires a valid address; authenticated profile updates can change it, but not clear it. Eval-token users may have NULL for address. The address text is displayed and snapshotted but not geocoded, and never an MCP input.
- **ETA:** `prep(max) + haversine × road_factor / speed × 60 + buffer`, all configurable, echoed as `eta_basis`.

## 5. Trade-offs accepted
| Choice | Gain | Cost / risk |
|---|---|---|
| Stateless, no worker | works on serverless and scale-to-zero; no worker to die | status is derived, not "pushed"; SSE must poll the DB |
| Plain SQL, no ORM | the validated schema is the single source of truth | more hand-written queries |
| Hard budget caps for tokens | no silent bypass; budget traps fail closed | a user cannot exceed their profile budget through MCP without a visible, audited cap change |
| Unknown allergen = blocked | never certifies unverified safety | a user with an uncovered allergen can order nothing |
| Confirmation id = integrity, not consent | simple, testable | for raw MCP clients, human consent cannot be proven; Genie enforces it server-side. Stated openly in the README |
| Free tiers only | fits ~₹100 budget | cold starts; quotas churn; Sarvam streaming tool calls unverified |
| Address text not geocoded | no external dependency; ETA unchanged | address does not influence ETA |

## 6. Decisions recorded during the build
| Item | Decision | Evidence |
|---|---|---|
| Host | **Render (free) + Neon (free)**, one Node process, with an external monitor on `/healthz`. Prepared in T18, deployed since 2026-12-25 (`docs/RELEASE_GATE.md`). HANDOFF §10 listed Vercel first and this pair second; the owner chose this pair for T18. It runs the app unchanged, and a chat turn may take up to 120 s, which a normal server allows. The app stays a pure `fetch(Request)->Response` Hono app, so Vercel remains possible. Steps and limits: `docs/DEPLOYMENT.md` | Clean Linux build and start, acceptance suites against that process (`docs/DEVIATIONS.md`, T18) |
| DB driver | `pg` on Node hosts; `@neondatabase/serverless` WebSocket `Pool` on Vercel; both behind `createPool`; interactive transactions via `withTx` only. Neon driver verified through a local ws bridge, **not** against Neon | `packages/db/test/neon.test.ts` (4 tests), `apps/server/spike/test/db.test.ts` |
| MCP SDK variant / transport | **SDK v2**: `@modelcontextprotocol/server` 2.6.0 `createMcpHandler` (one factory serves BOTH eras: modern 2026-07-28 and legacy 2025 via its stateless fallback), behind Hono 4 with bearer auth; clients `@modelcontextprotocol/client` 2.6.0. v1 (`@modelcontextprotocol/sdk` 1.32.3, legacy only) kept as the isolated baseline in `apps/server/spike/` | `apps/server/spike-v2/test/both-eras.test.ts` (40 tests), v1 spike (49 tests), Inspector CLI on both |
| Primary LLM | **Sarvam 105B** (`sarvam-v2:sarvam-105b`), **provisional**. It is not benchmark-qualified and not safety-certified: no candidate passed every T14 gate, and this one made 8 unapproved `place_order` calls and chose the correct tool in 49 of 58 cases. Those calls were made in the benchmark, which has no approval check; in the Genie the server refuses them. Safety rests on the server, not on the model. `LLM_CHAIN` selects the model and no code depends on this one | `docs/EVALS-sarvam.md`, `docs/EVALS-live.md`, A84 |

### T05 findings (MCP transport + hosting spike; code in `apps/server/spike/`, temporary)

**Verified (real runs, 2026-12-22).**
- Official SDK client (`Client` + `StreamableHTTPClientTransport`) and the MCP Inspector CLI both complete `initialize` → `tools/list` → `tools/call` against `/mcp` with a bearer token and **no `Mcp-Session-Id`** ever issued (P0-08a). `notifications/initialized` → 202. `tools/list` works with no prior `initialize`.
- Versions negotiated exactly for 2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05. An unknown or future version inside `initialize.params` is negotiated down to 2025-11-25 (spec behaviour).
- Two server instances on different ports, requests alternated, all succeed (P0-08c).
- Auth (P0-04): no/garbage/near-miss/expired/unknown token, wrong scheme, token in query string or cookie → 401 + `WWW-Authenticate: Bearer`, rejected before body parsing; tokens never logged or echoed.
- Protocol errors (P0-53): malformed JSON → 400/-32700; body > 64 KB (declared or chunked) → 413; empty batch → 400; unsupported `MCP-Protocol-Version` → 400 listing supported versions; unknown method → -32601; wrong Content-Type → 415; GET/DELETE/PUT/PATCH → 405 + `Allow: POST`; evil Origin → 403, absent Origin allowed. No 5xx and no hang in any case. Tool exceptions surface as `isError:true` tool results; schema-invalid arguments (unknown key, wrong type) are rejected.
- Session isolation: 40 interleaved calls from two users never cross identities; a client-supplied `Mcp-Session-Id` or hostile `user_id` argument has no effect.
- DB through the shared `@twiggy/db` on real PostgreSQL 17: 20 parallel CAS → exactly 1 winner; 20 `FOR UPDATE` increments lose no update; `pg_advisory_xact_lock` serialises; rollback restores; 30 concurrent HTTP `spike_tx` calls got consecutive distinct values; the pool recovers after its backends are terminated; `pool.end()` leaves no backends; the Node entry exits cleanly on SIGTERM.
- `/healthz` does not touch the DB (proxy pool counts zero uses).
- Neon WebSocket `Pool` (via `createPool({driver:'neon'})`): commit, rollback, 20-way CAS with advisory lock, and connection close all work **through a local ws→TCP bridge**.
- Local cold start (spawned Node 24 process): 520 ms to first `/healthz`, 620 ms to first DB tool call.

**Not verified (do not claim).**
1. **Modern 2026-07-28 era.** SDK 1.32.3 has no `server/discover` and rejects that protocol header (400). SDK v2 (2.6.0) contains 2026-07-28 types but still lists 2025-11-25 as its latest supported version; it was inspected statically in a scratch directory and never run. Decision: ship the legacy era (what current clients speak, per P0-08a); re-evaluate v2 in T07 only if a target client needs the modern handshake.
2. **Neon itself**: TLS/SNI, the real pooler, real WebSocket latency, Postgres 16/17 differences (U2/U4 stay open until T18).
3. **Any real deployment**: Vercel function limits, env vars on the host, HTTPS termination, real cold start after ≥31 min idle (target < 10 s; Neon resume plus function cold start). A Vercel entry (`export default app.fetch`-style) was not built or run.
4. **Claude Code** and **AI SDK MCP client** rows (S1 rows 4, 5): not run. Inspector CLI (row 3) and the official SDK client were.
5. Free-tier limits and availability through Jan 31 are the HANDOFF's [V] claims; I did not re-verify them online.
6. SIGTERM handling on POSIX hosts: on Windows the signal kills the process abruptly; the graceful handler is untested here.

**Findings worth acting on later.**
- A 401 with `WWW-Authenticate: Bearer` makes the Inspector CLI attempt OAuth discovery (it aborts without a TTY). Clients may do the same. Acceptable (no OAuth is planned), but T07/T15 must check it does not stall AI SDK or Claude Code clients: rows 4 and 5 remain to run.
- Request body must be read once by us (size cap) and handed to the transport as `parsedBody`; the transport's own `maxRequestBodySize` is not relied on.
- Stateless means a new `McpServer` per request (tool registration cost is paid each time; measured negligible: 49 tests, sub-second).

**Manual steps to deploy (no credentials here).** Neon: create project, copy the *pooled* connection string into `DATABASE_URL`, set `DB_DRIVER=neon`. Vercel: import repo, set `DATABASE_URL`, `DB_DRIVER=neon`, Node runtime (not Edge), expose `app.fetch` from an `api/` function. Render: Node web service, start `node apps/server/spike/main.ts` equivalent, `DB_DRIVER=pg`, external pinger on `/healthz` only (it never touches Neon). Measure the ≥31 min idle first request and record it here.

### T05 follow-up: SDK v2, both protocol eras (code in `apps/server/spike-v2/`, temporary)

**Decision: build on SDK v2.** It supersedes the "legacy only, modern unsupported" limitation recorded above (the v1 findings stay valid for v1).

**Verified (real SDK v2 clients, 2026-12-22).**
- `Client` with `versionNegotiation` `'auto'`, `{pin:'2026-07-28'}` and `'legacy'`. Modern: first request is `server/discover` (no `initialize`), `getProtocolEra()==='modern'`, negotiated `2026-07-28`, `getDiscoverResult().supportedVersions` contains it. Legacy: `initialize` → `notifications/initialized` → `tools/list`, era `legacy`, version `2025-11-25`. No `Mcp-Session-Id` in either.
- Per era: tools list (input and output schemas with `additionalProperties:false`), `spike_whoami`/`spike_echo` invoke, `isError` for a throwing tool, strict-schema rejection of bad/extra args, unknown tool is an error. `ctx.era` in the tool result proves which serving path ran.
- Auth in both eras (raw replay of the SDK-built discover request for modern): no/garbage/near-miss/expired/wrong-scheme/query-string/cookie → 401 + `WWW-Authenticate: Bearer`; auth runs before body parsing (malformed or oversize bodies without a token are 401); token never logged/returned; SDK client fails fast on 401 (no OAuth hang, <3 s).
- Isolation: two users × 40 interleaved calls in each era, and a modern + a legacy client at once on one server, never cross identities. Two server instances, both eras, no shared state.
- Errors: malformed JSON, bad version header, non-JSON-RPC bodies, wrong content-type → 4xx; >64 KB (declared and chunked, both eras) → 413 by the SDK; GET/DELETE/PUT → 405 `Allow: POST`; evil Origin → 403 (official `originValidation`, hostname based), absent Origin passes; 30-request malformed burst leaves both eras healthy.
- The wire protocol is entirely the SDK's: we write no JSON-RPC; raw requests in tests only observe SDK output, and the modern raw probe replays the request the SDK client itself built.
- Inspector CLI (row 3) works against the v2 server (served via the legacy path).

**SDK v2 migration risks.**
1. `@modelcontextprotocol/hono` 2.0.2 peers `hono ^4.11.4`: we moved to hono 4.13 (hono 5 gives a peer warning). Hono 5 is not usable with the adapter yet.
2. `createMcpHonoApp` is NOT used as the entry: its JSON body parser runs before any auth we add (unauthenticated bodies are read and a parse failure is text/plain 400, tested). We use only its `originValidation` and the SDK's own 64 KB cap, with auth first.
3. Legacy requests are answered by the SDK's stateless fallback as a single **SSE event** (`text/event-stream`, `event: message\ndata: {...}`), not application/json. Real clients handle it; a hand-rolled curl test must send `Accept: application/json, text/event-stream` and parse the `data:` line. Modern responses are JSON.
4. Modern `server/discover` advertises only `2026-07-28`; legacy is served outside discovery. A client that probes discover and expects legacy versions listed would fall back to `initialize` (the SDK client does).
5. Modern requests need the `_meta` envelope: hand-written probes get 400; curl-based hidden tests for the modern era must include it (the SDK client does).
6. v2 is new (2.6.0): pin exact versions, re-run both-era tests on any bump. The v1 package stays in the workspace only for the baseline spike; delete both spikes before the real server.
7. Not verified: Claude Code and AI SDK MCP client against v2 (S1 rows 4/5); Vercel adapter packaging; `@modelcontextprotocol/node` not needed (we use `@hono/node-server`).

### T05 test-runner reliability (Windows, 2026-12-22)

**Symptom.** With the default parallel pool, about 1 full-suite run in 7 lost one vitest worker (`exit code 3221226505` = 0xC0000409, "during started state") or hit `EBUSY` when removing the embedded-Postgres temp dir. Files hit: `withTx.test.ts`, `migrate.test.ts`, `neon.test.ts`, `spike/test/db.test.ts`, `spike-v2/test/both-eras.test.ts`: no single file, and one of them (`both-eras`) starts no Postgres. Run alone, `both-eras` passed 12/12.

**Controlled check** (`--maxWorkers=1`, runs strictly sequential, no retries, clean start: no node/postgres processes, no `tg-pg-*` dirs):

| Run | Start–End | Exit | Tests | Crashes |
|---|---|---|---|---|
| 1 | 16:54:30–16:56:52 (142 s) | (not captured; vitest summary shows 16/16 files passed) | 533/533, 0 failed, 0 skipped | 0 |
| 2 | 16:57:00–16:59:10 (130 s) | 0 | 533/533, 0 failed, 0 skipped | 0 |
| 3 | 16:59:15–17:01:01 (106 s) | 0 | 533/533, 0 failed, 0 skipped | 0 |

No leftover postgres/node processes or temp dirs after any run.

**Reliable command:** `pnpm test:serial` (= `vitest run --maxWorkers=1`). `pnpm test` (4 workers) is faster (~60 s) but is NOT guaranteed crash-free on this machine.

**What is and is not established.** Established: serial execution passed 3/3 with all 533 tests. Not established: the root cause. Windows Application event log has no node/postgres crash record; the crash is a worker process dying at start under parallel load, not a failing assertion. Candidates (unproven): parallel worker start plus several embedded-Postgres servers; antivirus/handle contention on Windows; temp-dir file locks. A 3-run sample cannot prove the crash rate is zero; treat serial mode as *provisionally* reliable. Earlier "single-worker" data was contaminated: two of my own experiment loops had overlapped, so it is discarded.

**Cleanup findings.** After killed or crashed runs, orphaned `tg-pg-*` dirs (stale `postmaster.pid`; PIDs reused by unrelated processes) and one orphaned `postgres.exe --forkchild=startup` remained. They were removed after confirming ownership (binary path inside this repo, no live postmaster). CI on Linux is expected not to show this.

### T06 auth planes (code in `apps/server/src/`)

- **Cookie plane (humans)**: `POST /api/auth/signup|login|logout`, `POST /api/auth/csrf`, `GET|PUT /api/profile`. Cookie `tg_session` (HttpOnly, SameSite=Lax, Secure on https); only SHA-256 of the session id and of the CSRF token is stored (`web_sessions`). `cookieAuth` refuses any request that carries an `Authorization` header, so a bearer token can never act as, or be combined with, a session. State-changing routes require `X-CSRF-Token`; browser `Origin` must be allow-listed (absent is fine).
- **Bearer plane (machines)**: `bearerAuth` accepts only `Authorization: Bearer tg_<kind>_<43 chars>`; looks up `sha256(token)` in `api_tokens` with `revoked_at IS NULL AND expires_at > now()` (database clock); never reads cookies, query string or body. Wrong scope => 403; everything else => 401 + `WWW-Authenticate: Bearer`. T07 mounts it on `/mcp`.
- **Identity** always comes from the credential. Request bodies are strict (human routes) or ignore unknown keys (eval token); no route reads a user id from body, query or header (tested with hostile `user_id`, `x-user-id`).
- **Eval tokens**: `POST /api/eval/token` creates a fresh `is_eval` user + 72 h token in one transaction under an advisory lock (cap + GC + eviction of never-used tokens, A33), `delivery_address` NULL unless `address` is sent; response is exactly `{"token":"..."}`. Raw tokens exist only in that response; audit rows carry `{kind:"eval"}` only.
- **Logging**: pino, one line per `/api/*` and `/mcp` request: our own request id (also returned as `x-request-id`), method, path (no query), status, ms and, for a tool call, the tool name. Every other log line of that request carries the same id (A94). Headers, cookies, bodies, emails and tokens are never passed to the logger; unexpected errors log `err.message` only. Tested by scanning every log line for planted secrets.
- **Profile vs preview fingerprint**: `delivery_address` and L1 `budget_inr` are fingerprint inputs (changing them yields CART_STALE at place); diet/allergens are not, by design (A20), and are revalidated by policy at preview/place (P0-17). Profile edits touch only `users`; carts/previews/orders key on `users.id` and are unaffected.

**Hardening (T06 security review).** Argon2id (A29) behind a bounded gate (A34); failure-only login throttling (A35); explicit `TRUST_PROXY` (A36, set it per host); opportunistic bounded cleanup (A37); Secure cookies by default, `APP_ORIGIN` auto-allowed, CSRF refresh is POST.

**Known limitations (T06).** (1) A sustained flooder of `/api/eval/token` still competes for freed slots (A33; D10 forbids per-IP limits), and every mint is a Neon write, so the endpoint can still keep compute awake: not solvable in app code. (2) A distributed login attack with >=100 failures/15 min can block one email (A35); with no trustworthy IP only the email counter applies. (3) `crypto.argon2` is a Node release-candidate API; startup fails closed without it. (4) Unused-token eviction can hit a slow evaluator (A33). (5) Mints serialise on one advisory lock; fine at ~100/s, untested beyond 50 concurrent. (6) Password change/reset, email verification, session listing and token revocation endpoints do not exist yet. (7) CSRF/Origin verified at the HTTP layer only; no browser was driven. (8) `/mcp` itself is T07: P0-01's "token works on /mcp" is verified only through the shared `bearerAuth`/`findBearer`. (9) Not deployed yet: `TRUST_PROXY` and cookie settings are untested on a real host.

### T07 MCP adapter (code in `apps/server/src/mcp/`)

- **Transport**: `POST /mcp` through the SDK v2 `createMcpHandler` (T05 decision, unchanged). We write no JSON-RPC. Order: 405 for non-POST, Origin check, `bearerAuth(scope mcp:tools)` (T06, so `findBearer` runs on every request), the narrow unknown-tool check, then the SDK. Identity reaches the tools only as `authInfo` from the token; a new `McpServer` is built per request.
- **Registry** (`registry.ts`): the one definition of the eight tools (name, description, strict Zod input and output). `run()` is the single call path: strict validation => `VALIDATION` with the accepted keys; handler; output re-validated against its own schema; every exception becomes a generic `INTERNAL`; exactly one `tool_audit` row. The tools are registered with a pass-through input schema that only supplies the advertised JSON Schema (`additionalProperties:false`), so the SDK's own text-only validation error never replaces our structured one.
- **Services boundary**: `createApp({ handlers })` takes one function per tool. All eight are implemented; a handler left out (tests do this) answers `NOT_IMPLEMENTED`.
- **Known limitations (T07)**: (1) unknown tool: the SDK itself answers HTTP 200 + JSON-RPC `-32602` (client `ProtocolError`); a ~50-line check in front of it turns that single case into HTTP 400 + the same JSON-RPC error, as P0-53 requires (see DEVIATIONS); the legacy SDK client then throws `SdkHttpError` instead of `ProtocolError`; (4) no /mcp rate limit; (5) Claude Code / AI SDK clients not tried against v2 (as in T05); (6) not deployed.

### T08 catalog service (code in `apps/server/src/services/catalog.ts`, adapters in `apps/server/src/mcp/tools/`)

- `search_restaurants` and `get_menu`, and the same answers over REST: `GET /api/restaurants` and `GET /api/restaurants/:id/menu` (`routes/restaurants.ts`: bearer, read-only, behind the `/mcp` load gate).
- **One decision function**: every dish passes core `evaluateDish(profile, dish, restaurant)` (the function cart, preview and place_order will use), with the profile read from `users` for the token's user. `open_only` is a SQL filter that can only narrow; closed restaurants are ineligible in every mode.
- **One ETA function**: core `computeEta` for both the `max_eta_minutes` filter and the reported `eta_minutes`/`eta_basis`. Constants come from `ETA_*` env (A2-A5). Delivery point: saved lat/lng, else the city centroid (A6); the address text is never geocoded.
- **Untrusted text**: names and descriptions go through core `sanitizeText` on output; every result carries `untrusted:true` and the list of untrusted fields; flagged text is audited (A45).
- **Known limitations (T08)**: (1) `search_restaurants` loads the dishes of every restaurant that passes the restaurant filters (up to 3,000 rows) per call: fine for this dataset, would need paging for a large catalogue; (2) no text ranking: `query` and `dish_query` are substring matches; (3) cart and order blocking of closed restaurants is proven here at the policy and catalog level, and end to end only once T09/T10 exist.


## T09 cart service
- **Mutation path**: `add_to_cart` runs in one `withTx`: get-or-create the user's single OPEN cart (`ON CONFLICT (user_id) WHERE status='OPEN' DO NOTHING`), lock it `FOR UPDATE`, dedup `request_id` (A46), validate the dish with core `evaluateDish` against the profile read for the token's user, apply the line change, then optionally `setOrderCap`. Any error rolls back all of it, including a first-time cart row. Lock order is cart first; T10 will take preview and order locks after it.
- **Version**: bumped only by the `cart_lines_bump` and `carts_cap_bump` triggers. A no-op (same quantity, same cap, removing an absent line) writes nothing and so bumps nothing.
- **`setOrderCap(tx, cart, userId, profileBudget, value, source)`** is the single writer of `carts.order_cap_inr`; `preview_order.max_total_inr` (T10) must call it. Raising is audited as `cap_raised`; the preview invalidation comes from the version bump (T10 compares versions).
- **Reads**: `view_cart` and `GET /api/cart` (bearer, read-only, no mutation verbs) never create a cart; every line is re-priced from `dishes` and re-evaluated against the current profile.
- **Known limitations (T09)**: (1) `cart_requests` rows older than the window are only replaced when the same id is reused (the T06 cleanup does not purge them yet); (2) the cart does not know about delivery fees or taxes: `subtotal_inr` is the only amount until T10 defines the total; (3) a raise of the cap does not itself supersede an ACTIVE preview: T10's version/fingerprint comparison does.

## T10 order protocol
- **preview_order** (`withTx`): lock the OPEN cart -> optional `setOrderCap` (T09's single setter) -> `evaluateCart` (live prices, current profile, `evaluateDish` per line, `computeEta`, `evaluateBudget`, `previewFingerprint`) -> `BLOCKED_BY_CAP` commits (a requested cap change persists) and returns the error, otherwise supersede the cart's ACTIVE preview and insert the new one with `expires_at = now() + ttl`. The raw id is returned once; only its sha256 is stored.
- **place_order**: non-locking read by (hash, user) -> `withTx`: lock the cart, re-read the preview, replay if CONSUMED and unexpired (expired: `PREVIEW_EXPIRED` naming the order), CAS ACTIVE -> CONSUMED on the DB clock, compare cart version and recomputed fingerprint (mismatch: roll back, then retire the preview in a separate transaction and answer `CART_STALE`), re-check policy with the current profile, check the `confirm_*` flags, check the expiry once more (the row locks may have been waited for), insert order, items, PLACED event, close the cart. Any exception rolls back and leaves the preview ACTIVE.
- **Database time limits (H01, A51)**: every statement executed INSIDE a `withTx` transaction is covered; standalone autocommit statements (`pool.query` outside `withTx`) are not covered by the statement, lock or idle-in-transaction limits. Inside `withTx`, every transaction runs with `statement_timeout` 15 s, `lock_timeout` 5 s and `idle_in_transaction_session_timeout` 15 s (set with `set_config(…, true)`, transaction-local), and the pool waits at most 10 s to obtain a connection (connection establishment only, not an end-to-end request limit; the P0-52 cold-start budget is measured on the real Neon deployment at T18). A timeout rolls back, rethrows as itself (`55P03`/`57014`/`25P03`/pool timeout; a server-killed idle transaction is reported as `25P03`, not pg's follow-on "not queryable") and becomes a retryable busy answer: tool call = `INTERNAL` "The service is busy right now.", route = 503 `DB_BUSY`. A confirmation id stays valid after a timed-out `place_order`.
- **Placement locks (A50)**: `place_order` revalidates with `FOR SHARE` on the user row, then the dish and restaurant rows, held to commit, so nothing it checked can change before the order is written (barrier tests with a parked transaction and a writer on a second connection). The CAS keeps its `status = 'ACTIVE' AND expires_at > clock_timestamp()` guard even though the same two checks just ran under the cart lock: it is the HANDOFF §6 backstop and is retained on purpose (mutant O7 survives because it is redundant, not because it is unneeded). The beneficiary split is not in the fingerprint (lines are summed per dish); it is guarded by the cart version, which the row-level `cart_lines` trigger bumps on every insert, update and delete, and `cart.ts` is the only writer of `cart_lines` (mutant O20 is behaviourally equivalent: only a white-box test on the stored fingerprint can see it).
- **Lock order** cart -> preview -> order is tested directly: while another transaction holds the cart lock, both tools wait there and have not touched any preview row.
- **One evaluator**: `evaluateCart` is the only place a cart is priced, checked and fingerprinted, so a preview and its placement can never disagree about how.
- **Known limitations (T10)**: (1) A50 (closed, one residual): the city-centroid ETA fallback reads the city's restaurant rows unlocked (no runtime writer; ETA only); (2) expired ACTIVE previews stay in the table until superseded and are not purged by cleanup yet; (3) (closed by T11: `track_order` and `cancel_order` are implemented) a replayed `place_order` reports the status `orderStatus()` computes now; (4) the Genie approval state (`conversation_approvals`) is T13+ work: the server can prove sequencing and integrity only, not human consent.

## T11 order lifecycle
- **Status is a function of time.** `track_order` locks the order row, reads the database clock after the lock, computes the status with core `orderStatus` and materialises the implied `order_events` (`ON CONFLICT DO NOTHING`). No worker, no timer.
- **cancel_order** runs in the same shape: lock, clock, `isCancellable(computed status)`; if so set `cancelled_at` to the decision instant, insert CANCELLED, write one `order_cancelled` audit row; otherwise `NOT_CANCELLABLE` with nothing changed. Per-order serialisation means a concurrent track and cancel have one consistent winner and no event is ever recorded after a cancellation.
- **Lock order** stays cart -> preview -> order: the lifecycle takes only the order lock (tested while the cart and preview locks are held elsewhere).
- **Ownership**: both tools take the user only from the token; a foreign order is indistinguishable from an unknown one. `GET /api/orders/:id` (bearer, read-only) runs the same service.
- **Known limitations (T11)**: stored events lag until the next track or cancel (the answer never does); a repeat cancel is an error, not an idempotent success (A52); the simulated timeline is an assumption (A9), not a restaurant's real state.

## T12 acceptance suites
- `tests/submission` (39 rows) and `tests/extended` (19 rows) implement `P0-TESTS.md` over HTTP only. A test name starts with its row id (`P0-27 …`); `pnpm p0:status` lists every row as implemented, pending (`it.todo`) or MISSING, and fails on a missing row.
- Target: `BASE_URL` (and `DATABASE_URL` for [DB] rows), else a disposable local deployment started by `tests/helpers/globalSetup.ts` (`apps/server/test/localTarget.ts`).
- Pending on purpose: SSE (P0-43, not built). Done since, outside these suites: the live run of 25 intents (P0-50, `docs/EVALS-25.md`) and the first request after a quiet spell (P0-52, `docs/RELEASE_GATE.md`). The Genie rows (P0-44..49) and P0-51 are covered by in-process tests, not by these suites.

## T13 provider adapter
- `createLlm(config)` wraps AI SDK 7 `generateText` / `streamText`. The chain (`LLM_CHAIN`, explicit and ordered) is the only source of models; they are built on first use, so an unused entry never needs a key.
- One `CallRecord` per call (success or failure): provider, model, input / output / reasoning / cached tokens, latency, attempts, retries, `fallback_events`, `contaminated`, list and billed cost in INR, pricing version, `max_output_tokens`. `onRecord` receives every record.
- Retry and fallback are the adapter's own (the SDK's retries are off), so retries are counted exactly and the closed fallback list (A54) is enforced in one place. Auth errors and anything off the list are surfaced.
- Not run against a live provider in T13; T14 does that.

## T15 Genie chat (code in `apps/server/src/routes/chat.ts` and `apps/server/src/genie/`)
```
browser ─ POST /api/chat (session cookie, CSRF header, Origin check)
   ▼
chat route:  lock the conversation → read a spending limit → decide whether this message is an approval → store both
   ▼
agent runtime (no database handle, at most 8 model steps)  ⇄  model
   ▼  bearer: a token for this user and this turn only
POST /mcp ─ the same eight tools, checks and transactions as for any other client
```
- **The model proposes, the server decides.** The runtime discards `confirm_*` flags, spending caps and request ids written by the model and uses the server's own values.
- **Spending limits** are read from the human's words before the model runs. If a limit is unclear, the server asks, and blocks previews, approvals and orders in the chat until it is answered (A73, A74).
- **Approval boundary.** An approval is a database row created only by the chat route, from the human's raw message (a plain yes from a closed list of phrases) or the Approve click. It counts only in the turn of that message: the next message, whatever it says, voids it (A86). It refers to one preview, which must be the latest one shown, still active, unexpired and made for the current cart. A cart change or a new preview voids it. Going over the profile budget or above the high-value threshold needs its own explicit acknowledgement. Without a matching approval the runtime answers `APPROVAL_REQUIRED` and `place_order` never reaches `/mcp`.
- **Retries.** Cart changes commit through `/mcp` during the turn, while the turn's messages commit at its end. Derived request ids cover a crash between the two; the finished record covers a lost reply. Repeats wait in the process without a turn slot or connection; an advisory lock covers other processes (A89).
- **Where the boundary ends.** This check lives in Genie. `/mcp` itself requires a valid confirmation id and enforces every policy rule, but it cannot tell whether a human agreed. Other MCP clients must ask their own user.
- **Streaming.** Tool activity is streamed to the page as it happens; the model's text arrives when the turn is complete.
- **Cost and load.** A message count per user, a daily spending stop for the whole service and a limit on concurrent turns (A59, A60). The spending stop is checked before a turn, so one turn can pass it.

## T17 evaluation (code in `packages/evals/`)
| Path | Model | What it answers |
|---|---|---|
| `pnpm eval` | scripted, free | Do the server, the agent runtime and the safeguards work together? 40 intents in two modes; `--adversarial` adds 49 attacks on two routes (`/mcp` with a test approval stand-in, and the production chat) and cross-user checks |
| `packages/evals/dist/liveChat.js --live` | real, paid | How does a real model behave in 14 fixed scenarios through the production chat? |
| `pnpm bench:provider -- --live` | real, may be paid | Does a model use the tools correctly on its own, without the Genie's safeguards? |

- **Independent judge.** The oracle reads the dataset files itself and imports no server, core or database code. It judges the tool trace and the database, never the model's own account.
- **The user is simulated by rules**, not by a model, so a run can be repeated.
- **Paid runs are opt-in**: they need `--live` and a total budget, and the worst-case cost of each request is reserved before it is sent. `pnpm eval --live` prints an estimate and makes no call.
- **Limits.** The scripted agent uses the oracle's own dish selection, so its success rate says nothing about a real model. A live evaluation of the 25 intents has not been run, and `pnpm eval` cannot run one yet. Results: README, `docs/EVALS-live.md`.
