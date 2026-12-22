/**
 * 网关连通检查的 HTTP 实现(KW6 6c):只发 GET,不发请求体;响应只用来判断模型名是否存在,不向外返回。
 * gateway:`GET /models` 的 `data[].id`;claude-api:逐个 `GET /v1/models/<名>`,应答须是模型对象(别名可解析成别的 id,不比对)。
 */
import type { HttpGetter, WireResponse } from '../ports/http.js';
import { httpCodec } from './codecs.js';

type ProbeResult = 'ok' | 'unreachable' | 'unauthorized' | 'bad_response' | 'model_missing';

const MODEL_IN_PATH = /^[A-Za-z0-9._:@-]+$/;

const statusOf = (r: WireResponse): ProbeResult | null =>
  r.status === 200 ? null : r.status === 401 || r.status === 403 ? 'unauthorized' : 'bad_response';

function parsed(body: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(body));
  } catch {
    return null;
  }
}

function isModelObject(j: unknown): boolean {
  const o = j as { type?: unknown; id?: unknown } | null;
  return o?.type === 'model' && typeof o.id === 'string' && o.id !== '';
}

function modelIds(j: unknown): Set<string> | null {
  const data = (j as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return null;
  return new Set(
    data.flatMap((x: unknown) => {
      const id = (x as { id?: unknown } | null)?.id;
      return typeof id === 'string' ? [id] : [];
    }),
  );
}

export function createGatewayProbe(o: {
  getter: (opts: { allowLoopbackHttp: boolean }) => HttpGetter;
  after: (ms: number, fn: () => void) => () => void;
}): (q: {
  adapter: 'gateway' | 'claude-api';
  endpoint: string;
  credential: string;
  models: readonly string[];
  allowLoopbackHttp: boolean;
  timeoutMs: number;
}) => Promise<ProbeResult> {
  return async (q) => {
    const getter = o.getter({ allowLoopbackHttp: q.allowLoopbackHttp });
    const cred = httpCodec(q.adapter).authHeader(q.credential);
    const headers: Record<string, string> = {
      accept: 'application/json',
      ...(q.adapter === 'claude-api' ? { 'anthropic-version': '2023-06-01' } : {}),
    };
    const abort = new AbortController();
    const cancel = o.after(q.timeoutMs, () => abort.abort());
    const get = (path: string): Promise<WireResponse> =>
      getter.get(q.endpoint, { path, headers }, cred, abort.signal, {
        maxResponseBytes: 4 * 1_048_576,
      });
    try {
      if (q.adapter === 'gateway') {
        const res = await get('/models');
        const bad = statusOf(res);
        if (bad !== null) return bad;
        const ids = modelIds(parsed(res.body));
        if (ids === null) return 'bad_response';
        // MUTATION-ANCHOR: M-SETUP-MODEL-EXISTS
        return q.models.every((m) => ids.has(m)) ? 'ok' : 'model_missing';
      }
      for (const m of q.models) {
        if (!MODEL_IN_PATH.test(m) || m === '.' || m === '..') return 'model_missing';
        const res = await get(`/v1/models/${m}`);
        if (res.status === 404) return 'model_missing';
        const bad = statusOf(res);
        if (bad !== null) return bad;
        // MUTATION-ANCHOR: M-SETUP-MODEL-SHAPE
        if (!isModelObject(parsed(res.body))) return 'bad_response';
      }
      return 'ok';
    } catch {
      // 传输错误文本可能回显请求头:只给固定枚举
      return 'unreachable';
    } finally {
      cancel();
    }
  };
}
