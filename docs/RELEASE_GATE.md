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
| T1 First deployment | Deployed, interim | `6d0f1d2` | https://twiggy-genie-9p61.onrender.com, see "Public check" below. The service stays on the free plan with an uptime monitor on `/healthz` every 5 minutes (owner, 2026-12-26). A cold start of the free service is not measured; another check saw over a minute and 502 errors. P0-52 is open: see "P0-52" below |
| T2 Exact, single-turn consent | Accepted locally | `ecec779`, `b78f202`, `d8f639a` | `acceptance/consent.test.ts` (49 tests), first rejected with three defects; `approvalTurn.test.ts` |
| T3 Complete tool output, allergens per dish | Accepted locally | `9021b2d` | `acceptance/ordersAndOutput.test.ts` |
| T4 Allergy words | Accepted locally | `0df4466` | `acceptance/accountsAndTokens.test.ts`, `ontology.test.ts`; some spellings written apart ("soy bean") still block every dish, being added; the seed hash is unchanged, so no reseed |
| T5 Allergies and diet stated in chat | **Accepted with a known limit** (owner, 2026-12-26), not passed | `cf64ea0`, `5b37968`, `80b9936`, `3c90a18`, `6636caa`, `5d4d51b` | Free text cannot be read without misses by word patterns. Seven independent rounds, each with new sentences, and every one found misses. Round 1: about 30 statements missed. Round 2: 8 statements and 6 answers missed. Statements read in rounds 3 to 7: 44 of 45, 71 of 86, 98 of 110, 93 of 100, 94 of 100; answers 14 of 15, 22 of 23, 25 of 26, 23 of 25, 25 of 25. All misses found are fixed and kept as tests; 9 sentences that block too much are expected failures. Conditions of the acceptance: every preview states the allergies and diet applied and the known allergens in the cart, in the server's words, on the card and in the reply; a line by the chat box; an allergy without a food blocks preview, typed yes and Approve until answered (A97); nine more wordings. Independent tests of these conditions (`acceptance/previewSafety.test.ts`, 32): the first run failed 5 and rejected two things, both fixed: an answer such as "peanuts mostly, and eggs" lost the peanuts, and a preview failed when only the limit was above the saved budget. Then 32 of 32, with one wrong budget in the test corrected. Still missed out of its 18 new paraphrases, and left as the known limit: "anything with milk is out for me", "not even a trace of peanut", "peanuts not even traces", "I have gone off dairy completely". The question itself was then found to trap people in the paid trial ("anything that fits my diet and allergies is fine", asked again and again); its new rules are A100. Independent test (`acceptance/allergyQuestion.test.ts`, 140): the first round rejected them, because "I don't have any, Rahul does" counted as none and let an order through; the second found two more misses. All are fixed and kept as tests. 5 sentences in which "meri", "mere" or "son's" is taken for a food block every dish and are expected failures, each with and without saved allergies |
| T6 Budget phrases | Accepted locally | `cb54ca7`, `8cbc87c` | 15 new phrases read correctly by an independent test; the card shows the total and the amount over, one acceptance covers one order, the saved budget stays. Also clicked through in a browser |
| T11 Personal MCP tokens | Accepted locally | `8dfb288`, `52cecf2`, `cef0615` | `acceptance/accountsAndTokens.test.ts`; both fixes passed their re-test. Owner decision 2026-12-25: the unanswered spending-limit question stays in Genie chat; saved budget, allergies, diet and high value are tested for personal tokens. The token page says so |
| T7 Real-model evaluation runner | Spend cap accepted locally, not run on a model | `f4a63bc`, `af797b6`, `f3e377d`, `1fcf072` | `spendCap.test.ts`. ₹25 is one total over all directories, commits and restarts (A96); a missing, damaged or lowered record sends nothing; one paid run at a time, tested with two real processes. Every start prints what is spent and what is left. No paid call was made. **Before the first paid run: `--start-total`** |
| T10 `qty` and `restaurant_id` on `add_to_cart` | Accepted locally | `605baeb`, `f9dc51b` | `acceptance/stage2.test.ts`. It had broken safe retries (a dish could be added twice when the model spelled the default quantity differently); found by `genieRetry.test.ts` and fixed |
| T12 Load gate, chat queue and city-only search | Accepted locally | `99aeeb1`, `8cbc87c`, `f9dc51b` | 2 turns run, 8 wait 10 s, then 503; no slot is lost after errors (`acceptance/stage2.test.ts`). One person has at most 2 messages in work (A95). A chat full of long messages no longer holds up other requests (545 ms, now under 20 ms). A91, A93 |
| T13 Safe retries | Accepted locally | `b8c9655`, `f435fa0` | `acceptance/chatRetry.test.ts`, which also pins the known limits; `genieRetry.test.ts` |
| T14 Outage answers and request logs | Accepted locally | `18bd84e`, `f9dc51b` | 16 routes answer 503 `DB_BUSY` without a database; a connection lost around COMMIT gives one order (`acceptance/stage2.test.ts`). A94 |
| T15 Continuous integration and response headers | CI green on `da9f4ee`, headers included (run 51887880896, all four jobs) | `396d5ec`, `2cd6a1f`, `d18122e` | Run 51805025440: all jobs passed. Headers: `web.test.ts`; sign-up, chat, preview and approval on the built page gave no policy error (local, scripted model) |
| T17 `spice_max` and the swap | Accepted locally | `605baeb` | `acceptance/stage2.test.ts`. The swap was tested with a scripted model only |
| T18 Supported city at signup | Accepted locally | `9429c60` | `acceptance/accountsAndTokens.test.ts` |
| T16 Hinglish (bonus) | Accepted locally | `a3063c4`, `277f2c2` | `hinglish.test.ts`: refusals, limits, allergies and diets. No Hindi word places an order: `acceptance/consent.test.ts` says a plain "haan" must not; the owner confirmed it (2026-12-26). Not checked by a Hindi speaker |
| T19 Read-only restaurant routes | Accepted locally | `605baeb` | `acceptance/stage2.test.ts`: menus equal to the MCP tool, no hidden dish, identity, address and open-status keys refused |
| T20 Expired confirmation ids | Accepted locally | `7ee79af`, `729389f` | `acceptance/ordersAndOutput.test.ts`: first use held past expiry by a cart, user, dish or restaurant lock, 20 parallel placements, replay before and after expiry |

## Last full local run
2026-12-26 13:13 IST, Windows, no keys, on the four site fixes, the new allergy-question rules and the NUL fix, before they were committed. None of this ran on the public URL.
- Build, typecheck, lint, format, schema copy, DDL, dataset and dependency audit: passed.
- **Full suite: 4,571 passed, 1 failed, 20 expected failures** (T5: sentences that block too much, and one minor case). The failed one asked git whether the allergy reader was unchanged, which it no longer is. It now checks the behaviour instead (a misspelled dish in an allergy is read as typed) and passes; the full suite was not run again.
- Three older tests changed because a rule did (A100): a bare "no" answers the allergy question when nothing else was asked, and "the allergies saved in my profile" no longer asks when none are saved.
- Submission: 41 passed, 2 todo. Extended: 14 passed, 1 todo.
- Scripted evaluation (not a model): 80 of 80 intents feasibility-adjusted, 68 of 80 literal, 98 of 98 attacks blocked, 34 of 34 cross-user checks. The first 25 intents were also run with an agent that asks a question first: every customer sentence got through and 25 of 25 passed.
- The run before it, on `5d4d51b`: 4,254 passed, 2 failed, both time limits under load that pass alone.

## Public check
2026-12-25, commit `6d0f1d2`, Render free plan and Neon. An interim version, so no M row changes.
- `pnpm test:submission`, one run: 34 passed, 0 failed, 7 skipped (they need a database connection), 2 todo.
- Eval token on `/mcp`: search, add, preview, place and track worked; placing again returned the same order as a replay.
- MCP Inspector 2.13.0, command-line mode: connected, listed the 8 tools and called `view_cart`. Its browser interface was not tested.
- Sign-up 1.8, 0.5 and 0.5 s; sign-in 0.8, 0.5 and 0.5 s, one person at a time on a warm server. Wrong password and unknown email gave the same 401.
- **Chat answered 200 from a real model where a 503 was expected**: a model key is set on Render. Two short paid messages were sent before this was known. The owner then deleted both variables, but two single approved checks (21:20 and 21:24 IST) still got real answers and the page still had the build time of 20:58 IST. Open.
- Signed-out home page: one console error, a 401 from `POST /api/auth/csrf`. Expected: the page asks whether a session exists.

## P0-52: first request after a quiet spell
**Open.** Measured once, after the final deployment, with the monitor on: Neon asleep, Render awake. **Not a cold start of the free service.** Procedure: `DEPLOYMENT.md`, step 7.

| Item | Value |
|---|---|
| Commit deployed | |
| Monitor: name, address, method, interval | |
| Monitor checks in the 31 minutes: times (IST) and results | |
| Last API request before the wait (IST) | |
| Neon compute just before: suspended? | |
| `POST /api/eval/token` sent (IST), status, time taken | |

## Findings
| Id | Severity | Finding | Status |
|---|---|---|---|
| F1 | Medium | `crypto.argon2` in Node 24.15 blocks the main thread for about half of each password hash (bare probe, no framework: Windows 87 to 148 ms per call, Linux 33 to 60 ms on the same laptop). The comment in `auth/hasher.ts` that hashing never blocks the event loop is wrong. It is why the 250 ms test in `crypto.test.ts` fails on Windows. The limit stays. **Mandatory before the freeze (owner, 2026-12-25).** | Accepted locally: `659c719`, `acceptance/passwordWorker.test.ts` (seven worker faults). Longest main-thread stall, median of 5, Linux under WSL with a CPU quota, old code then worker: 1 CPU 176 to 1 ms (1 hash), 390 to 43 ms (2); 0.5 CPU 63 to 27, 348 to 68; 0.1 CPU 400 to 80, 1,596 to 95 (worst 195). Two hashes at 0.1 CPU take about 4 s. Not measured on Render |
| F2 | Medium | "constructor" and "__proto__" as a diet or an allergen give a 500 at signup, profile and `/api/eval/token` | Accepted locally: `0df4466` |
| F3 | Low | A token sent as the `request_id` of `add_to_cart` is stored in the clear in `cart_requests.request_id`. It is in neither `tool_audit` nor the logs | Accepted locally: `6ef2e54` |
| F4 | Low | A signup that fails because hashing is busy still uses one of that address's signups (default 20 an hour) | Fixed: `b848ea4` |
| F5 | Low | A token sent as the `reason` of `cancel_order` is stored in the clear in `audit_log` | Fixed: `1df029f` |
