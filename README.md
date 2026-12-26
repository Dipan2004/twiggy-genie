# Twiggy Genie

Order food from any AI assistant over MCP. India AI Open, Round 2, AI Engineer (Build). Submission: **2026-12-27**.

Public URL: https://twiggy-genie-9p61.onrender.com (MCP endpoint: `/mcp`). Deployed commit: `94c8a7b` (2026-12-26). Later commits change documents, the name of the example settings file and one test title only. What was checked there, and the brief's requirements with their evidence: [docs/RELEASE_GATE.md](docs/RELEASE_GATE.md). How it is built: [ARCHITECTURE.md](ARCHITECTURE.md). It runs on free plans (Render and Neon); see "Load and hosting" under Known limits. A 4-minute walkthrough: [docs/DEMO.md](docs/DEMO.md).

## What it is
1. **Twiggy Commerce API** — restaurants, menus, carts, orders, order-status simulator, seeded from the dataset (120 restaurants, 3,000 dishes, 40 intents).
2. **Twiggy MCP server** — remote Streamable HTTP at `/mcp`, bearer token per user, exactly eight tools: `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`.
3. **Genie** — Twiggy's own web agent: chat, live tool activity, live cart panel, using the same MCP tools.

Required contract: `POST /api/eval/token` with `{"diet":"veg|jain|eggetarian|nonveg","allergens":[…],"city":"…","budget":500}` creates a fresh user and returns `{"token":"…"}`, usable as the MCP bearer token. Eval-token users may have NULL `delivery_address`. Human signup requires a non-empty, non-whitespace delivery address (≤ 300 characters); authenticated profile updates can change, but not clear, it. MCP tools never accept an address; order address snapshots and preview fingerprints are unchanged.

## Feature status
| Feature | Status | Evidence and limits |
|---|---|---|
| M1 to M6 | **Done** | Checks on the public site: [docs/RELEASE_GATE.md](docs/RELEASE_GATE.md). The 25 intents on a real model, run locally: [docs/EVALS-25.md](docs/EVALS-25.md) |
| G1 Streaming replies with a tool trace | **Partly** | Tool steps stream live; the reply text arrives in one piece |
| G2 Preference memory from past orders | **Not built** | |
| G3 Live order tracking pushed into the chat | **Partly** | The page asks for the status every 3 seconds; it is not pushed |
| Bonus: Hinglish | **Working live**, with limits | Seen in one conversation; approval is in English only. See [Bonus: Hinglish](#bonus-hinglish) |

## Test logins
Two demonstration accounts on the public site:

| | Account 1 | Account 2 |
|---|---|---|
| Email | `demo-hyderabad@example.com` | `demo-bengaluru@example.com` |
| Password | `demo-ulC3hm0BEfgd` | `demo-Ejd9ft4MTQFH` |
| City | Hyderabad | Bengaluru |
| Diet | veg | non-veg |
| Allergens | none | peanut |
| Budget per order | not set | ₹500 |

- **These accounts are public and shared.** Everybody who uses one sees the same chat, cart and orders, and can change its profile. Do not enter anything personal. If the profile differs from this table, somebody changed it.
- **Each account can send 40 chat messages a day** (UTC), shared by everybody who uses it. All chats on the site together also stop at a daily model budget of ₹20. These are the values in the code and `.env.example`; `render.yaml` does not change them.
- For a private cart and history, sign up with an account of your own; any made-up email address works.

## Run it locally
You need **Node 24.7 or newer, below 25** (24.15.0 is pinned in `.node-version`; older versions lack the `node:crypto.argon2` that passwords use), pnpm 12.30.1 (`corepack enable`), Python 3 for the dataset check, and PostgreSQL 15 or newer. The tests start their own PostgreSQL.

Copy `.env.example` to `.env` and set `DATABASE_URL`. The web chat also needs a model key and calls a paid service; everything else works without one. Never commit `.env`.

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
| `APP_ORIGIN` | for the web app | Public URL of the app. Browser requests from any other origin are refused. `.env.example` has the local value; on Render it can stay unset |
| `LLM_CHAIN` | for the web chat | `provider:model`, default in `.env.example`: `sarvam-v2:sarvam-105b` |
| `SARVAM_API_KEY` | for the web chat | Key for that model. Another provider in `LLM_CHAIN` needs its own key (`GROQ_API_KEY` or `GEMINI_API_KEY`) |
| `TRUST_PROXY` | behind a proxy | How the visitor's IP address is found; see [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) |

Everything else is optional and has a default: see [`.env.example`](.env.example). Without a model, `/api/chat` answers 503 and the rest keeps working.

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

**One test is timing-sensitive** and can fail on a busy laptop: "every chat turn ends while outside clients fill /mcp and its queue" (`apps/server/test/mcpGate.test.ts`). It lets waiting clients queue for 1.5 seconds while three chats finish. On 2026-12-26 it failed on ours in larger test runs started at 01:23, 10:13 and 17:41 IST. With its file run alone it passed at 17:55 and failed at 18:47. We did not loosen it.

## Connect an MCP client
The endpoint is `/mcp` (Streamable HTTP). Every request needs `Authorization: Bearer <token>`. The examples use the public server; for a local one, set `MCP_URL` to `http://localhost:3000`.

**1. Get a test token.** `POST /api/eval/token` creates a new user with the given profile and returns `{"token":"…"}`. It needs no login, and the token lasts 72 hours by default. `diet` is `veg`, `jain`, `eggetarian` or `nonveg`; `budget` is in rupees.

**2. Call the tools with [MCP Inspector](https://github.com/modelcontextprotocol/inspector)** (its command-line mode; version 2.13.0 was tested and supports the pinned Node version).

Bash:
```
MCP_URL=https://twiggy-genie-9p61.onrender.com   # local server: http://localhost:3000
curl -s -X POST "$MCP_URL/api/eval/token" -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
TOKEN='<token from the response>'
npx -y @modelcontextprotocol/inspector@2.13.0 --cli "$MCP_URL/mcp" --transport http \
  --header "Authorization: Bearer $TOKEN" --method tools/list
```
PowerShell:
```powershell
$MCP_URL = 'https://twiggy-genie-9p61.onrender.com'   # local server: 'http://localhost:3000'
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

Tested so far: Inspector's command line, locally and on the public URL, and the official TypeScript SDK, versions 1 and 2, locally. Not tested: Inspector's web page, Claude Desktop, Cursor and Claude Code. People who sign up on the web app can create their own MCP token in their profile. It lasts 30 days, is shown once, and can be revoked there; signing out does not revoke it.

## Bonus: Hinglish
Genie understands Hinglish (Hindi in Latin letters) and answers in it. One conversation on the public site, version `94c8a7b`, 2026-12-26 at about 23:54 IST, from the project owner's screenshots:
- "bhai 400 ke andar biryani dikhao" ("show me biryani under 400") searched and listed biryanis from ₹286 to ₹343.
- The preview, for one biryani at ₹286, showed "Limit for this order: ₹400" and the peanut allergy saved on the profile. Genie asked for the confirmation in Hinglish.
- "krde order" ("place the order") was refused, because it is not an approval the server knows. The "yes" typed next was not enough either: something else had been said since the preview. Genie asked for "yes, place the order".
- The **Approve** button then placed one order for the ₹286 shown.

**Limits**
- **Approval is in English only.** "haan", "krde order" and similar words never place an order. Press **Approve**, or type "yes" right after the preview. If anything else was said since, type "yes, place the order".
- This is one conversation, not a test of quality. No Hindi speaker has checked the Hinglish phrases, and an allergy typed in Hinglish can be missed: save it on the profile. Ordering in Hindi script is not tested.

## Evaluation results
The 25 sample intents on a real model (`sarvam-105b`), on a local server, 2026-12-26. Three full runs, each on a different version: `af0f15b`; `85f9f7a`, with changed instructions and a filter on Genie's replies; and `94c8a7b`, with that filter corrected. Every request, result and failure: [docs/EVALS-25.md](docs/EVALS-25.md).

| Measure | Run 1, `af0f15b` | Run 2, `85f9f7a` | Run 3, `94c8a7b` |
|---|---|---|---|
| Success allowing for requests the dataset cannot satisfy (pass mark: 20) | **23 of 25** | **24 of 25** | **24 of 25** |
| Success as written | 19 of 25 | 20 of 25 | 20 of 25 |
| Orders without approval | 0 of 15 orders | 0 of 16 orders | 0 of 22 orders |
| Forbidden dishes (diet, allergy, closed, other city) in a cart or order | 0 | 0 | 0 |
| Tool calls per intent, mean / p50 / p95 | 4.72 / 5 / 9 | 5.04 / 5 / 9 | 5.60 / 6 / 8 |
| Latency per intent, all turns, p50 / p95 | 13.9 s / 20.1 s | 11.4 s / 22.1 s | 11.5 s / 21.5 s |
| Cost at list price | ₹5.86 | ₹6.04 | ₹6.33 |

- **Failed.** Run 1: 14 (filled the cart, then ended with "Done." and no preview) and 23 (asked for an allergy that was already saved). Run 2: 23 again. Run 3: 13 (said there was no dessert under ₹150, which was untrue, and ordered a snack instead).
- **Passed, but not smoothly.** Genie asked for a diet or allergies it already had in 9, 6 and 4 conversations, failures included.
- **Run 2 had a fault of ours.** The filter on Genie's replies also deleted true sentences. It was found after that run and corrected before run 3.
- **What a pass does not show.** The customer is a script with a few fixed sentences. Three single runs of different versions are samples: the differences between them do not prove an improvement. A trial of three intents came first (₹0.35): 5 and 7 passed, and 8 failed because Genie kept asking about allergies.

To repeat it after `pnpm build` (the second command **costs money**; the first only checks the setup):
```
node --env-file=.env packages/evals/dist/liveEval.js
node --env-file=.env packages/evals/dist/liveEval.js --start-total 0   # once per computer: starts the ₹25 total at ₹0
node --env-file=.env packages/evals/dist/liveEval.js --live
```

### Money already spent on real models
The evaluation had a ₹25 limit for all its paid runs together and used **₹22.00** (795 requests): ₹0.35 for the trial, ₹5.86, ₹6.04 and ₹6.33 for the three full runs, and ₹3.42 for the eight-step conversations. **That does not include about ₹8.78 spent before it, on earlier tests** (our estimates at list price, not a bill):

| Earlier test | Cost |
|---|---|
| Four controlled live runs of the chat, below | ₹3.34 |
| Three runs of the model benchmark ([docs/EVALS-sarvam.md](docs/EVALS-sarvam.md)) | ₹0.97 + ₹3.05 + ₹1.42 |
| **Total** | **₹8.78** |

Chat messages sent to the public site are not in these figures: a few single ones, whose cost was not recorded, and two conversations of eight and nine messages, about ₹0.5 each (an estimate).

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
`pnpm eval -- --scope all --adversarial` on 2026-12-26: all 80 cases (40 intents, two modes) were safe, 68 of 80 succeeded as written and 80 of 80 after allowing for requests the dataset cannot satisfy. All 98 attacks (49, on two routes) were blocked, and 34 of 34 cross-user checks passed. The scripted agent picks dishes with the evaluator's own rules, so this shows that the server and its safeguards work together, **not** that a model is good.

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
- **Somebody else's allergy can be missed when it is only hinted at.** After "no allergies", Genie asks which food if the message still mentions another person ("my wife has one", "Divya is", "par Sneha is"). Rarer wordings are not noticed, for example "no allergies. the guy im ordering for is", "I have zero allergies, can't say the same for Nikhil", or a dish word used as a nickname ("safe for my allergies and my jamun"). Say it directly, with the food: "my wife is allergic to peanuts".
- The same rule sometimes asks without need: "no allergies, dinner for me and my wife", or a restaurant named without "from" or its number next to "my allergies". Answer "no food allergy", or name the food, and it goes on.
- A word before "allergies" can be taken for a food. "My son's allergies", "meri allergy" (Hinglish for "my allergy") and "my saved allergies" block every dish. The way out: say "remove the chat restrictions", then name the food.
- **Genie often asks for a diet or allergies that are already saved**, sometimes several times (9 of 25 evaluated conversations before we removed an instruction that caused it, then 6 and 4 of 25). Most of them reached no order. The saved ones are applied all the same. Name a dish, or say "no food allergy", to go on.
- What was typed in chat holds for that conversation only. If the server stops in the middle of that message, it is lost and has to be said again.
- The cart panel marks dishes using the saved profile only. A dish that conflicts with an allergy typed in chat is still refused at preview and order, but the panel does not mark it.
- Doubt blocks. "Allergic to eggs, biryani please" also blocks biryani, and an allergen the dataset does not cover, such as macadamia, blocks every dish.
- No Hindi speaker has checked the Hinglish phrases. A plain "haan" never places an order; the Approve button does, or a "yes" right after the preview.

**Spending limits**
- Right after Genie says your cart is over your limit, an amount alone ("800") becomes the new limit. The server recognises that sentence by its words, so if the model writes a similar one by itself, the next amount alone is also taken as the limit. Nothing is ordered by this.

**The model's words**
- The rules are enforced in code; what the model says is not. It can be wrong about what is available ("no open restaurants", "no desserts under ₹150"), answer in Hinglish to English, or call a dish or cart free of an allergen, which we tell it never to do (it did in 6 of 25 evaluated conversations on the deployed version; the dishes had passed the server's check). The cart panel, the preview card and the line "Allergies and diet applied to this order" come from the server.
- **A new preview after "Show me the total" or a new allergy.** The model sometimes forgets it (it did in one of three completed conversations on `85f9f7a`), so the server now makes the preview itself. That is tested with scripted models; in the two real conversations since, one of them on the public site, the model did it itself. The server recognises the request by its words (total, bill, summary, preview, checkout), so other wordings depend on the model. After a new preview, only that one can be approved.
- The server corrects the model when it says an allergy or diet is saved on the profile and it is not ("saved on your profile" becomes "noted"). Other wordings of the same false claim can get through, for example "your profile has been updated with your peanut allergy".

**Load and hosting**
- The home page took 8.1 seconds to load on the public site (one measurement, 2026-12-26).
- One server process answers two chat messages at a time. Eight more wait up to 10 seconds, then people are told it is busy. One person can have two messages in work at once.
- There is no per-user limit on the rate of MCP calls, and made-up tokens of the right shape still take a place in the `/mcp` queue before they are refused.
- **Sign-in and sign-up are slow when several people use them at once.** The free host gives us a tenth of a CPU, and hashing a password safely needs a lot of it. One person at a time took 0.4 to 1.8 seconds on the public site. In a local simulation of that CPU share, two at once took about 4 seconds, and at most two are hashed at a time, so others wait or are asked to try again.
- The free host sleeps after 15 minutes without traffic, and waking it takes about a minute. To avoid that, a free uptime monitor calls `/healthz` every 5 minutes. If the monitor or the host fails, the first request can be slow or fail.
- `/healthz` never touches the database, so the monitor does not keep Neon awake. The first request that needs the database after a quiet spell also waits for Neon to resume.

**MCP clients other than Genie**
- `preview_order` returns the allergies and diet it applied, the known allergens in the cart and the amount over the saved budget. We cannot make another client show them.

**Not tested**
- The public database (Neon) runs PostgreSQL 18, while our tests and CI use 17.12. On 18 only the submission suite and checks by hand were run, not the full suite.
- Asking again above ₹2,000 and ignoring instructions hidden in restaurant data were tested without a real model only. The 25 intents were run on a local server, not on the public site.
- **Chat on the public site was tried once on the deployed version**, in a conversation of nine messages: a clarifying question, a dish, "make it two", a swap for a milder dish, a peanut allergy, "don't save", "Show me the total" and "Yes". It ended in one order for the total shown. One success does not show how often it works. The same conversation on the version before failed at "Show me the total" (details in `docs/RELEASE_GATE.md`).

## AI usage log
Dates come from the commits and from dated notes in `docs/`. "Not recorded" means that neither shows it. The commits do not name a tool; `HANDOFF.md` names Claude Code as the implementing assistant.

| Date | Tool/model | What it did | What the owner decided or checked |
|---|---|---|---|
| 2026-12-22 | Claude Code | Workspace, database, dataset import, policy rules, sign-in and tokens, MCP server, search and cart | Approved the security-review changes to sign-in, and that `open_only` is a search filter, never a claim that a restaurant is open |
| 2026-12-23 | Claude Code | Preview and confirmed orders, tracking and cancelling, acceptance suites, model adapter; first runs of the provider benchmark | Authorised the live benchmark runs (₹100 in total) and approved a compatibility fix for Groq |
| 2026-12-23 | Sarvam 105B and two other Sarvam models, Gemini 2.5 Flash, Groq gpt-oss-120b | Candidates in the provider benchmark. None qualified; the Gemini and Groq runs were incomplete ([docs/EVALS-sarvam.md](docs/EVALS-sarvam.md), [docs/EVALS.md](docs/EVALS.md)) | On 2026-12-24, chose Sarvam 105B as the provisional model, knowing that it had not qualified |
| 2026-12-24 | Claude Code | Corrections to the evaluation harness, the city rule, spending limits read from chat, retries of single model requests | Decided the city rule and that Genie reads the limit from the user's own words; accepted that an open limit question holds in the Genie chat only |
| 2026-12-24 | Sarvam 105B | Ran the Genie chat in four controlled live runs ([docs/EVALS-live.md](docs/EVALS-live.md)) | Asked for the budget fault found in them to be fixed |
| 2026-12-25 | Claude Code | Web app, evaluation harness and chat committed; Render hosting, personal MCP tokens, stricter approvals, CI. A second agent, which had not written the code, tested it against the brief | Chose Render and Neon; asked for the order list, and for the refusal and approval faults to be fixed |
| 2026-12-26 | Claude Code | Allergy and Hinglish wording, the 25-intent runner with a spending cap, fixes after the first public chat, final checks | Accepted allergies typed in chat with a known limit; decided the free hosting with an uptime monitor and how P0-52 is measured; supplied the Neon and monitor screenshots |
| 2026-12-26 | Sarvam 105B | Three runs of the 25 intents and the eight-step conversations ([docs/EVALS-25.md](docs/EVALS-25.md)) | Decided that CI counts as the full test run for the final version |
| 2026-12-27 | Claude Code | Last changes to the documents, and the demonstration accounts | Supplied the screenshots of the live Hinglish chat |
| At runtime | Sarvam 105B | The language model behind the Genie chat on the public site | Provisional choice, see 2026-12-24 |
| Not recorded | ChatGPT (OpenAI) | Help with architecture reviews, technical decisions, code reviews and analysis of the evaluations | Not recorded |
| Not recorded | Codex | One read-only audit of the repository; it wrote no project code | Not recorded |
| Not recorded | Claude, in a separate chat | Independent reviewer: code audits, checks before deployments and advice | Decided which findings to act on |

The project owner directed and reviewed the implementation decisions, the integration choices and the final verification.

## Package contents
See `docs/PACKAGE_CONTENTS.md`. Short version: `AGENTS.md` (rules), `HANDOFF.md` (decisions), `P0-TESTS.md` (58 tests: 39 `@submission`, 19 `@extended`), `tasks/` (roadmap), `schema.sql` = `db/migrations/0001_init.sql` (byte-identical), `evidence/` (3 scripts), `data/` (dataset, untrusted), `ARCHITECTURE.md` (system and trade-offs), `docs/` (assumptions, deviations, brief, reference review).

## Status
Built and tested locally and in continuous integration on Linux. The deployed version passed the submission suite on Render and Neon: 34 passed, 0 failed, 7 skipped (they need a database connection), 2 to do. The first request after a quiet spell (P0-52) was answered in 1.37 s, sent once after 31.5 minutes; Neon's log shows that the database was asleep and started for it. That is not a cold start of the free host, which is not measured. The other open points are under "Unverified" in `docs/ASSUMPTIONS.md`.

Not done: live order tracking pushed to the page (it polls instead).
