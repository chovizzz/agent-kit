/** 向 Worker 发请求并把应答收成纯数据(状态、头、字节文本、解析后的工具结果),断言只比数据。 */
import { AUTH_HEADER } from '../../worker/auth.js';
import type { Worker } from '../../worker/index.js';

export const URL_BASE = 'https://kw-worker.example.invalid/mcp';

export const TOOLS = [
  { name: 'kw_index', args: {} },
  { name: 'kw_page', args: { page_id: 'index.md' } },
  { name: 'kw_search', args: { query: 'alphaword' } },
  { name: 'kw_fact', args: { fact_id: 'f-1' } },
] as const;
export type ToolCase = (typeof TOOLS)[number];

export const rpcBody = (tool: { name: string; args: object }, id = 1): string =>
  JSON.stringify({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name: tool.name, arguments: tool.args },
  });

export type Sent = {
  status: number;
  text: string;
  cacheControl: string | null;
  vary: string | null;
  /** 工具调用的结果(只在 200 且是 tools/call 应答时有)。 */
  tool?: { isError: boolean; payload: Record<string, unknown> };
};

export type SendOpts = {
  bearer?: string | null;
  headers?: Array<[string, string]>;
  method?: string;
  url?: string;
  body?: string | ReadableStream<Uint8Array> | null;
};

export const authValue = (secretless: string): string => `Bearer ${secretless}`;

export function request(o: SendOpts & { tool?: ToolCase }): Request {
  const headers = new Headers(o.headers ?? []);
  if (o.bearer !== undefined && o.bearer !== null) headers.append(AUTH_HEADER, authValue(o.bearer));
  const method = o.method ?? 'POST';
  const body =
    method === 'GET' || method === 'HEAD'
      ? null
      : o.body !== undefined
        ? o.body
        : o.tool !== undefined
          ? rpcBody(o.tool)
          : null;
  const init: RequestInit & { duplex?: 'half' } = { method, headers, body };
  if (body instanceof ReadableStream) init.duplex = 'half';
  return new Request(o.url ?? URL_BASE, init);
}

export async function settle(res: Response): Promise<Sent> {
  const text = await res.text();
  const out: Sent = {
    status: res.status,
    text,
    cacheControl: res.headers.get('cache-control'),
    vary: res.headers.get('vary'),
  };
  if (res.status === 200 && text !== '') {
    const j = JSON.parse(text) as {
      result?: { isError?: boolean; content?: Array<{ text: string }> };
    };
    const c = j.result?.content?.[0]?.text;
    if (c !== undefined && typeof j.result?.isError === 'boolean')
      out.tool = {
        isError: j.result.isError,
        payload: JSON.parse(c) as Record<string, unknown>,
      };
  }
  return out;
}

export async function send(w: Worker, o: SendOpts & { tool?: ToolCase }): Promise<Sent> {
  return settle(await w.fetch(request(o)));
}

/** 一个计数的请求体流:`pulls` = 被拉取的次数(0 = 体从未被读)。 */
export function countingBody(chunks: readonly Uint8Array[]): {
  stream: ReadableStream<Uint8Array>;
  pulls: () => number;
} {
  let n = 0;
  let i = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(c) {
        n++;
        const next = chunks[i++];
        if (next === undefined) c.close();
        else c.enqueue(next);
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, pulls: () => n };
}
