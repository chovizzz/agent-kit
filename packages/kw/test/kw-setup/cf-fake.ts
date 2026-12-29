/**
 * `kw setup cloudflare` 离线用例的假件(KW6 6b3-4):
 *  - `CfFake`:HTTP 层假 cloudflare。对象存储接口与令牌核验复用 `test/object/s3-http-fake.ts`(签名逐个重算);
 *    另实现 setup 用到的平台管理接口(读桶、建桶、桶的公开域名、Worker 设置与上传、workers.dev 路由)。起始时两个桶都不存在。
 *  - `FakeSecurity`:假的 `security` 子进程(`ProcessRunner`),记录每次调用的 argv 与标准输入,用来断言值不进 argv。
 * 只用合成值;主机是账号推出的固定形状与平台 API 主机,不出进程。
 */
import type { AdminHttpRequest, PurgeHttpRequest } from '../../src/object/https-send.js';
import type { HttpResponse } from '../../src/object/s3.js';
import type { ProcessOutcome, ProcessRunner, ProcessSpec } from '../../src/ports/process.js';
import { utf8 } from '../../src/util/hash.js';
import { API_HOST, S3HttpFake, SYN } from '../object/s3-http-fake.js';

const SIG = ['author', 'ization'].join('');
const reply = (status: number, body: unknown): HttpResponse => ({
  status,
  headers: {},
  body: utf8(typeof body === 'string' ? body : JSON.stringify(body)),
});
const ok = (result: unknown): HttpResponse => reply(200, { success: true, errors: [], result });

export type DeployedWorker = {
  /** 设置读回时机密绑定只回名与类型;其余(纯文本、限速)原样回。 */
  bindings: Array<{
    type: string;
    name: string;
    text?: string;
    namespace_id?: unknown;
    simple?: unknown;
  }>;
  logpush: boolean | undefined;
  observability: { enabled: boolean } | undefined;
  modules: string[];
  main: string;
};

export type ApiFault = 'none' | 'before' | 'after';

export class CfFake {
  readonly r2 = new S3HttpFake();
  readonly managedPublic = new Set<string>();
  readonly customDomains = new Map<string, string[]>();
  readonly workers = new Map<string, DeployedWorker>();
  /** 每个管理接口请求(不含令牌核验)的方法与路径。 */
  readonly api: Array<{ method: string; path: string }> = [];
  /** 管理接口请求的故障队列(令牌核验不受影响)。 */
  apiFaults: ApiFault[] = [];
  /** 建桶一律拒(403):模拟令牌缺建桶权限。 */
  denyCreate = false;
  /** 已打开 workers.dev 路由的 Worker。 */
  readonly routes = new Set<string>();
  /** 打开路由的请求应答成功但不生效。 */
  ignoreRouteEnable = false;

  constructor() {
    this.r2.buckets.clear();
  }

  /** 对象存储与管理接口的写请求数(PUT / POST;令牌核验是 GET,不算)。 */
  writes(): number {
    return this.r2.seen.filter((r) => r.method !== 'GET').length;
  }
  /** 全部请求的原文投影(路径、头与体),用于凭证零命中。 */
  readonly wire: string[] = [];

  readonly send = async (req: PurgeHttpRequest | AdminHttpRequest): Promise<HttpResponse> => {
    this.wire.push(
      `${req.method} ${req.path} ${JSON.stringify(req.headers)} ${new TextDecoder().decode(req.body)}`,
    );
    const host = req.headers['host'];
    const isVerify = /\/tokens\/verify$/.test(req.path);
    if (host !== API_HOST || isVerify) {
      if (req.method === 'POST') throw new Error('fake: POST to object store');
      return this.r2.send(req as PurgeHttpRequest);
    }
    this.r2.seen.push({ method: req.method, host, path: req.path });
    this.api.push({ method: req.method, path: req.path });
    const fault = this.apiFaults.shift() ?? 'none';
    if (fault === 'before') throw new Error('fake: api dropped before');
    const res = this.handle(req);
    if (fault === 'after') throw new Error('fake: api response lost');
    return res;
  };

  private handle(req: PurgeHttpRequest | AdminHttpRequest): HttpResponse {
    if (req.headers[SIG] !== `Bearer ${SYN.admin}`) return reply(401, { success: false });
    const base = `/client/v4/accounts/${SYN.account}`;
    if (!req.path.startsWith(`${base}/`)) return reply(404, { success: false });
    const rest = req.path.slice(base.length);
    if (rest === '/r2/buckets' && req.method === 'POST') {
      if (this.denyCreate) return reply(403, { success: false });
      const name = (JSON.parse(new TextDecoder().decode(req.body)) as { name: string }).name;
      if (this.r2.buckets.has(name))
        return reply(409, { success: false, errors: [{ code: 10073 }] });
      this.r2.buckets.set(name, new Map());
      return ok({ name });
    }
    let m = /^\/r2\/buckets\/([a-z0-9-]+)(\/domains\/(managed|custom))?$/.exec(rest);
    if (m !== null && req.method === 'GET') {
      const name = m[1] as string;
      if (!this.r2.buckets.has(name)) return reply(404, { success: false });
      if (m[3] === 'managed') return ok({ enabled: this.managedPublic.has(name), domain: 'x' });
      if (m[3] === 'custom')
        return ok({ domains: (this.customDomains.get(name) ?? []).map((d) => ({ domain: d })) });
      return ok({ name });
    }
    m = /^\/workers\/scripts\/([a-z0-9-]+)\/subdomain$/.exec(rest);
    if (m !== null) {
      const name = m[1] as string;
      if (!this.workers.has(name)) return reply(404, { success: false });
      if (req.method === 'GET') return ok({ enabled: this.routes.has(name) });
      if (req.method === 'POST') {
        const j = JSON.parse(new TextDecoder().decode(req.body)) as { enabled?: unknown };
        if (j.enabled !== true) return reply(400, { success: false });
        if (!this.ignoreRouteEnable) this.routes.add(name);
        return ok({ enabled: true, previews_enabled: false });
      }
    }
    m = /^\/workers\/scripts\/([a-z0-9-]+)(\/settings)?$/.exec(rest);
    if (m !== null) {
      const name = m[1] as string;
      if (m[2] !== undefined && req.method === 'GET') {
        const w = this.workers.get(name);
        if (w === undefined) return reply(404, { success: false });
        return ok({
          bindings: w.bindings.map((b) =>
            b.type === 'secret_text' ? { type: b.type, name: b.name } : b,
          ),
          ...(w.logpush === undefined ? {} : { logpush: w.logpush }),
          ...(w.observability === undefined ? {} : { observability: w.observability }),
        });
      }
      if (m[2] === undefined && req.method === 'PUT') {
        const w = parseUpload(req);
        if (w === null) return reply(400, { success: false });
        this.workers.set(name, w);
        return ok({ id: name });
      }
    }
    return reply(404, { success: false });
  }
}

/** multipart 上传 -> 部署记录(只认本仓库发出的形状)。 */
function parseUpload(req: PurgeHttpRequest | AdminHttpRequest): DeployedWorker | null {
  const ct = req.headers['content-type'] ?? '';
  const b = /^multipart\/form-data; boundary=(.+)$/.exec(ct)?.[1];
  if (b === undefined) return null;
  const text = new TextDecoder().decode(req.body);
  const parts = text.split(`--${b}`).slice(1, -1);
  let meta: Record<string, unknown> | null = null;
  const modules: string[] = [];
  for (const p of parts) {
    const [head, ...body] = p.replace(/^\r\n/, '').split('\r\n\r\n');
    const name = /name="([^"]+)"/.exec(head ?? '')?.[1];
    const content = body.join('\r\n\r\n').replace(/\r\n$/, '');
    if (name === 'metadata') meta = JSON.parse(content) as Record<string, unknown>;
    else if (name !== undefined) modules.push(name);
  }
  if (meta === null) return null;
  return {
    bindings: meta['bindings'] as DeployedWorker['bindings'],
    logpush: meta['logpush'] as boolean | undefined,
    observability: meta['observability'] as { enabled: boolean } | undefined,
    modules,
    main: meta['main_module'] as string,
  };
}

/** 假 `security`:内存里的钥匙串;`-i` 模式解析一行 `add-generic-password`。 */
export class FakeSecurity implements ProcessRunner {
  readonly items = new Map<string, string>();
  readonly calls: ProcessSpec[] = [];
  /** 启动失败(工具缺失)。 */
  missing = false;
  /** `-i` 写入时静默不写(工具退出 0,但值没进钥匙串)。 */
  dropWrites = false;
  /** 写入时存进去的是另一个值(读回不一致)。 */
  corruptWrites = false;

  run(spec: ProcessSpec): Promise<ProcessOutcome> {
    this.calls.push(spec);
    if (this.missing) return Promise.resolve({ kind: 'spawn_failed' });
    const a = spec.args;
    if (a[0] === 'find-generic-password') {
      const key = `${a[2]}|${a[4]}`;
      const v = this.items.get(key);
      if (v === undefined) return Promise.resolve({ kind: 'exited', code: 44, stdout: utf8('') });
      return Promise.resolve({ kind: 'exited', code: 0, stdout: utf8(`${v}\n`) });
    }
    if (a.length === 1 && a[0] === '-i') {
      const m = /^add-generic-password( -U)? -s (\S+) -a (\S+) -w (\S+)\n$/.exec(spec.stdin);
      if (m === null) return Promise.resolve({ kind: 'exited', code: 1, stdout: utf8('') });
      const key = `${m[2]}|${m[3]}`;
      // 不带 -U 且已存在:真工具在交互模式里报错但整体仍退出 0
      if (m[1] === undefined && this.items.has(key))
        return Promise.resolve({ kind: 'exited', code: 0, stdout: utf8('') });
      if (!this.dropWrites)
        this.items.set(key, this.corruptWrites ? 'f'.repeat(64) : (m[4] as string));
      return Promise.resolve({ kind: 'exited', code: 0, stdout: utf8('') });
    }
    return Promise.resolve({ kind: 'exited', code: 1, stdout: utf8('') });
  }

  writes(): number {
    return this.calls.filter((c) => c.args[0] === '-i').length;
  }
}
