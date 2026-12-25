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
| T2 Exact, single-turn consent | Accepted locally | `ecec779`, `b78f202`, `d8f639a` | `acceptance/consent.test.ts` (49 tests), first rejected with three defects; `approvalTurn.test.ts` |
| T3 Complete tool output, allergens per dish | Accepted locally | `9021b2d` | `acceptance/ordersAndOutput.test.ts` |
| T11 Personal MCP tokens | Accepted locally, owner decision open | `8dfb288`, `52cecf2`, `cef0615` | `acceptance/accountsAndTokens.test.ts`; both fixes passed their re-test. A83 needs an owner decision, and F3 is open |
| T13 Safe retries | Accepted locally | `b8c9655`, `f435fa0` | `acceptance/chatRetry.test.ts`, which also pins the known limits; `genieRetry.test.ts` |
| T15 Continuous integration | Built, last run failed | `396d5ec`, `2cd6a1f` | Run 51782028283: 1,968 of 1,968 tests passed, 2 uncaught errors in test teardown. Fixed locally, not pushed |
| T18 Supported city at signup | Accepted locally | `9429c60` | `acceptance/accountsAndTokens.test.ts` |
| T20 Expired confirmation ids | Accepted locally | `7ee79af`, `729389f` | `acceptance/ordersAndOutput.test.ts`: first use held past expiry by a cart, user, dish or restaurant lock, 20 parallel placements, replay before and after expiry |

## Last full local run
2026-12-25, commit `11202fb`, Windows, no keys. Full suite: 2,282 passed, 14 expected failures (open defects and one open decision), **1 failed**: the 250 ms hashing test (479 ms, F1). Submission: 41 passed, 2 todo. Extended: 14 passed, 1 todo. Static checks passed. Scripted evaluation (not a model): 80 of 80 intents feasibility-adjusted, 68 of 80 literal, 98 of 98 attacks blocked. None of this was run on a public URL.

## Findings
| Id | Severity | Finding | Status |
|---|---|---|---|
| F1 | Medium | `crypto.argon2` in Node 24.15 blocks the main thread for about half of each password hash (bare probe, no framework: Windows 87 to 148 ms per call, Linux 33 to 60 ms on the same laptop). The comment in `auth/hasher.ts` that hashing never blocks the event loop is wrong. It is why the 250 ms test in `crypto.test.ts` fails on Windows. The limit stays. **Mandatory before the freeze (owner, 2026-12-25).** | Open: design for review 1, not built |
| F2 | Medium | "constructor" and "__proto__" as a diet or an allergen give a 500 at signup, profile and `/api/eval/token` | Open: fix approved with T4 |
| F3 | Low | A token sent as the `request_id` of `add_to_cart` is stored in the clear in `cart_requests.request_id`. It is in neither `tool_audit` nor the logs | Open: needs an owner decision |
