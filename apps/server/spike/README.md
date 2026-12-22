# T05 spike — MCP transport + hosting compatibility (TEMPORARY)

**This directory is a proof of concept, not application code.** It is excluded from `pnpm build`, is not
imported by `src/`, and exposes only four throw-away tools (`spike_whoami`, `spike_echo`, `spike_fail`,
`spike_tx`). The real eight tools arrive in a later task; reuse what the spike proved, then delete it.

- `app.ts`   Hono app: `/healthz` (no DB), `/mcp` (official SDK, stateless Streamable HTTP, bearer auth).
- `main.ts`  Node entry (`@hono/node-server`), the shape a Render/Node host runs.
- `test/`    Real MCP client (official SDK `Client`), raw JSON-RPC probes, DB transaction/CAS tests.

Run: `node apps/server/spike/main.ts` (Node >= 22.18, type stripping), tests: `pnpm test`.
Findings and decision: `docs/ARCHITECTURE.md` (T05 section) and `docs/ASSUMPTIONS.md`.
