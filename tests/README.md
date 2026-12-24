# Acceptance suites (T12)

Black-box tests of `P0-TESTS.md`: `tests/submission` (@submission, 39 rows) and `tests/extended` (@extended, 19 rows).

```
pnpm test:submission                         # no BASE_URL: starts a disposable local deployment (and says so)
pnpm test:extended
BASE_URL=https://… pnpm test:submission      # a deployment; [DB] rows are skipped (not passed)
BASE_URL=https://… DATABASE_URL=… pnpm test:submission   # also the [DB] rows (see the warning)
pnpm p0:status                               # which of the 58 rows are implemented / in-process / pending / MISSING
```

- A test name starts with its row id. Rows that cannot run yet are `it.todo` (P0-50, SSE, the manual cold-start check).
- P0-44 to P0-49 and P0-51 need an injected model, so they are NOT part of these black-box suites: they run in `apps/server/test/genie.test.ts` and `packages/llm/test/adapter.test.ts` with `pnpm test`. `p0:status` shows them as `in-process`. A green run against a deployment says nothing about them.
- Any 5xx, or no complete answer within 30 s, fails the test it happens in.
- `BASE_URL_2` (a second instance of the same deployment) enables P0-08c; the local target provides one.
- **[DB] rows change data**: P0-31 briefly alters one dish price and one restaurant's open flag (restored in `finally`), P0-32 installs a throwaway trigger, P0-04 expires or revokes its own test tokens. Run them against a database that is not serving a grader.
- `P0_37_OPS` (default 1000) and `P0_37_SEED` size and seed the interleaving run; the seed is printed in a failure.
- A green local run says nothing about Neon, cold starts or the hosting platform: run the suite against the deployed URL (T18).
