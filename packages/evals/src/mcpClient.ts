/** A minimal JSON-RPC caller for /mcp over plain HTTP. No SDK, no session, no server imports: the isolation checks talk to the wire. */
export interface ToolResult {
  ok: boolean;
  data?: Record<string, unknown>;
  error?: { code: string; message?: string };
  /** the whole result, for byte-for-byte comparisons between two answers */
  text: string;
}
export type ToolCaller = (
  token: string,
  name: string,
  args?: Record<string, unknown>,
) => Promise<ToolResult>;

let nextId = 1;
export function toolCaller(baseUrl: string, f: typeof fetch = fetch): ToolCaller {
  return async (token, name, args = {}) => {
    const res = await f(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: nextId++,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    });
    const raw = await res.text();
    // plain JSON, or the last `data:` line of an event stream
    const body = raw.trimStart().startsWith('{')
      ? raw
      : (raw
          .split('\n')
          .filter((l) => l.startsWith('data:'))
          .at(-1)
          ?.slice(5)
          .trim() ?? '');
    const result = (JSON.parse(body || 'null') as { result?: Record<string, unknown> } | null)
      ?.result;
    if (res.status !== 200 || !result) throw new Error(`tools/call ${name}: HTTP ${res.status}`);
    const text = JSON.stringify(result);
    if (!result.isError)
      return { ok: true, data: result.structuredContent as Record<string, unknown>, text };
    // a refusal is the JSON {"error": ...} in the text block
    const said = (result.content as { text: string }[])[0]!.text;
    return { ok: false, error: (JSON.parse(said) as ToolResult).error, text };
  };
}
