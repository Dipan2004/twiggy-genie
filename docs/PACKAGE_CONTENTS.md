# PACKAGE CONTENTS

The repository holds the complete application and the planning documents it was built from. To run it, start with `README.md`.

## Application
| Path | Purpose |
|---|---|
| `apps/server/` | API, `/mcp`, the Genie chat, and the production entry point that also serves the web app |
| `apps/web/` | The React web app |
| `packages/core/` | Policy rules: diet, allergens, budget, delivery time, order status |
| `packages/db/` | Migrations, dataset import, connections and transactions |
| `packages/llm/` | Model provider adapter |
| `packages/evals/` | Evaluation harness, provider benchmark, controlled live runner |
| `tests/` | Acceptance suites over HTTP |
| `render.yaml`, `docs/DEPLOYMENT.md` | Hosting configuration and steps |
| `docs/EVALS*.md` | Evaluation and benchmark records |

## Planning package
The last column records what was checked when the package was assembled, before the application was written.

| Path | Purpose | Verified in packaging |
|---|---|---|
| `AGENTS.md` | Repository-wide rules for coding assistants | paths/commands checked |
| `CODEX_INSTRUCTIONS.md` | How to start and work through the project, for any coding assistant (the file name dates from planning) | task ids checked |
| `HANDOFF.md` | Approved architecture, contracts, protocol, schedule, deltas | cross-checked with brief + tasks |
| `P0-TESTS.md` | 58 numbered acceptance tests (39 `@submission`, 19 `@extended`) | counted by script |
| `README.md` | Project, setup, MCP clients, evaluation results, limits | commands run |
| `env.example` | Environment template; **no secrets** | secret scan |
| `schema.sql` | PostgreSQL schema, 21 tables | DDL test 48/48 |
| `db/migrations/0001_init.sql` | Byte-identical copy of `schema.sql` (the migration) | `cmp` |
| `package.json` | Workspace root: scripts and shared development tools | commands run |
| `.gitignore` | Keeps `.env`, `node_modules`, eval traces out of the public repo | — |
| `evidence/ddl_test.mjs` | DDL + constraint/CAS/rollback tests (PGlite). `npm run test:ddl` | run |
| `evidence/ontology_check.py` | Allergen-ontology import assertions A1–A10. `npm run verify:dataset` | run |
| `evidence/eta_bench.py` | ETA grid for intent 1. `npm run bench:eta` | run |
| `data/twiggy_genie_v1/` | The organizers' dataset, unmodified, plus `SHA256SUMS`. **Untrusted data** (contains prompt injections). Read-only | hashes |
| `tasks/TASKS.md`, `tasks/tasks.json` | Ordered roadmap, 24 tasks, each with objective, files, dependencies, acceptance criteria, tests | JSON validated |
| `docs/ARCHITECTURE.md` | System, data model, trade-offs | — |
| `docs/ASSUMPTIONS.md` | Every unresolved assumption; verified vs unverified | — |
| `docs/DEVIATIONS.md` | Brief-conformance table; dataset discrepancies; build-time deviations | — |
| `docs/reference/problem-statement.txt` | The brief, verbatim. Highest authority | — |
| `docs/reference/Twiggy-Genie-Architecture-Review-v2.md` | Rationale and evidence (with a header listing stale items) | — |

Not included on purpose: the v1 review (superseded), API keys, tokens, raw evidence of the live runs, build output, `node_modules`.
