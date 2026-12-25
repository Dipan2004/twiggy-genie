/**
 * MCP tool error contract (HANDOFF §4.2): a failure is an `isError` result whose text is the JSON `{"error": {code, message, ...}}`.
 * It has no `structuredContent`: that must match the tool's outputSchema, and SDK v1 clients check it even on errors and then
 * report a schema mismatch instead of the reason.
 */

export const ERROR_CODES = [
  'ALLERGEN_BLOCKED',
  'ALLERGEN_UNVERIFIABLE',
  'DIET_CONFLICT',
  'RESTAURANT_CLOSED',
  'CITY_UNSUPPORTED', // owner-approved addition (docs/DEVIATIONS.md, 2026-12-24)
  'CROSS_RESTAURANT',
  'BLOCKED_BY_CAP',
  'OVER_BUDGET_CONFIRMATION_REQUIRED',
  'HIGH_VALUE_CONFIRMATION_REQUIRED',
  'CONFIRMATION_REQUIRED',
  'NOT_FOUND',
  'PREVIEW_EXPIRED',
  'PREVIEW_SUPERSEDED',
  'CART_STALE',
  'NOT_CANCELLABLE',
  'VALIDATION',
  'RATE_LIMITED',
  // Added in T07 (docs/DEVIATIONS.md): the stable list has no code for "service not built yet" or "our bug".
  'NOT_IMPLEMENTED',
  'INTERNAL',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export interface ToolErrorBody {
  code: ErrorCode;
  message: string;
  retryable: boolean;
  suggestion?: string;
  details?: Record<string, unknown>;
}

/** Thrown by tool services. `message`, `suggestion` and `details` reach the caller: never put secrets or other users' data in them. */
export class McpToolError extends Error {
  readonly body: ToolErrorBody;
  constructor(
    code: ErrorCode,
    message: string,
    opts: { retryable?: boolean; suggestion?: string; details?: Record<string, unknown> } = {},
  ) {
    super(message);
    this.name = 'McpToolError';
    this.body = {
      code,
      message,
      retryable: opts.retryable ?? false,
      ...(opts.suggestion ? { suggestion: opts.suggestion } : {}),
      ...(opts.details ? { details: opts.details } : {}),
    };
  }
}

export interface ToolErrorResult {
  isError: true;
  content: { type: 'text'; text: string }[];
  [key: string]: unknown;
}

export function errorResult(body: ToolErrorBody): ToolErrorResult {
  return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: body }) }] };
}

/** A database timeout (H01): the caller may simply retry. Same stable code as any server fault; no database text. */
export const busyError = (): ToolErrorBody => ({
  code: 'INTERNAL',
  message: 'The service is busy right now.',
  retryable: true,
  suggestion: 'Wait a few seconds and retry. If it keeps failing, stop and tell the user.',
});

/** What every unexpected exception becomes: nothing from the original error (SQL, paths, tokens) is passed on. */
export const internalError = (): ToolErrorBody => ({
  code: 'INTERNAL',
  message: 'The server could not complete this request.',
  retryable: true,
  suggestion: 'Retry once; if it keeps failing, stop and tell the user.',
});
