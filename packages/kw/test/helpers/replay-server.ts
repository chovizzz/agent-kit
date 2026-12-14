/**
 * 回环录放桩(KW2 放行线 2 / 3 的证据来源;只在 test/net/** 使用,只监听回环 IP 字面量,不出网)。
 *  - 「录放」= 手写 cassette(不录任何真实供应商流量):按**请求到达顺序**逐步消耗,用尽后重复最后一步。
 *  - cassette 是文件输入 -> `parseCassette` 严格校验(未知键 / 形状错误一律抛)。
 *  - 观测口径:连接数 + 字节数 + 请求记录(只存方法、路径、头名、体摘要与长度、凭据是否相符的布尔值;**不存头值与体原文**)。
 *  - `close()` 默认断言 `mismatch === 0`(防止被 599 → 重试掩盖的漏读)且无残留连接。
 */
import { createHash } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

const LOOP = ['127', '0', '0', '1'].join('.');

export type ExpectSpec = {
  method?: string;
  path?: string;
  headers_present?: string[];
  /** 请求体 JSON 的顶层字段相等断言(如 `{max_tokens: 64}`)。 */
  json_eq?: Record<string, unknown>;
};
export type RespondSpec = {
  status: number;
  headers?: Record<string, string>;
  body?: string;
  body_b64?: string;
  delay_ms?: number;
  /** 不响应,等客户端断开。 */
  hang?: true;
  /** 收到请求后直接销毁连接。 */
  reset?: true;
  /** 写完响应头后持续写 size 字节的块,直到客户端断开(无限流)。 */
  chunks?: { size: number; interval_ms?: number };
};
export type Step = { expect?: ExpectSpec; respond: RespondSpec };
export type Cassette = { steps: Step[] };

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
function only(o: Obj, path: string, keys: readonly string[]): void {
  for (const k of Object.keys(o))
    if (!keys.includes(k)) throw new Error(`cassette: unknown key ${path}.${k}`);
}
function int(v: unknown, path: string, min: number, max: number): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max)
    throw new Error(`cassette: bad integer ${path}`);
  return v;
}
function str(v: unknown, path: string): string {
  if (typeof v !== 'string') throw new Error(`cassette: not a string ${path}`);
  return v;
}

export function parseCassette(raw: unknown): Cassette {
  if (!isObj(raw)) throw new Error('cassette: not an object');
  only(raw, '', ['steps']);
  if (!Array.isArray(raw['steps']) || raw['steps'].length === 0) throw new Error('cassette: steps');
  const steps = raw['steps'].map((s: unknown, i): Step => {
    const p = `steps[${i}]`;
    if (!isObj(s)) throw new Error(`cassette: ${p} not an object`);
    only(s, p, ['expect', 'respond']);
    if (!isObj(s['respond'])) throw new Error(`cassette: ${p}.respond`);
    const r = s['respond'];
    only(r, `${p}.respond`, [
      'status',
      'headers',
      'body',
      'body_b64',
      'delay_ms',
      'hang',
      'reset',
      'chunks',
    ]);
    const respond: RespondSpec = { status: int(r['status'], `${p}.respond.status`, 100, 599) };
    if (r['headers'] !== undefined) {
      if (!isObj(r['headers'])) throw new Error(`cassette: ${p}.respond.headers`);
      respond.headers = Object.fromEntries(
        Object.entries(r['headers']).map(([k, v]) => [k, str(v, `${p}.respond.headers.${k}`)]),
      );
    }
    if (r['body'] !== undefined) respond.body = str(r['body'], `${p}.respond.body`);
    if (r['body_b64'] !== undefined) {
      const b = str(r['body_b64'], `${p}.respond.body_b64`);
      if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(b))
        throw new Error(`cassette: ${p}.respond.body_b64 invalid`);
      respond.body_b64 = b;
    }
    if (r['delay_ms'] !== undefined)
      respond.delay_ms = int(r['delay_ms'], `${p}.respond.delay_ms`, 0, 60_000);
    if (r['hang'] !== undefined) {
      if (r['hang'] !== true) throw new Error(`cassette: ${p}.respond.hang`);
      respond.hang = true;
    }
    if (r['reset'] !== undefined) {
      if (r['reset'] !== true) throw new Error(`cassette: ${p}.respond.reset`);
      respond.reset = true;
    }
    if (r['chunks'] !== undefined) {
      if (!isObj(r['chunks'])) throw new Error(`cassette: ${p}.respond.chunks`);
      only(r['chunks'], `${p}.respond.chunks`, ['size', 'interval_ms']);
      respond.chunks = {
        size: int(r['chunks']['size'], `${p}.respond.chunks.size`, 1, 1 << 20),
        ...(r['chunks']['interval_ms'] !== undefined
          ? {
              interval_ms: int(
                r['chunks']['interval_ms'],
                `${p}.respond.chunks.interval_ms`,
                0,
                10_000,
              ),
            }
          : {}),
      };
    }
    const modes = [
      respond.body !== undefined || respond.body_b64 !== undefined,
      respond.hang === true,
      respond.reset === true,
      respond.chunks !== undefined,
    ].filter(Boolean).length;
    if (modes > 1 || (respond.body !== undefined && respond.body_b64 !== undefined))
      throw new Error(`cassette: ${p}.respond has conflicting body modes`);
    const step: Step = { respond };
    if (s['expect'] !== undefined) {
      if (!isObj(s['expect'])) throw new Error(`cassette: ${p}.expect`);
      const e = s['expect'];
      only(e, `${p}.expect`, ['method', 'path', 'headers_present', 'json_eq']);
      const expect: ExpectSpec = {};
      if (e['method'] !== undefined) expect.method = str(e['method'], `${p}.expect.method`);
      if (e['path'] !== undefined) expect.path = str(e['path'], `${p}.expect.path`);
      if (e['headers_present'] !== undefined) {
        if (!Array.isArray(e['headers_present']))
          throw new Error(`cassette: ${p}.expect.headers_present`);
        expect.headers_present = e['headers_present'].map((h: unknown) =>
          str(h, `${p}.expect.headers_present`).toLowerCase(),
        );
      }
      if (e['json_eq'] !== undefined) {
        if (!isObj(e['json_eq'])) throw new Error(`cassette: ${p}.expect.json_eq`);
        expect.json_eq = e['json_eq'];
      }
      step.expect = expect;
    }
    return step;
  });
  return { steps };
}

export type RequestRecord = {
  method: string;
  path: string;
  /** 小写、排序;只有名,没有值。 */
  headerNames: string[];
  bodySha256: string;
  bodyLength: number;
  /** 凭据头是否等于期望值;未配置 expectCred 时为 null。 */
  credOk: boolean | null;
  /** 只含调用方在 `captureHeaders` 里点名的(非密)头的值,如 x-kw-call-id;缺省为空对象。 */
  captured: Record<string, string>;
};

export type ReplayServer = {
  /** `http://<回环字面量>:<端口>`。 */
  readonly origin: string;
  readonly port: number;
  readonly connections: number;
  readonly bytesIn: number;
  readonly requests: readonly RequestRecord[];
  /** 客户端在响应完成前断开的次数。 */
  readonly closedEarly: number;
  readonly mismatch: number;
  /** 幂等;默认断言 mismatch === 0 且无残留连接。 */
  close(opts?: { allowMismatch?: boolean }): Promise<void>;
};

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function startReplayServer(
  cassette: Cassette,
  opts: { expectCred?: { name: string; value: string }; captureHeaders?: string[] } = {},
): Promise<ReplayServer> {
  const steps = cassette.steps;
  const open = new Set<Socket>();
  const state = { connections: 0, bytesIn: 0, closedEarly: 0, mismatch: 0, served: 0 };
  const requests: RequestRecord[] = [];
  const server = http.createServer();
  server.on('connection', (sock) => {
    state.connections++;
    open.add(sock);
    sock.on('data', (c: Buffer) => {
      state.bytesIn += c.length;
    });
    sock.on('close', () => open.delete(sock));
  });
  server.on('request', (req, res) => {
    const idx = Math.min(state.served++, steps.length - 1);
    const step = steps[idx] as Step;
    res.on('close', () => {
      if (!res.writableFinished) state.closedEarly++;
    });
    const parts: Buffer[] = [];
    req.on('data', (c: Buffer) => parts.push(c));
    req.on('end', () => {
      const body = Buffer.concat(parts);
      const names = Object.keys(req.headers).sort();
      const credHeader = opts.expectCred
        ? req.headers[opts.expectCred.name.toLowerCase()]
        : undefined;
      requests.push({
        method: req.method ?? '',
        path: req.url ?? '',
        headerNames: names,
        bodySha256: createHash('sha256').update(body).digest('hex'),
        bodyLength: body.length,
        credOk: opts.expectCred ? credHeader === opts.expectCred.value : null,
        captured: Object.fromEntries(
          (opts.captureHeaders ?? []).flatMap((h) => {
            const v = req.headers[h.toLowerCase()];
            return typeof v === 'string' ? [[h.toLowerCase(), v]] : [];
          }),
        ),
      });
      if (!matches(step.expect, req, body)) {
        state.mismatch++;
        res.writeHead(599, { 'content-type': 'text/plain' }).end('replay-server: mismatch');
        return;
      }
      void respond(step.respond, req, res);
    });
  });
  const matches = (e: ExpectSpec | undefined, req: http.IncomingMessage, body: Buffer): boolean => {
    if (e === undefined) return true;
    if (e.method !== undefined && req.method !== e.method) return false;
    if (e.path !== undefined && req.url !== e.path) return false;
    if (e.headers_present?.some((h) => req.headers[h] === undefined)) return false;
    if (e.json_eq !== undefined) {
      let j: unknown;
      try {
        j = JSON.parse(body.toString('utf8'));
      } catch {
        return false;
      }
      if (!isObj(j)) return false;
      for (const [k, v] of Object.entries(e.json_eq))
        if (JSON.stringify(j[k]) !== JSON.stringify(v)) return false;
    }
    return true;
  };
  const respond = async (
    r: RespondSpec,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> => {
    if (r.delay_ms) await sleep(r.delay_ms);
    if (r.reset) {
      req.socket.destroy();
      return;
    }
    if (r.hang) return;
    if (r.chunks) {
      res.writeHead(r.status, r.headers ?? {});
      const buf = Buffer.alloc(r.chunks.size, 0x61);
      let closed = false;
      res.on('close', () => {
        closed = true;
      });
      for (let n = 0; !closed && n < 200_000; n++) {
        if (!res.write(buf))
          await new Promise<void>((ok) => {
            // 先到的一方触发后摘掉另一方:持续背压不累积监听器
            const fin = (): void => {
              res.off('drain', fin);
              res.off('close', fin);
              ok();
            };
            res.once('drain', fin);
            res.once('close', fin);
          });
        await sleep(r.chunks.interval_ms ?? 0);
      }
      if (!closed) res.end();
      return;
    }
    const payload =
      r.body_b64 !== undefined
        ? Buffer.from(r.body_b64, 'base64')
        : Buffer.from(r.body ?? '', 'utf8');
    res.writeHead(r.status, { ...(r.headers ?? {}), 'content-length': String(payload.length) });
    res.end(payload);
  };

  await new Promise<void>((ok, bad) => {
    server.once('error', bad);
    server.listen(0, LOOP, () => ok());
  });
  const port = (server.address() as AddressInfo).port;
  let closing: Promise<void> | undefined;
  return {
    origin: 'http:' + `//${LOOP}:${port}`,
    port,
    get connections() {
      return state.connections;
    },
    get bytesIn() {
      return state.bytesIn;
    },
    requests,
    get closedEarly() {
      return state.closedEarly;
    },
    get mismatch() {
      return state.mismatch;
    },
    close(o = {}): Promise<void> {
      closing ??= (async () => {
        const deadline = Date.now() + 1000;
        while (open.size > 0 && Date.now() < deadline) await sleep(10);
        const leaked = open.size;
        for (const s of open) s.destroy();
        await new Promise<void>((ok) => server.close(() => ok()));
        // MUTATION-ANCHOR: M-MOCK-MISMATCH-GUARD
        if (leaked > 0) throw new Error(`replay-server: leaked connections: ${leaked}`);
        if (!o.allowMismatch && state.mismatch > 0)
          throw new Error(`replay-server: mismatch=${state.mismatch}`);
      })();
      return closing;
    },
  };
}
