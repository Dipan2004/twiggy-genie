# T05 follow-up spike: official MCP SDK v2 (TEMPORARY)

Isolated sibling of `../spike/` (SDK v1.32.3, kept as the regression baseline). This one uses
`@modelcontextprotocol/server` + `client` 2.6.0 and `createMcpHandler`, which serves BOTH eras from one factory:
modern 2026-07-28 (`server/discover`, per-request envelope) and legacy 2025 `initialize` (stateless fallback).
No protocol code here: auth/origin/routing only; the SDK produces every MCP wire response.

Run: `node apps/server/spike-v2/main.ts`. Tests: `pnpm test`.
