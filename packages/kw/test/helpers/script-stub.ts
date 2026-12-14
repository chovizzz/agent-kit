import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { KEY, VENDORS } from './http-adapter-env.js';
import type { Kind } from './http-adapter-env.js';

const LOOP = ['127', '0', '0', '1'].join('.');

/**
 * 回环「录放」桩(按内容分发,不依赖调用顺序):请求里的模型名决定用途(m-x 抽取 / m-v 判定 / m-c 整理);
 * 抽取按 fake 脚本的 `user_contains` 匹配回放既录的候选;判定对请求里列出的每个字段回 supported;
 * 整理回脚本里 curate 的原文。凭据头不符 -> 401。只监听回环地址。
 */
export type ScriptEntry = {
  match: { purpose: string; user_contains?: string };
  steps: Array<{ ok?: { text: string } }>;
};
export type ScriptStub = {
  readonly origin: string;
  readonly connections: number;
  /** 各用途收到的请求数。 */
  readonly byPurpose: Record<string, number>;
  readonly unmatched: number;
  readonly total: number;
  close(): Promise<void>;
};

const PURPOSE_OF: Record<string, string> = { 'm-x': 'extract', 'm-v': 'verify', 'm-c': 'curate' };

export async function startScriptStub(kind: Kind, script: ScriptEntry[]): Promise<ScriptStub> {
  const vendor = VENDORS[kind];
  const want = vendor.auth(KEY);
  const st = { connections: 0, total: 0, unmatched: 0, byPurpose: {} as Record<string, number> };
  const server: Server = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (b: Buffer) => parts.push(b));
    req.on('end', () => {
      st.total++;
      const send = (status: number, body: unknown): void => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (req.headers[want.name.toLowerCase()] !== want.value) return send(401, {});
      let parsed;
      try {
        parsed = vendor.readReq(JSON.parse(Buffer.concat(parts).toString('utf8')));
      } catch {
        st.unmatched++;
        return send(400, {});
      }
      const purpose = PURPOSE_OF[String(parsed.model)] ?? 'unknown';
      st.byPurpose[purpose] = (st.byPurpose[purpose] ?? 0) + 1;
      let text: string | undefined;
      if (purpose === 'verify') {
        let fields: string[];
        try {
          const f = (JSON.parse(parsed.user) as { fields?: unknown }).fields;
          if (typeof f !== 'object' || f === null || Array.isArray(f)) throw new Error('shape');
          fields = Object.keys(f);
        } catch {
          // 请求形状回归:记 unmatched 并受控失败,不让异常逃出请求回调(否则掩盖真正的形状问题)
          st.unmatched++;
          return send(400, {});
        }
        text = JSON.stringify({
          verdicts: Object.fromEntries(fields.map((f) => [f, 'supported'])),
        });
      } else {
        const hit = script.find(
          (e) =>
            e.match.purpose === purpose &&
            (e.match.user_contains === undefined || parsed.user.includes(e.match.user_contains)),
        );
        text = hit?.steps[0]?.ok?.text;
      }
      if (text === undefined) {
        st.unmatched++;
        return send(500, {});
      }
      send(200, vendor.ok(text, vendor.usage(40, 12)));
    });
  });
  server.on('connection', () => void st.connections++);
  await new Promise<void>((r) => server.listen(0, LOOP, r));
  const port = (server.address() as AddressInfo).port;
  return {
    origin: 'http:' + `//${LOOP}:${port}`,
    get connections() {
      return st.connections;
    },
    get byPurpose() {
      return st.byPurpose;
    },
    get unmatched() {
      return st.unmatched;
    },
    get total() {
      return st.total;
    },
    close: () =>
      new Promise<void>((r, j) => {
        server.closeAllConnections();
        // 与 replay-server 同口径:关闭时有失配请求 = 桩没有按预期应答,不能被静默放过
        server.close(() =>
          st.unmatched > 0 ? j(new Error(`script-stub: ${st.unmatched} unmatched`)) : r(),
        );
      }),
  };
}
