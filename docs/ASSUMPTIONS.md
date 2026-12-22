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
| U3 | Official MCP TS SDK: stateless Streamable HTTP with a web-standard transport; behaviour for both protocol eras (legacy `initialize`, modern 2026-07-28) | T05, T07 |
| U4 | Neon interactive transactions through the pooled/WebSocket driver; cold-start latency after idle | T05, T18 |
| U5 | Sarvam: streaming tool-call deltas via the AI SDK provider; `parallel_tool_calls` behaviour; reasoning-token truncation | T14 |
| U6 | AI SDK 7 + `@ai-sdk/mcp` with a bearer token | T15 |
| U7 | Free-tier model ids and quotas (they churn) | T14 |
| U8 | Hidden-test timeouts and their ETA/"spicy" definitions | unknowable; echo `eta_basis` |
| U9 | Whether judges attach via Claude.ai (would need OAuth; not planned) | brief says an external client with the eval token; revisit only if organizers say otherwise |
| U10 | The ontology is curated by one person; A3/A4 import checks are consistency checks, not independent truth | unknown ⇒ blocked policy |
