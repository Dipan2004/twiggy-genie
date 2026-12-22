/** SPIKE (T05) test helpers. */
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { createSpikeApp, type SpikeOptions } from '../app.ts';

export interface Running {
  url: string;
  close(): Promise<void>;
}

export async function start(opts: SpikeOptions): Promise<Running> {
  const app = createSpikeApp(opts);
  const server = await new Promise<ReturnType<typeof serve>>((resolve) => {
    const s = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, () => resolve(s));
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

export const ACCEPT = 'application/json, text/event-stream';
export interface RpcResult {
  status: number;
  headers: Headers;
  json: any; // eslint-disable-line @typescript-eslint/no-explicit-any
  text: string;
}

/** Raw JSON-RPC over HTTP, like curl. */
export async function rpc(
  url: string,
  token: string | null,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<RpcResult> {
  const res = await fetch(`${url}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: ACCEPT,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* non-JSON body */
  }
  return { status: res.status, headers: res.headers, json, text } as RpcResult;
}

export const init = (version = '2025-11-25', id = 1) => ({
  jsonrpc: '2.0',
  id,
  method: 'initialize',
  params: {
    protocolVersion: version,
    capabilities: {},
    clientInfo: { name: 'spike-test', version: '0' },
  },
});
export const call = (name: string, args: Record<string, unknown> = {}, id = 2) => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: { name, arguments: args },
});
