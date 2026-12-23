import { baseUrl } from './env.ts';

export interface Res {
  status: number;
  headers: Headers;
  text: string;
  json: any; // eslint-disable-line @typescript-eslint/no-explicit-any
}

export const REQUEST_TIMEOUT_MS = 30_000;

/**
 * One HTTP request. Global rule of P0-TESTS.md: any 5xx or hang fails the test, so both throw here, in every test.
 */
export async function http(
  method: string,
  path: string,
  opts: {
    body?: unknown;
    raw?: string;
    headers?: Record<string, string>;
    base?: string;
  } = {},
): Promise<Res> {
  const headers: Record<string, string> = { ...opts.headers };
  const payload = opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body));
  if (
    payload !== undefined &&
    !Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')
  )
    headers['content-type'] = 'application/json';
  const url = `${opts.base ?? baseUrl()}${path}`;
  let res: Response;
  let text: string;
  try {
    res = await fetch(url, {
      method,
      headers,
      body: payload,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    text = await res.text();
  } catch (e) {
    const name = (e as Error).name;
    if (name === 'TimeoutError' || name === 'AbortError')
      throw new Error(
        `HANG: ${method} ${path} gave no complete answer in ${REQUEST_TIMEOUT_MS} ms`,
        { cause: e },
      );
    throw e;
  }
  if (res.status >= 500)
    throw new Error(`5xx: ${method} ${path} answered ${res.status}: ${text.slice(0, 300)}`);
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: res.status, headers: res.headers, text, json };
}
