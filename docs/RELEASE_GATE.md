# Release gate

Release is blocked until every M row says **Verified**. Only the integration lead edits this file, and only after rerunning the evidence.

**Status words.** *Built, not verified*: code and its own tests exist. *Accepted locally*: a second agent that did not write the code tested it against the brief. *Verified*: also confirmed on the public URL.

## Requirements
| | Requirement | Status | Open tasks |
|---|---|---|---|
| M1 | Auth and profile | Incomplete | T18 |
| M2 | Commerce API | Incomplete | T12, T19 |
| M3 | MCP server | Incomplete | T3, T11, T20 |
| M4 | Genie agent | Incomplete | T2, T13, T17 |
| M5 | Guardrails | Incomplete | T3, T4, T5, T6 |
| M6 | Evals | Incomplete | T7, T9 |

## Tasks
| Task | Status | Commit | Evidence |
|---|---|---|---|
| T1 First deployment | Deployed, interim | `6d0f1d2` | https://twiggy-genie-9p61.onrender.com, see "Public check" below. Cold start (P0-52) not measured |
| T2 Exact, single-turn consent | Accepted locally | `ecec779`, `b78f202`, `d8f639a` | `acceptance/consent.test.ts` (49 tests), first rejected with three defects; `approvalTurn.test.ts` |
| T3 Complete tool output, allergens per dish | Accepted locally | `9021b2d` | `acceptance/ordersAndOutput.test.ts` |
| T4 Allergy words | Accepted locally | `0df4466` | `acceptance/accountsAndTokens.test.ts`, `ontology.test.ts`; some spellings written apart ("soy bean") still block every dish, being added; the seed hash is unchanged, so no reseed |
| T5 Allergies and diet stated in chat | Fixed after rejection, to be re-tested | `b721071`, `8cbc87c` | First independent test rejected it: about 30 missed wordings and a slow input. All now pass in `acceptance/chatRestrictions.test.ts`; one minor over-block stays an expected failure |
| T6 Budget phrases | Fixed after rejection, to be re-tested | `cb54ca7`, `8cbc87c` | "under rupees 500" was ignored; fixed. The card now says how much an order is over the saved budget |
| T11 Personal MCP tokens | Accepted locally | `8dfb288`, `52cecf2`, `cef0615` | `acceptance/accountsAndTokens.test.ts`; both fixes passed their re-test. Owner decision 2026-12-25: the unanswered spending-limit question stays in Genie chat; saved budget, allergies, diet and high value are tested for personal tokens. The token page says so |
| T7 Real-model evaluation runner | Fixed after rejection, not run on a model | `f4a63bc`, `af797b6` | The independent test found that a damaged or removed spend file lifted the ₹25 cap; now it refuses. `liveEvalAcceptance.test.ts`. No paid call was made |
| T10 `qty` and `restaurant_id` on `add_to_cart` | Built, not verified | see `git log` | `cart.test.ts` |
| T12 Load gate, chat queue and city-only search | Built, not verified | `99aeeb1`, `8cbc87c` | `mcpGate.test.ts`, 1,120 searches equal to the old code; A91 for the load run, A93 for the chat queue (`genie.test.ts`) |
| T13 Safe retries | Accepted locally | `b8c9655`, `f435fa0` | `acceptance/chatRetry.test.ts`, which also pins the known limits; `genieRetry.test.ts` |
| T14 Outage answers and request logs | Built, not verified | `18bd84e` | `outage.test.ts`; A94 |
| T15 Continuous integration and response headers | CI green on `6d0f1d2`; headers built, not verified | `396d5ec`, `2cd6a1f` | Run 51805025440: static, tests, acceptance and scripted-eval all passed. Headers: `web.test.ts` |
| T17 `spice_max` and the swap | Built, not verified | see `git log` | `catalog.test.ts`, `genie.test.ts` with a scripted model; a real model was not tried |
| T18 Supported city at signup | Accepted locally | `9429c60` | `acceptance/accountsAndTokens.test.ts` |
| T19 Read-only restaurant routes | Built, not verified | see `git log` | `restaurants.test.ts`: 30 searches and 10 menus equal to the MCP tools |
| T20 Expired confirmation ids | Accepted locally | `7ee79af`, `729389f` | `acceptance/ordersAndOutput.test.ts`: first use held past expiry by a cart, user, dish or restaurant lock, 20 parallel placements, replay before and after expiry |

## Last full local run
2026-12-25, commit `11202fb`, Windows, no keys. Full suite: 2,282 passed, 14 expected failures (open defects and one open decision), **1 failed**: the 250 ms hashing test (479 ms, F1). Submission: 41 passed, 2 todo. Extended: 14 passed, 1 todo. Static checks passed. Scripted evaluation (not a model): 80 of 80 intents feasibility-adjusted, 68 of 80 literal, 98 of 98 attacks blocked. None of this was run on a public URL.

## Public check
2026-12-25, commit `6d0f1d2`, Render free plan and Neon. An interim version, so no M row changes.
- `pnpm test:submission`, one run: 34 passed, 0 failed, 7 skipped (they need a database connection), 2 todo.
- Eval token on `/mcp`: search, add, preview, place and track worked; placing again returned the same order as a replay.
- MCP Inspector 2.13.0, command-line mode: connected, listed the 8 tools and called `view_cart`. Its browser interface was not tested.
- Sign-up 1.8, 0.5 and 0.5 s; sign-in 0.8, 0.5 and 0.5 s, one person at a time on a warm server. Wrong password and unknown email gave the same 401.
- **Chat answered 200 from a real model where a 503 was expected**: a model key is set on Render. Two short paid messages were sent before this was known. The owner then deleted both variables, but two single approved checks (21:20 and 21:24 IST) still got real answers and the page still had the build time of 20:58 IST. Open.
- Signed-out home page: one console error, a 401 from `POST /api/auth/csrf`. Expected: the page asks whether a session exists.

## Findings
| Id | Severity | Finding | Status |
|---|---|---|---|
| F1 | Medium | `crypto.argon2` in Node 24.15 blocks the main thread for about half of each password hash (bare probe, no framework: Windows 87 to 148 ms per call, Linux 33 to 60 ms on the same laptop). The comment in `auth/hasher.ts` that hashing never blocks the event loop is wrong. It is why the 250 ms test in `crypto.test.ts` fails on Windows. The limit stays. **Mandatory before the freeze (owner, 2026-12-25).** | Accepted locally: `659c719`, `acceptance/passwordWorker.test.ts` (seven worker faults). Longest main-thread stall, median of 5, Linux under WSL with a CPU quota, old code then worker: 1 CPU 176 to 1 ms (1 hash), 390 to 43 ms (2); 0.5 CPU 63 to 27, 348 to 68; 0.1 CPU 400 to 80, 1,596 to 95 (worst 195). Two hashes at 0.1 CPU take about 4 s. Not measured on Render |
| F2 | Medium | "constructor" and "__proto__" as a diet or an allergen give a 500 at signup, profile and `/api/eval/token` | Accepted locally: `0df4466` |
| F3 | Low | A token sent as the `request_id` of `add_to_cart` is stored in the clear in `cart_requests.request_id`. It is in neither `tool_audit` nor the logs | Accepted locally: `6ef2e54` |
| F4 | Low | A signup that fails because hashing is busy still uses one of that address's signups (default 20 an hour) | Fixed: `b848ea4` |
| F5 | Low | A token sent as the `reason` of `cancel_order` is stored in the clear in `audit_log` | Fixed: `1df029f` |
