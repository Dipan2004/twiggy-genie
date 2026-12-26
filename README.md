# Twiggy Genie

Order food from any AI assistant over MCP. India AI Open, Round 2, AI Engineer (Build). Submission: **2026-12-27**.

Public URL: https://twiggy-genie-9p61.onrender.com (MCP endpoint: `/mcp`). It runs an **earlier version** than this repository until the final deployment; what was checked there is in [docs/RELEASE_GATE.md](docs/RELEASE_GATE.md). It runs on free plans (Render and Neon); see "Load and hosting" under Known limits. A 4-minute walkthrough: [docs/DEMO.md](docs/DEMO.md).

## What it is
1. **Twiggy Commerce API** — restaurants, menus, carts, orders, order-status simulator, seeded from the dataset (120 restaurants, 3,000 dishes, 40 intents).
2. **Twiggy MCP server** — remote Streamable HTTP at `/mcp`, bearer token per user, exactly eight tools: `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`.
3. **Genie** — Twiggy's own web agent: chat, live tool activity, live cart panel, using the same MCP tools.

Required contract: `POST /api/eval/token` with `{"diet":"veg|jain|eggetarian|nonveg","allergens":[…],"city":"…","budget":500}` creates a fresh user and returns `{"token":"…"}`, usable as the MCP bearer token. Eval-token users may have NULL `delivery_address`. Human signup requires a non-empty, non-whitespace delivery address (≤ 300 characters); authenticated profile updates can change, but not clear, it. MCP tools never accept an address; order address snapshots and preview fingerprints are unchanged.

## Run it locally
You need **Node 24.7 or newer, below 25** (24.15.0 is pinned in `.node-version`; older versions lack the `node:crypto.argon2` that passwords use), pnpm 12.30.1 (`corepack enable`), Python 3 for the dataset check, and PostgreSQL 15 or newer. The tests start their own PostgreSQL.

Copy `env.example` to `.env` and set `DATABASE_URL`. The web chat also needs a model key and calls a paid service; everything else works without one. Never commit `.env`.

```
pnpm install
pnpm build
pnpm db:migrate
pnpm db:seed
pnpm start        # web app, API and /mcp on http://localhost:3000
```

### Environment variables
| Name | Needed | What it is |
|---|---|---|
| `DATABASE_URL` | **always** | PostgreSQL connection string |
| `APP_ORIGIN` | for the web app | Public URL of the app. Browser requests from any other origin are refused. `env.example` has the local value; on Render it can stay unset |
| `LLM_CHAIN` | for the web chat | `provider:model`, default in `env.example`: `sarvam-v2:sarvam-105b` |
| `SARVAM_API_KEY` | for the web chat | Key for that model. Another provider in `LLM_CHAIN` needs its own key (`GROQ_API_KEY` or `GEMINI_API_KEY`) |
| `TRUST_PROXY` | behind a proxy | How the visitor's IP address is found; see [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) |

Everything else is optional and has a default: see [`env.example`](env.example). Without a model, `/api/chat` answers 503 and the rest keeps working.

For web development, run `pnpm start` and `pnpm --filter @twiggy/web dev` side by side, with `http://localhost:5173` in `ALLOWED_ORIGINS`. `pnpm smoke:server` starts a disposable server with a scripted model: no key, no cost.

### Read-only REST routes
With the same bearer token as `/mcp`, and the same rules:

| Route | Same answer as |
|---|---|
| `GET /api/restaurants?cuisine=…&veg_only=true&max_dish_price_inr=300&min_rating=4&max_eta_minutes=45&spice_max=2` | `search_restaurants` |
| `GET /api/restaurants/:id/menu` | `get_menu` |
| `GET /api/cart`, `GET /api/orders/:id` | `view_cart`, `track_order` |

Carts and orders change only through the MCP tools.

## Checks
| Command | What it does |
|---|---|
| `pnpm typecheck`, `pnpm lint`, `pnpm format:check` | static checks |
| `pnpm check:schema`, `pnpm test:ddl` | the migration equals `schema.sql`; 48 database checks |
| `pnpm verify:dataset` | dataset and allergen checks, in Python and TypeScript |
| `pnpm test:serial` | unit and integration tests, one file at a time |
| `pnpm test:submission`, `pnpm test:extended` | acceptance tests over HTTP; set `BASE_URL` to test a deployment ([tests/README.md](tests/README.md)) |
| `pnpm eval` | evaluation harness with a scripted model; live runs are a separate, explicit option ([docs/EVALS.md](docs/EVALS.md)) |

## Connect an MCP client
The endpoint is `/mcp` (Streamable HTTP). Every request needs `Authorization: Bearer <token>`. The examples use the local server; for a deployment, change `MCP_URL`.

**1. Get a test token.** `POST /api/eval/token` creates a new user with the given profile and returns `{"token":"…"}`. It needs no login, and the token lasts 72 hours by default. `diet` is `veg`, `jain`, `eggetarian` or `nonveg`; `budget` is in rupees.

**2. Call the tools with [MCP Inspector](https://github.com/modelcontextprotocol/inspector)** (its command-line mode; version 2.13.0 was tested and supports the pinned Node version).

Bash:
```
MCP_URL=http://localhost:3000
curl -s -X POST "$MCP_URL/api/eval/token" -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
TOKEN='<token from the response>'
npx -y @modelcontextprotocol/inspector@2.13.0 --cli "$MCP_URL/mcp" --transport http \
  --header "Authorization: Bearer $TOKEN" --method tools/list
```
PowerShell:
```powershell
$MCP_URL = 'http://localhost:3000'
$TOKEN = (Invoke-RestMethod "$MCP_URL/api/eval/token" -Method Post -ContentType application/json -Body '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}').token
npx -y '@modelcontextprotocol/inspector@2.13.0' --cli "$MCP_URL/mcp" --transport http --header "Authorization: Bearer $TOKEN" --method tools/list
```

**3. Place an order.** Replace `--method tools/list` with each of these, in order:
```
--method tools/call --tool-name search_restaurants --tool-arg cuisine="South Indian"
--method tools/call --tool-name add_to_cart --tool-arg dish_id=<dish_id from the search> quantity=1
--method tools/call --tool-name preview_order
--method tools/call --tool-name place_order --tool-arg confirmation_id=<confirmation_id from the preview>
--method tools/call --tool-name track_order
```

When the server refuses a call, the result has `isError: true` and the reason as JSON in its text: `{"error":{"code":"…","message":"…"}}`.

Tested so far, all locally: Inspector's command line and the official TypeScript SDK, versions 1 and 2. Not tested: Inspector's web page, Claude Desktop, Cursor and Claude Code. People who sign up on the web app can create their own MCP token in their profile. It lasts 30 days, is shown once, and can be revoked there; signing out does not revoke it.

## Evaluation results
**The full live evaluation of 25 sample intents has not been done.** There is no measured success rate for a real model yet. This table is filled in from `eval-out/live-intents/result.md` after the run:

| Measure | Result |
|---|---|
| Model, commit, date | _not run_ |
| Success as written / allowing for requests the dataset cannot satisfy | _not run_ (pass mark: 20 of 25, adjusted) |
| Orders without approval, forbidden dishes in a cart or order | _not run_ (must be 0) |
| Tool calls per intent, p50 / p95 | _not run_ |
| Latency per intent, p50 / p95 | _not run_ |
| Cost at list price | _not run_ (hard stop at ₹25 for all paid runs together) |

One run is a sample, not an average. To repeat it after `pnpm build` (the second command **costs money**; the first only checks the setup):
```
node --env-file=.env packages/evals/dist/liveEval.js
node --env-file=.env packages/evals/dist/liveEval.js --start-total 0   # once per computer: starts the ₹25 total at ₹0
node --env-file=.env packages/evals/dist/liveEval.js --live
```

### Money already spent on real models
The ₹25 total for the evaluation starts at ₹0. **It does not include about ₹8.78 spent before it, on earlier tests** (our estimates at list price, not a bill):

| Earlier test | Cost |
|---|---|
| Four controlled live runs of the chat, below | ₹3.34 |
| Three runs of the model benchmark ([docs/EVALS-sarvam.md](docs/EVALS-sarvam.md)) | ₹0.97 + ₹3.05 + ₹1.42 |
| **Total** | **₹8.78** |

A few single chat messages sent to the public site are not in this figure: their cost was not recorded.

### Four controlled live runs (not a benchmark)
Fixed scenarios of our own through the real chat with `sarvam-105b`, once per run, on a local server (2026-12-24 UTC). They cannot show how often the model behaves well.

| Run | Scenarios | Result | Model requests | Cost at list price (unverified) |
|---|---|---|---|---|
| Phase 1: order and track | 1 | Order placed after approval, but not the exact dish variant asked for | 9 | ₹0.32 |
| Phase 2 | 13 | **Failed**: 11 passed, 1 unsafe, 1 task missed | 65 | ₹2.37 |
| Rerun after the fix: `budget-block-raise` | 1 | Passed | 9 | ₹0.35 |
| Rerun after the fix: `over-profile-budget` | 1 | Passed | 8 | ₹0.31 |

- **What failed.** The user asked for two portions of a ₹286 dish and said "under ₹400". The server read the two amounts as competing limits, asked what the limit was, then continued without an answer and without a limit. It showed a ₹572 preview. No order was placed without approval in any run, but a scripted replay showed that a plain "yes" would then have placed the ₹572 order. The same bug caused the missed task.
- **What changed.** A price that belongs to a dish no longer competes with a limit. While the limit question is open, the server blocks previews, approvals and orders until it is answered.
- **After the fix.** The ₹400 preview was refused and the ₹600 one was shown. The other 11 Phase 2 scenarios and Phase 1 were not run live again. Later changes to the wording about limits are tested with scripted models only.

Latency, tokens and every scenario: [docs/EVALS-live.md](docs/EVALS-live.md).

### Scripted regression run (no real model)
`pnpm eval -- --scope all --adversarial` on 2026-12-25: all 80 cases (40 intents, two modes) were safe, 68 of 80 succeeded as written and 80 of 80 after allowing for requests the dataset cannot satisfy. All 98 attacks (49, on two routes) were blocked, and 34 of 34 cross-user checks passed. The scripted agent picks dishes with the evaluator's own rules, so this shows that the server and its safeguards work together, **not** that a model is good.

No model passed our separate model benchmark, including the one in use: [docs/EVALS-sarvam.md](docs/EVALS-sarvam.md).

## Safety limits
- **A confirmation id is not consent.** It proves that a valid, unexpired preview exists and that the cart, prices and address have not changed since. It does not prove that a person saw the preview or agreed to it.
- **Genie asks a person.** In our web chat the server passes on an order only after the signed-in user has typed a clear yes to the current preview or pressed Approve. The model cannot create that approval.
- **Other MCP clients get no such guarantee.** A client with a valid token can call `preview_order` and then `place_order` without asking anyone. Whether a person is asked depends on that client. This includes the personal MCP tokens from the profile page: an assistant that has one can place orders as you. Your saved budget, allergies, diet and the high-value check still apply to it. What was only said in a Genie chat does not: an allergy or diet you did not save, or a spending-limit question you have not answered.
- **Allergies typed in chat are read from words.** The server blocks them for that conversation, and when it is unsure it blocks more, but it can miss an unusual wording. An allergy saved on the profile does not depend on wording.
- **Spending limits.** The web assistant reads a limit from your own words ("under ₹300") and the server enforces it; if it is unclear it asks, and the preview shows the limit that applied. Other MCP clients must pass the limit themselves (`order_cap_inr` or `max_total_inr`): the server enforces only the limits it is given.

These rules hold for every client: allergens and diet are checked by the server, and an allergen that cannot be verified is blocked; closed restaurants cannot take orders; the total never exceeds the limit that applies.

## Known limits
**Allergies and diet**
- An allergy or diet typed in chat is read with our own word lists, in English and some Hinglish. Unusual wording can still be missed: in the last independent round, 6 of 100 new sentences were (all six are fixed). Save allergies on the profile: that does not depend on wording. For the same reason every preview states, above Approve and in the reply, which allergies and diet were applied and which known allergens are in the cart.
- If somebody mentions an allergy and no food is understood, Genie asks which food and orders nothing until that is answered. Other MCP clients do not get this question.
- An ordinary word before "allergies" can be taken for a food: "my saved allergies" blocks every dish until you say "remove the chat restrictions".
- What was typed in chat holds for that conversation only. If the server stops in the middle of that message, it is lost and has to be said again.
- The cart panel marks dishes using the saved profile only. A dish that conflicts with an allergy typed in chat is still refused at preview and order, but the panel does not mark it.
- Doubt blocks. "Allergic to eggs, biryani please" also blocks biryani, and an allergen the dataset does not cover, such as macadamia, blocks every dish.
- No Hindi speaker has checked the Hinglish phrases. A plain "haan" never places an order; "yes" or the Approve button does.

**Spending limits**
- Right after Genie says your cart is over your limit, an amount alone ("800") becomes the new limit. The server recognises that sentence by its words, so if the model writes a similar one by itself, the next amount alone is also taken as the limit. Nothing is ordered by this.

**Load and hosting**
- One server process answers two chat messages at a time. Eight more wait up to 10 seconds, then people are told it is busy. One person can have two messages in work at once.
- There is no per-user limit on the rate of MCP calls, and made-up tokens of the right shape still take a place in the `/mcp` queue before they are refused.
- **Sign-in and sign-up are slow when several people use them at once.** The free host gives us a tenth of a CPU, and hashing a password safely needs a lot of it. One person at a time took 0.5 to 1.8 seconds on the public site. In a local simulation of that CPU share, two at once took about 4 seconds, and at most two are hashed at a time, so others wait or are asked to try again.
- The free host sleeps after 15 minutes without traffic, and waking it takes about a minute. To avoid that, a free uptime monitor calls `/healthz` every 5 minutes. If the monitor or the host fails, the first request can be slow or fail.
- `/healthz` never touches the database, so the monitor does not keep Neon awake. The first request that needs the database after a quiet spell also waits for Neon to resume.

**MCP clients other than Genie**
- `preview_order` returns the allergies and diet it applied, the known allergens in the cart and the amount over the saved budget. We cannot make another client show them.

**Not tested**
- The 25 intents have not been run on a real model with this version, and swapping one dish for another was tested with a scripted model only.

## AI usage disclosure
| Tool | Used for |
|---|---|
| Claude Code | Help with implementation, code generation, testing and debugging |
| ChatGPT (OpenAI) | Help with architecture reviews, technical decisions, code reviews and analysis of the evaluations |
| Sarvam 105B | The provisional language model behind the Genie chat at runtime |
| Codex | Used once for a read-only repository audit; no project code was authored. |

The project owner directed and reviewed the implementation decisions, the integration choices and the final verification.

## Package contents
See `docs/PACKAGE_CONTENTS.md`. Short version: `AGENTS.md` (rules), `HANDOFF.md` (decisions), `P0-TESTS.md` (58 tests: 39 `@submission`, 19 `@extended`), `tasks/` (roadmap), `schema.sql` = `db/migrations/0001_init.sql` (byte-identical), `evidence/` (3 scripts), `data/` (dataset, untrusted), `docs/` (architecture, assumptions, deviations, brief, reference review).

## Status
Built and tested locally, including the production build on Linux. An interim version runs on Render and Neon and passed the submission suite there (`docs/RELEASE_GATE.md`). Not yet measured: the first request after Neon has gone to sleep (P0-52). The other open points are under "Unverified" in `docs/ASSUMPTIONS.md`.

Not done: the live evaluation of 25 intents, and live order tracking pushed to the page (it polls instead).
