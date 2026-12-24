# Twiggy Genie — Codex starter package

Order food from any AI assistant over MCP. India AI Open, Round 2, AI Engineer (Build). Submission: **2026-12-27**.

This is a **starter**, not the application: it contains the frozen architecture, the validated database schema, the dataset, acceptance tests, the task roadmap and three verification scripts. No application code exists yet. Start with `CODEX_INSTRUCTIONS.md`.

## What gets built (from the brief)
1. **Twiggy Commerce API** — restaurants, menus, carts, orders, order-status simulator, seeded from the dataset (120 restaurants, 3,000 dishes, 40 intents).
2. **Twiggy MCP server** — remote Streamable HTTP at `/mcp`, bearer token per user, exactly eight tools: `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`.
3. **Genie** — Twiggy's own web agent: streaming chat, visible tool calls, live cart panel, using the same MCP tools.

Required contract: `POST /api/eval/token` with `{"diet":"veg|jain|eggetarian|nonveg","allergens":[…],"city":"…","budget":500}` creates a fresh user and returns `{"token":"…"}`, usable as the MCP bearer token. Eval-token users may have NULL `delivery_address`. Human signup requires a non-empty, non-whitespace delivery address (≤ 300 characters); authenticated profile updates can change, but not clear, it. MCP tools never accept an address; order address snapshots and preview fingerprints are unchanged.

## Prerequisites
Node 22+, pnpm (npm works for the starter), Python 3, a Postgres 15+ database (Neon free tier is the target). Copy `env.example` to `.env` and fill in values locally; never commit it.

## Commands that work in the starter today
| Command | What it does | Expected |
|---|---|---|
| `npm install` | installs `@electric-sql/pglite` (test DB engine) | — |
| `npm run test:ddl` | runs `db/migrations/0001_init.sql` on a real Postgres engine and executes the constraint/CAS/rollback tests | `SUMMARY 48 passed, 0 failed` |
| `npm run verify:dataset` | allergen-ontology import assertions A1–A10 against `data/twiggy_genie_v1` | `SUMMARY 12 / 12 passed` |
| `npm run bench:eta` | ETA grid for intent 1, written to `docs/eta-bench.md` | table |

Commands to be created by the tasks: `db:migrate`, `db:seed`, `test:unit`, `test:submission`, `test:extended`, `eval` (see `tasks/TASKS.md`).

## Getting a test token (final behaviour; for the submission README)
```
curl -s -X POST https://<deployed-host>/api/eval/token \
  -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
# → {"token":"tg_eval_…"}
# MCP endpoint: https://<deployed-host>/mcp   Authorization: Bearer <token>
```

## Package contents
See `docs/PACKAGE_CONTENTS.md`. Short version: `AGENTS.md` (rules), `HANDOFF.md` (decisions), `P0-TESTS.md` (58 tests: 39 `@submission`, 19 `@extended`), `tasks/` (roadmap), `schema.sql` = `db/migrations/0001_init.sql` (byte-identical), `evidence/` (3 scripts), `data/` (dataset, untrusted), `docs/` (architecture, assumptions, deviations, brief, reference review).

## Status
Architecture frozen 2026-12-22. Verified in this package: DDL test, dataset assertions. Not yet verified (needs the build): everything listed under "Unverified" in `docs/ASSUMPTIONS.md`.

**Spending limits.** The web assistant reads a limit from your own words ("under ₹300") and the server enforces it; if it is unclear it asks, and the preview shows the limit that applied. Other MCP clients must pass the limit themselves (`order_cap_inr` or `max_total_inr`): the server enforces only the limits it is given.

*This README is replaced by the final submission README (token instructions, client setup, eval results, honest limits) in task T20.*
