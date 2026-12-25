# Twiggy Genie

Order food from any AI assistant over MCP. India AI Open, Round 2, AI Engineer (Build). Submission: **2026-12-27**.

The application is built and tested locally. It is **not deployed yet**: see [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

## What it is
1. **Twiggy Commerce API** — restaurants, menus, carts, orders, order-status simulator, seeded from the dataset (120 restaurants, 3,000 dishes, 40 intents).
2. **Twiggy MCP server** — remote Streamable HTTP at `/mcp`, bearer token per user, exactly eight tools: `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`.
3. **Genie** — Twiggy's own web agent: chat, live tool activity, live cart panel, using the same MCP tools.

Required contract: `POST /api/eval/token` with `{"diet":"veg|jain|eggetarian|nonveg","allergens":[…],"city":"…","budget":500}` creates a fresh user and returns `{"token":"…"}`, usable as the MCP bearer token. Eval-token users may have NULL `delivery_address`. Human signup requires a non-empty, non-whitespace delivery address (≤ 300 characters); authenticated profile updates can change, but not clear, it. MCP tools never accept an address; order address snapshots and preview fingerprints are unchanged.

## Run it locally
You need **Node 24.7 or newer, below 25** (24.15.0 is pinned in `.node-version`; older versions lack the `node:crypto.argon2` that passwords use), pnpm 12.30.1 (`corepack enable`), Python 3 for the dataset check, and PostgreSQL 15 or newer. The tests start their own PostgreSQL.

Copy `env.example` to `.env` and set `DATABASE_URL`. The web chat also needs a model key (`SARVAM_API_KEY` for the default model) and calls a paid service; everything else works without one. Never commit `.env`.

```
pnpm install
pnpm build
pnpm db:migrate
pnpm db:seed
pnpm start        # web app, API and /mcp on http://localhost:3000
```

For web development, run `pnpm start` and `pnpm --filter @twiggy/web dev` side by side, with `http://localhost:5173` in `ALLOWED_ORIGINS`. `pnpm smoke:server` starts a disposable server with a scripted model: no key, no cost.

## Checks
| Command | What it does |
|---|---|
| `pnpm typecheck`, `pnpm lint`, `pnpm format:check` | static checks |
| `pnpm check:schema`, `pnpm test:ddl` | the migration equals `schema.sql`; 48 database checks |
| `pnpm verify:dataset` | dataset and allergen checks, in Python and TypeScript |
| `pnpm test:serial` | unit and integration tests, one file at a time |
| `pnpm test:submission`, `pnpm test:extended` | acceptance tests over HTTP; set `BASE_URL` to test a deployment ([tests/README.md](tests/README.md)) |
| `pnpm eval` | evaluation harness with a scripted model; live runs are a separate, explicit option ([docs/EVALS.md](docs/EVALS.md)) |

## Getting a test token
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
Built and tested locally, including the production build on Linux. Not yet tested: Render, Neon, and a cold start on a real host. The other open points are under "Unverified" in `docs/ASSUMPTIONS.md`.

**Spending limits.** The web assistant reads a limit from your own words ("under ₹300") and the server enforces it; if it is unclear it asks, and the preview shows the limit that applied. Other MCP clients must pass the limit themselves (`order_cap_inr` or `max_total_inr`): the server enforces only the limits it is given.

*This README is replaced by the final submission README (token instructions, client setup, eval results, honest limits) in task T20.*
