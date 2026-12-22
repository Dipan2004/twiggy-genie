/** One `tool_audit` row per MCP tool call (T07). Never stores tokens or raw arguments: callers pass a hash and a redacted copy. */
import type { Pool, Tx } from './pool.js';

export interface ToolAuditRow {
  userId: string;
  tokenId: string | null;
  tool: string;
  requestId: string | null;
  argsHash: Buffer;
  argsRedacted: Record<string, unknown>;
  outcome: 'ok' | 'error';
  errorCode: string | null;
  latencyMs: number;
}

export async function writeToolAudit(db: Pool | Tx, r: ToolAuditRow): Promise<void> {
  await db.query(
    `INSERT INTO tool_audit (user_id, token_id, tool, request_id, args_hash, args_redacted, outcome, error_code, latency_ms)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      r.userId,
      r.tokenId,
      r.tool,
      r.requestId,
      r.argsHash,
      JSON.stringify(r.argsRedacted),
      r.outcome,
      r.errorCode,
      Math.max(0, Math.round(r.latencyMs)),
    ],
  );
}
