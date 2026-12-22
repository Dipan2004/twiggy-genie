# ARCHITECTURE

Frozen 2026-12-22. This is the working architecture document; `HANDOFF.md` holds the full contracts and `docs/reference/` the rationale. Final host and MCP SDK variant are recorded at the bottom by task T05.

## 1. System
```
 External agent / hidden-test client / Claude Code / MCP Inspector
        │  Authorization: Bearer <api_tokens: kind mcp|eval|agent>
        ▼
 ┌───────────────────────── one deployable, stateless, host-agnostic (Hono) ─────────────────────────┐
 │  POST /mcp   Streamable HTTP, stateless          REST: /api/eval/token, /api/auth/*, /api/profile, │
 │       │                                               /api/cart, /api/orders/:id, /api/chat, …     │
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
- **Order protocol:** `preview_order` (lock cart → revalidate → caps → supersede old preview → insert preview) then `place_order` (lock cart → CAS `ACTIVE→CONSUMED` with `expires_at > now()` → compare version + fingerprint → revalidate → insert order). Failures roll back and leave the preview ACTIVE. Fingerprint includes the delivery address and delivery point.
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
| Host | _filled by T05_ | |
| MCP SDK variant / transport | _filled by T05_ | |
| Primary LLM | _filled by T14_ | |
