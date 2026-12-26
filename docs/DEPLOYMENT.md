# Deployment: Render + Neon

One Node process serves the API, `/mcp` and the web app. PostgreSQL is hosted by Neon. The service is described in [`render.yaml`](../render.yaml).

**Status (2026-12-26): `94c8a7b` runs at https://twiggy-genie-9p61.onrender.com; results are in [`RELEASE_GATE.md`](RELEASE_GATE.md). Neon runs PostgreSQL 18; the tests and CI use 17.12 (U2 in [`ASSUMPTIONS.md`](ASSUMPTIONS.md)).** Before that, the build and start commands were run on a clean Linux machine (Ubuntu, WSL) with PostgreSQL 17, and the acceptance suites passed against that process. A cold start of the free service has not been measured; step 7 measures something else.

## What the host needs
| Item | Value |
|---|---|
| Node | **24.15.0**, from `.node-version`. Supported range: `>=24.7.0 <25` (passwords use `node:crypto.argon2`, added in 24.7). Do not set `NODE_VERSION` on Render: it overrides the file, and Render's own default is a newer, untested major version |
| Build | `corepack enable && pnpm install --frozen-lockfile --prod=false && pnpm build` |
| Start | `node apps/server/dist/main.js` (locally: `pnpm start`, which also reads `.env`) |
| Health check | `GET /healthz` returns `{"ok":true}`. It never touches the database, so it does not show that `DATABASE_URL` is right; step 5 does |
| Port and address | `PORT`, set by Render (10000 unless changed there). The server listens on `0.0.0.0`, the address Render requires. The log line `listening` shows both |

The server refuses to start if Argon2 does not work or if a setting is invalid.

## Environment variables
| Name | Needed | Value on Render |
|---|---|---|
| `DATABASE_URL` | yes, secret | Neon **pooled** connection string (the host contains `-pooler`) |
| `SARVAM_API_KEY` | for the web chat, secret | Without it `/api/chat` answers 503; `/mcp` and everything else work |
| `LLM_CHAIN` | for the web chat | `sarvam-v2:sarvam-105b`, entered by hand. Without it `/api/chat` answers 503 |
| `LLM_MAX_OUTPUT_TOKENS` | no | `4096` (in the blueprint) |
| `DB_DRIVER` | no | `pg` (in the blueprint) |
| `TRUST_PROXY` | yes | `cloudflare` (in the blueprint; check it in step 5) |
| `HASH_MAX_INFLIGHT` | no | `2`, because the free plan has a small CPU share (in the blueprint) |
| `APP_ORIGIN` | only with a custom domain | Default: `RENDER_EXTERNAL_URL`, which Render sets. Browser requests from any other origin are refused |

**If a deploy ends with "Port scan timeout reached, no open ports detected"** (seen on 2026-12-26 with `50850f1`): Render keeps the previous version running. Look for the `listening` line and compare its time with the time of the error. No such line: the server did not start, and the lines before say why. A line with another port than Render expects: correct `PORT`. The cause of the 2026-12-26 failure is not established: that version logged port 10000, and without a fixed address Node listens on all addresses where it can. `0.0.0.0` is now set in the code to rule the address out.

Every other setting has a default; see [`.env.example`](../.env.example). Set secrets only in the Render dashboard, never in a file that Git tracks.

## Steps
1. **Neon.** Create a free project in the Singapore region (the same region as the service). Copy two connection strings: direct, and pooled.
2. **Create and fill the database** from your computer, with the **direct** string (Render's free plan has no pre-deploy command and no shell). In PowerShell:
   ```powershell
   $env:DATABASE_URL = '<direct Neon string>'
   pnpm install --frozen-lockfile
   pnpm db:migrate   # migrate: applied [0001_init.sql] skipped []
   pnpm db:seed      # "status":"imported","restaurants":120,"dishes":3000,"closedRestaurants":9
   Remove-Item Env:DATABASE_URL
   ```
   Both commands are safe to repeat: the second run reports `skipped` and `unchanged`. A migration file that was edited after it was applied is refused.
3. **Push `main`** to GitHub.
4. **Render.** New > Blueprint > choose the repository. Enter `DATABASE_URL` (pooled) when asked, and `SARVAM_API_KEY` and `LLM_CHAIN` only if the paid web chat should be on. Then set **Auto Sync** to **No** in the Blueprint's settings: a sync overwrites dashboard changes that conflict with `render.yaml`. To turn chat on or off later, add or delete both variables on the service and deploy; the log says `LLM_CHAIN not usable` when chat is off. Later deploys are manual (`autoDeployTrigger: off`): Manual Deploy > Deploy latest commit.
5. **Check it.**
   ```powershell
   $u = 'https://<service>.onrender.com'
   Invoke-RestMethod "$u/healthz"
   Invoke-RestMethod "$u/api/eval/token" -Method Post -ContentType application/json -Body '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
   $env:BASE_URL = $u; pnpm test:submission; Remove-Item Env:BASE_URL
   ```
   - Then open the URL, sign up, and place one order. A chat message calls the paid model.
   - Check `TRUST_PROXY`: sign up from two networks (home and mobile data, say). The `rate_limits` table should gain two new keys (they are hashed). One key with two hits means the header is missing and all visitors share one counter; use `hops:N` instead (A36).
   - Without `DATABASE_URL` the suite skips its database rows. With it, those rows briefly change a price and an open flag, so run them only before anyone uses the service.
6. **Uptime monitor (required on the free plan; owner, 2026-12-26).** Point a free external monitor at `https://<service>.onrender.com/healthz`, every **5 minutes**. GET and HEAD both work; expect 200. Monitor nothing else: any other address may reach the database. `/healthz` is answered before every other handler and uses no database (tests: `hardening.test.ts`, `outage.test.ts`; also checked on the built server, 100 requests, 0 database calls), so it keeps Render awake and lets Neon sleep.
7. **First request after a quiet spell (P0-52), once, after the final deployment.** This measures **Neon asleep and Render awake**. It is not a cold start of the free service, and must not be reported as one.
   - Leave the monitor running. Close every open page of the site, and send no request except the monitor's for 31 minutes. Do not open Neon's SQL editor or table view: a query wakes the database.
   - Then time the first `POST /api/eval/token`, once. Target: 200 in under 10 s.
   - Record in `docs/RELEASE_GATE.md`: the commit; the monitor's name, address, method and interval; its checks during the 31 minutes, with times and results; when the last API request and the measured one were sent; the status and the time taken; and whether Neon showed the compute as suspended just before.
   - If the monitor missed a check for 15 minutes or more, or anything else sent a request, the measurement does not count: say so.

## Limits of the free plans
- Render stops a free service after 15 minutes without traffic, and waking it takes about a minute. That is why step 6 is needed. Render may also restart it at any time, and the next request then waits.
- **Sign-in and sign-up are slow when several people use them at once.** Each password hash needs a large part of the 0.1 CPU. In a local simulation of that share, two at once took 4.1 s (median; 4.9 s worst). `HASH_MAX_INFLIGHT=2` lets two run and the rest wait; when too many wait, people get 429 and can try again. We accept this and stay on the free plan (owner, 2026-12-26).
- The plan gives 750 instance hours per month per workspace, enough for one service that never sleeps (744 hours). A second free service would use up the allowance.
- Memory is 512 MB. The server peaked at 357 MB during the acceptance suites on Linux (a 12-core machine; Render's free plan has 0.1 CPU, so everything, sign-in most of all, will be slower).
- Nothing is stored on disk, so a restart loses no data. A chat turn that is running when the service stops is lost; an order is either fully placed or not placed at all.
- Neon suspends a database after about 5 minutes without queries. The first query after that waits for it to resume (the connection timeout is 10 s). Never use a query to keep it awake.
- Run one instance. A second one would double the database connections and the number of chat turns at once.

## Going back
Use Rollback on an earlier deploy in the Render dashboard. There is only one migration, so the code can go back without a database change.
