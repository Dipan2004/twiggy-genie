/* eslint-disable @typescript-eslint/no-explicit-any -- JSON from the server under test is untyped on purpose */
/** A minimal JSON-RPC client for /mcp over plain HTTP. Black-box: no SDK, no session, no server imports. */
import { http, type Res } from './http.ts';

export const TOOL_NAMES = [
  'add_to_cart',
  'cancel_order',
  'get_menu',
  'place_order',
  'preview_order',
  'search_restaurants',
  'track_order',
  'view_cart',
];

const MCP_HEADERS = { accept: 'application/json, text/event-stream' };

/** The JSON-RPC message in a response (plain JSON, or the last `data:` line of an event stream). */
export function message(r: Res): any {
  if (r.json) return r.json;
  const data = r.text
    .split('\n')
    .filter((l) => l.startsWith('data:'))
    .map((l) => l.slice(5).trim())
    .filter(Boolean);
  const last = data.at(-1);
  return last ? JSON.parse(last) : null;
}

export async function rpcRaw(
  token: string | null,
  body: unknown,
  headers: Record<string, string> = {},
  base?: string,
): Promise<Res> {
  return http('POST', '/mcp', {
    base,
    raw: typeof body === 'string' ? body : JSON.stringify(body),
    headers: { ...MCP_HEADERS, ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
  });
}

let nextId = 1;
export async function rpc(
  token: string,
  method: string,
  params: unknown = {},
  headers: Record<string, string> = {},
  base?: string,
) {
  const res = await rpcRaw(token, { jsonrpc: '2.0', id: nextId++, method, params }, headers, base);
  return { res, msg: message(res) };
}

export interface ToolResult {
  /** structuredContent of a success, else undefined */
  data: any;
  /** the stable error body when isError, else undefined */
  error?: {
    code: string;
    message: string;
    retryable?: boolean;
    suggestion?: string;
    details?: any;
  };
  isError: boolean;
  /** the whole result, for byte comparisons */
  text: string;
}

/** tools/call. A JSON-RPC protocol error (not a tool error) is thrown: it means the contract itself broke. */
export async function tool(
  token: string,
  name: string,
  args: Record<string, unknown> = {},
  base?: string,
): Promise<ToolResult> {
  const { res, msg } = await rpc(token, 'tools/call', { name, arguments: args }, {}, base);
  if (res.status !== 200 || !msg?.result)
    throw new Error(`tools/call ${name}: HTTP ${res.status} ${res.text.slice(0, 300)}`);
  const r = msg.result;
  const text = JSON.stringify(r);
  // a refusal is the JSON {"error": ...} in the text block, without structuredContent (it would break the outputSchema)
  if (r.isError && r.structuredContent) throw new Error(`${name}: an error has structuredContent`);
  return r.isError
    ? { data: undefined, error: JSON.parse(r.content[0].text).error, isError: true, text }
    : { data: r.structuredContent, isError: false, text };
}

/** A tool call that must succeed. */
export async function ok(token: string, name: string, args: Record<string, unknown> = {}) {
  const r = await tool(token, name, args);
  if (r.isError) throw new Error(`${name} failed: ${JSON.stringify(r.error)}`);
  return r.data;
}
