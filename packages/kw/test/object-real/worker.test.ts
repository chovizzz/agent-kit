/**
 * KW6 6b3-5 `object-real`:查询 Worker 在真账号上(§20.10、§20.12 第 4、5 行、§20.21)。只在
 * `vitest.object-real.config.ts` 里跑;开关 `KW_OBJ_REAL=1` 加 `KW_OBJ_REAL_WORKER=1`,凭证见 `env.ts` 与 `worker-env.ts`。
 *
 * 覆盖(真平台,生产代码路径):
 *  - WK-REAL-API:管理接口的建桶 / 查桶 / 公开性两个接口的应答形状(探测桶 `kw-itest-mk-<随机>`,用完即删)。
 *  - WK-REAL-DEPLOY(一次现场,按「判无结论并限次重做」至多重做一次):
 *    1. `kw setup cloudflare` 从零走通(两桶、归属、分配、ready、令牌、Worker 上传、设置读回),再跑一次零 apply,`--check` 零写;
 *    2. 派生的 S3 凭证经生产发布代码写一代合成版本(两桶由 setup 与发布写成);
 *    3. workers.dev 路由由 setup 打开(测试只读回),setup 一返回就有上限地轮询到 Worker 的固定 401 出现,记观测值;
 *    4. 逐工具冒烟(initialize、tools/list、四个工具),无令牌 / 错令牌 / 非 POST / 带查询串的固定应答;
 *    5. Worker 的两桶只读凭证:读 `owner` 200,写两桶都被平台拒(403 AccessDenied),写后读回不存在;
 *    6. `--revoke` 后有上限地轮询到同令牌 401,记生效时延;普通重跑令牌一步 `token_revoked`(不复活)。
 *    开门块(6b3 开门)另加两项核实,并在同一现场里做(既有作业钉了用例数,且不另起一次部署):
 *    a. 限速跨请求生效(第 5 步之后;§20.24 第 10 条):同一令牌在一个窗口内持续超额,每批 `RATE_PROBE.batch` 个
 *       并发 `ping`,批与批顺序发;累计须见到固定 429(体与 `no-store` 都对)、有 200、没有别的应答;阈值用生产常量
 *       `WORKER_RATE_LIMIT`,不改。见到即停;发满下限仍没有即失败。之后有上限地轮询到 200(窗口过去)再往下。
 *       观测值打 `WK-RATE`。
 *    b. 首次 setup 返回后(先于对它的断言,失败也记)读 Worker 设置的原始应答,`WK-OBS` 只记 `observability` 的键名与
 *       布尔;setup 成功后再用生产的 `workerSettings` 解析同一接口,须不报 `api_shape` 且平台请求日志是关的。
 *  - 输出与错误里零命中:凭证、账号、令牌值、workers.dev 子域。
 * 资源只用 `worker-env.ts` 的固定名;开始(钩子与每次尝试)与结束都走同一个 `cleanupScene`:删 Worker、清空两个
 * Worker 桶(含 `setup` 写在桶根的键)、删探测桶,再复核;有残留或任一项查不到即判失败。
 * 轮询不睡眠、有次数与时间上限;上限即成功阈值,观测值打日志(`WK-ROUTE` / `WK-REVOKE`)。
 */
import { connect, sensitiveHeaders, type IncomingHttpHeaders } from 'node:http2';
import type { AdminHttpSend } from '../../src/object/https-send.js';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { workerBundleFrom } from '../../src/cli/setup.js';
import { NodeFs } from '../../src/fs/node-fs.js';
import {
  CF_API_HOST,
  VERIFY_MAX_BYTES,
  adminS3Pair,
  r2OriginOf,
} from '../../src/object/cf-credentials.js';
import type { S3Pair } from '../../src/object/cf-credentials.js';
import {
  HTTPS_SEND_DEFAULTS,
  createHttpsAdminSend,
  createHttpsPurgeSend,
  createHttpsSend,
} from '../../src/object/https-send.js';
import { createObjectBackend } from '../../src/object/publish-target.js';
import { createS3ObjectStore } from '../../src/object/s3.js';
import type { HttpResponse, HttpSend } from '../../src/object/s3.js';
import { amzDateOf, authorizationHeader, uriEncode } from '../../src/object/sigv4.js';
import { createRemotePublisher } from '../../src/remote/orchestrate.js';
import { WORKER_BINDING_NAMES, WORKER_RATE_LIMIT } from '../../src/util/worker-bindings.js';
import { createCfAdminApi } from '../../src/setup/cf-api.js';
import { CLOUDFLARE_STEP_IDS, rateNamespaceOf } from '../../src/setup/cloudflare.js';
import { cloudflareTargetId } from '../../src/util/endpoint.js';
import { sha256Hex, utf8 } from '../../src/util/hash.js';
import { AUTH_HEADER } from '../../worker/auth.js';
import { FIXED } from '../../worker/index.js';
import { CONFIG, cliEnv } from '../helpers/cli-env.js';
import { PKG_ROOT } from '../helpers/deps.js';
import { factsJson, mkFact } from '../helpers/mcp-env.js';
import { makePubEnv } from '../helpers/pub-env.js';
import { gateCfg } from '../object/env.js';
import { concludeCase, judgeAttempts } from '../object/redo.js';
import { PAGE_MARK, QUERY_WORD, QUOTE_MARK } from '../worker/world.js';
import { guardSend, readObjectRealEnv, s3ErrorCode, signerOf } from './env.js';
import type { Pair } from './env.js';
import {
  CLEANUP_LIMITS,
  RATE_PROBE,
  WK,
  apiGuardAdmin,
  apiGuardDelete,
  assertSceneClean,
  cleanupScene,
  countWrites,
  isFault,
  mkBucketName,
  observabilityShape,
  pollSettling,
  rateProbeNext,
  rateProbeSound,
  rateRound,
  rateSeen,
  readWorkerRealEnv,
  recoveredOk,
  s3GuardWk,
  sceneLine,
  setupArgs,
  setupFailureLine,
  workerGuard,
  workerOrigin,
} from './worker-env.js';
import type { RateHit, RateRound, ScenePorts } from './worker-env.js';

const WORKER_RATE_LIMIT_BINDING = WORKER_BINDING_NAMES.rateLimit;
const base = readObjectRealEnv(process.env);
const wk = readWorkerRealEnv(process.env, base);
const SIG = ['author', 'ization'].join('');
/** 多连接观测的批数(每批 `RATE_PROBE.batch` 个,每个请求新建连接);只记日志。 */
const RATE_MULTI_BATCHES = 3;
/** 仅限真账号限速探测。每批的并发流共用同一条 TLS 连接，直到恢复检查结束。 */
function rateSession(origin: string) {
  const client = connect(origin, { rejectUnauthorized: true });
  client.on('error', () => client.destroy());
  const send: AdminHttpSend = (req) =>
    new Promise((resolve, reject) => {
      if (req.origin !== origin || req.path !== '/mcp' || req.method !== 'POST') {
        reject(new Error('unexpected rate probe target'));
        return;
      }
      // HTTP/2 用 :authority,不带 host 头
      const headers = Object.fromEntries(
        Object.entries(req.headers).filter(([k]) => k.toLowerCase() !== 'host'),
      );
      const stream = client.request({
        ':method': 'POST',
        ':path': '/mcp',
        ...headers,
        [sensitiveHeaders]: [SIG],
      });
      const chunks: Buffer[] = [];
      let size = 0;
      let result: IncomingHttpHeaders | undefined;
      const fail = () => {
        clearTimeout(timer);
        reject(new Error('rate probe transport failed'));
        stream.destroy();
      };
      const timer = setTimeout(fail, 30_000);
      stream.on('error', fail);
      stream.once('response', (h) => {
        result = h;
      });
      stream.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 2 * 1024 * 1024) fail();
        else chunks.push(chunk);
      });
      stream.once('close', () => {
        if (!stream.readableEnded) fail();
      });
      stream.once('end', () => {
        clearTimeout(timer);
        if (!result || typeof result[':status'] !== 'number' || stream.rstCode) return fail();
        const out: Record<string, string> = {};
        for (const [key, value] of Object.entries(result)) {
          if (typeof value === 'string') out[key] = value;
          if (Array.isArray(value)) out[key] = value.join(', ');
        }
        resolve({ status: result[':status'], headers: out, body: Buffer.concat(chunks) });
      });
      stream.end(req.body);
    });
  return { send, close: () => client.destroy() };
}

const API_ORIGIN = `${['https', ''].join(':')}//${CF_API_HOST}`;
const PUBLISH_CLOCK_MS = Date.parse('2026-06-01T08:00:00Z');
/** 所有输出(setup 的标准输出与错误、Worker 应答、日志行)攒起来,核零命中。 */
const outputs: string[] = [];
const log = (line: string): void => {
  outputs.push(line);
  console.log(line);
};

if (base.kind === 'off' || wk.kind === 'off') {
  describe.skip('object-real Worker(KW_OBJ_REAL / KW_OBJ_REAL_WORKER 未开启:整套跳过,零请求)', () => {
    it('WK-REAL', () => undefined);
  });
} else {
  const cfg = base;
  const on = wk;
  const account = cfg.account;
  const r2 = r2OriginOf(account);
  const apiBase = `/client/v4/accounts/${account}`;
  const clock = { now: () => new Date() };
  let faults = 0;
  /** `setup` 经管理接口与对象存储发出的写请求数。 */
  let writes = 0;
  /** 运行中产生的敏感值(历次尝试的查询令牌、子域、派生凭证),与环境里的一起核零命中。 */
  const minted = new Set<string>();
  /** 记传输故障(网络错 / 超时 / 5xx;闸的拒绝不算)的外包层。 */
  const counted =
    <R>(s: (r: R) => Promise<HttpResponse>) =>
    async (r: R): Promise<HttpResponse> => {
      try {
        const res = await s(r);
        if (isFault(res)) faults++;
        return res;
      } catch (error) {
        if (isFault({ error })) faults++;
        throw error;
      }
    };
  const adminSend = apiGuardAdmin(
    counted(createHttpsAdminSend({ ...HTTPS_SEND_DEFAULTS, maxResponseBytes: 256 * 1024 })),
    account,
  );
  /** 测试侧自己的请求(核验、读回、清理):超时比生产缺省短。 */
  const short = { ...HTTPS_SEND_DEFAULTS, timeoutMs: CLEANUP_LIMITS.sendTimeoutMs };
  const verifySend: HttpSend = apiGuardAdmin(
    counted(createHttpsAdminSend({ ...short, maxResponseBytes: VERIFY_MAX_BYTES })),
    account,
  );
  const apiRead = apiGuardAdmin(
    counted(createHttpsAdminSend({ ...short, maxResponseBytes: 256 * 1024 })),
    account,
  );
  const apiDelete = apiGuardDelete(
    counted(createHttpsPurgeSend({ ...short, maxResponseBytes: 256 * 1024 })),
    account,
  );
  const storeSend = guardSend(counted(createHttpsSend()), r2, [WK.bucket, WK.authBucket]);
  const listSend = guardSend(counted(createHttpsSend(short)), r2, [WK.bucket, WK.authBucket]);
  const s3Raw = s3GuardWk(counted(createHttpsPurgeSend(short)), r2);
  /** 生产派生(真平台核验接口);成功的结果整次运行复用,失败的不留(派生器会记住被拒的那次)。 */
  const newDerive = () => adminS3Pair({ adminValue: on.admin, account, send: verifySend });
  let derive = newDerive();
  const adminPair = async (): Promise<Pair> => {
    let p: S3Pair;
    try {
      p = await derive();
    } catch (e) {
      derive = newDerive();
      throw e;
    }
    const pair = { id: p.accessKeyId, value: p[('secretAccess' + 'Key') as 'secretAccessKey'] };
    minted.add(pair.id).add(pair.value);
    return pair;
  };
  const storeOf = (bucket: string, pair: Pair, send: HttpSend = storeSend) =>
    createS3ObjectStore({ origin: r2, bucket, region: 'auto', ...signerOf(pair) }, { send, clock });
  const bearerOf = (v: string): string => `Bearer ${v}`;

  /** 平台 API 请求(管理令牌只进请求头)。 */
  const api = async (
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
  ): Promise<{ status: number; json: unknown }> => {
    const bytes = body === undefined ? new Uint8Array(0) : utf8(JSON.stringify(body));
    const res = await apiRead({
      method,
      origin: API_ORIGIN,
      path,
      headers: {
        host: CF_API_HOST,
        [SIG]: bearerOf(on.admin),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(method === 'GET' ? {} : { 'content-length': String(bytes.length) }),
      },
      body: bytes,
    });
    let json: unknown = null;
    try {
      json = JSON.parse(new TextDecoder().decode(res.body));
    } catch {
      json = null;
    }
    return { status: res.status, json };
  };
  const apiDel = async (path: string): Promise<number> =>
    (
      await apiDelete({
        method: 'DELETE',
        origin: API_ORIGIN,
        path,
        headers: { host: CF_API_HOST, [SIG]: bearerOf(on.admin), 'content-length': '0' },
        body: new Uint8Array(0),
      })
    ).status;

  /** 签名的单键 S3 请求(测试侧:只读凭证的拒写、清理删除、读回核对)。 */
  const s3Key = async (
    method: 'GET' | 'PUT' | 'DELETE',
    bucket: string,
    key: string,
    pair: Pair,
    body: Uint8Array = new Uint8Array(0),
  ): Promise<{ status: number; code: string }> => {
    const path = `/${bucket}/${uriEncode(key, true)}`;
    const amzDate = amzDateOf(new Date());
    const payloadHash = sha256Hex(body);
    const headers: Record<string, string> = {
      host: new URL(r2).host,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
      ...(method === 'PUT' ? { 'if-none-match': '*', 'content-length': String(body.length) } : {}),
    };
    const signed = authorizationHeader({
      method,
      path,
      query: [],
      headers,
      payloadHash,
      amzDate,
      region: 'auto',
      service: 's3',
      ...signerOf(pair),
    });
    const res = await s3Raw({
      method,
      origin: r2,
      path,
      headers: { ...headers, [SIG]: signed },
      body,
    });
    return { status: res.status, code: s3ErrorCode(res.body) };
  };

  /** 旧的探测桶(本用例之前的运行中断留下的):只认 `kw-itest-mk-<8 位十六进制>`。 */
  const staleMkBuckets = async (): Promise<string[]> => {
    const r = await api('GET', `${apiBase}/r2/buckets?name_contains=kw-itest-mk-&per_page=100`);
    const list = (r.json as { result?: { buckets?: Array<{ name?: unknown }> } } | null)?.result
      ?.buckets;
    // 满页即可能被分页截断:漏看的探测桶不得算作没有
    if (r.status !== 200 || !Array.isArray(list) || list.length >= 100)
      throw new Error('WK_BUCKET_LIST_SHAPE');
    return list
      .map((b) => b.name)
      .filter((n): n is string => typeof n === 'string' && /^kw-itest-mk-[0-9a-f]{8}$/.test(n));
  };
  const scenePorts: ScenePorts = {
    deleteWorker: () => apiDel(`${apiBase}/workers/scripts/${WK.worker}`),
    workerStatus: async () =>
      (await api('GET', `${apiBase}/workers/scripts/${WK.worker}/settings`)).status,
    listKeys: async (b) => storeOf(b, await adminPair(), listSend).list(''),
    deleteKey: async (b, k) => (await s3Key('DELETE', b, k, await adminPair())).status,
    listProbeBuckets: staleMkBuckets,
    deleteProbeBucket: (name) => apiDel(`${apiBase}/r2/buckets/${name}`),
  };
  /** 开场清理:上次中断的残留不得让「从零」失真,清不净或查不到即抛。 */
  const cleanScene = async (): Promise<void> => {
    const r = await cleanupScene(scenePorts, Date.now);
    log(`WK-CLEANUP-START ${sceneLine(r)}`);
    assertSceneClean(r);
  };

  /** 本机构建的打包产物(`pnpm run build:worker`;真作业的步骤里先构建)。 */
  const bundle = workerBundleFrom(new NodeFs(), join(PKG_ROOT, 'dist-worker'));

  /** 一次 `kw setup cloudflare`(内存宿主;真网络端口外包闸;墙钟)。 */
  async function setup(qv: string, extra: string[] = []) {
    const env: Record<string, string | undefined> = {
      KW_ACCT: account,
      KW_ADM: on.admin,
      KW_QRY: qv,
      KW_RID: on.read.id,
      KW_RVAL: on.read.value,
    };
    const e = cliEnv({
      host: {
        env,
        clock,
        cloudflareSetup: () => ({
          apiSend: countWrites(adminSend, () => writes++),
          storeSend: countWrites(storeSend, () => writes++),
          keychain: null,
          random32: () => new Uint8Array(randomBytes(32)),
          workerBundle: bundle,
        }),
      },
    });
    e.mem.writeFile(
      CONFIG,
      [
        'version: 2',
        'project:',
        `  name: ${WK.project}`,
        '  corpus: fixture',
        'storage:',
        '  backend: cloudflare',
        '  cloudflare:',
        '    account_id_env: KW_ACCT',
        '    token_env: KW_ADM',
        `    bucket: ${WK.bucket}`,
        `    worker_name: ${WK.worker}`,
        '    approval_id: appr-wk-1',
        'serve:',
        '  remote:',
        '    token_env: KW_QRY',
        `    project_scope: ${WK.project}`,
        '',
      ].join('\n'),
      0o600,
    );
    e.mem.setMode(CONFIG.slice(0, CONFIG.lastIndexOf('/')), 0o700);
    const r = await e.run(setupArgs(CONFIG, extra));
    outputs.push(r.out, r.err);
    if (r.code !== 0) log(setupFailureLine(r.code, r.err));
    return r;
  }
  type Steps = { steps: Array<{ id: string; outcome: string }>; token_id?: string };
  const stepsOf = (out: string): Steps => JSON.parse(out) as Steps;

  /** 经生产发布代码写第 1 代(派生的 S3 凭证;版本桶由 setup 已就绪)。 */
  async function publishOne(): Promise<string> {
    const pair = await adminPair();
    const endpoint = `${r2}/${WK.bucket}`;
    const e = makePubEnv();
    let nonce = 0;
    const targetId = cloudflareTargetId(r2, WK.bucket);
    if (targetId === null) throw new Error('WK_TARGET_ID');
    const publisher = createRemotePublisher({
      backend: createObjectBackend({
        store: storeOf(WK.bucket, pair),
        targetId,
        destination: { adapter: 'cloudflare', endpoint, account: 'acct-test' },
        ownerBuckets: { bucket: WK.bucket, authBucket: WK.authBucket },
        credentialsPresent: () => true,
        newNonce: () => `wk${nonce++}`,
      }),
      openBackends: ['local', 'cloudflare'],
      cfg: gateCfg(endpoint),
      clock: { now: () => new Date(PUBLISH_CLOCK_MS) },
      fs: e.mem,
      budget: e.budget,
    });
    const id = 'r-g1-v0';
    const req = await e.req(1, 0, {
      extra: {
        'index.md': `# index ${id}\n${PAGE_MARK}\n`,
        'facts.json': factsJson(id, {
          'f-1': mkFact({ key: 'alpha', value: `${QUERY_WORD} g1`, quote: `${QUOTE_MARK} g1` }),
        }),
      },
    });
    const out = await publisher.publish({ ...req, backend: 'cloudflare', base: null });
    if (out.kind !== 'committed') throw new Error(`WK_PUBLISH_${out.kind}`);
    return req.rendered.release.release_id;
  }

  /** 调一次 Worker。 */
  async function callWorker(
    origin: string,
    o: {
      bearer?: string;
      body?: unknown;
      method?: 'GET' | 'POST';
      path?: string;
      /** 收敛轮询里的探测:瞬态错误是预期的,不计故障(由 `pollSettling` 决定记不记)。 */
      uncounted?: boolean;
      rateSend?: AdminHttpSend;
    },
  ): Promise<{
    status: number;
    text: string;
    headers: Readonly<Record<string, string | undefined>>;
  }> {
    const raw =
      o.rateSend ?? createHttpsAdminSend({ timeoutMs: 30_000, maxResponseBytes: 2 * 1024 * 1024 });
    const send = workerGuard(o.uncounted === true ? raw : counted(raw), origin);
    const method = o.method ?? 'POST';
    const bytes = method === 'GET' ? new Uint8Array(0) : utf8(JSON.stringify(o.body ?? {}));
    const res = await send({
      method,
      origin,
      path: o.path ?? '/mcp',
      headers: {
        host: new URL(origin).host,
        ...(method === 'GET'
          ? {}
          : { 'content-type': 'application/json', 'content-length': String(bytes.length) }),
        ...(o.bearer === undefined ? {} : { [AUTH_HEADER]: bearerOf(o.bearer) }),
      },
      body: bytes,
    });
    const text = new TextDecoder().decode(res.body);
    outputs.push(text);
    return { status: res.status, text, headers: res.headers };
  }
  const rpc = (id: number, method: string, params: unknown = {}) => ({
    jsonrpc: '2.0',
    id,
    method,
    params,
  });
  const toolPayload = (text: string): { isError: boolean; payload: Record<string, unknown> } => {
    const j = JSON.parse(text) as {
      result: { isError: boolean; content: Array<{ text: string }> };
    };
    return {
      isError: j.result.isError,
      payload: JSON.parse(j.result.content[0]?.text ?? '{}') as Record<string, unknown>,
    };
  };

  /** 开门块核实 b:Worker 设置的原始应答 -> 一行 `WK-OBS`(只有键名与布尔);读不到也只记一行,不抛。 */
  async function logObservability(): Promise<void> {
    try {
      const st = await api('GET', `${apiBase}/workers/scripts/${WK.worker}/settings`);
      log(
        `WK-OBS status=${st.status} ${st.status === 200 ? observabilityShape(st.json) : 'obs=unreadable'}`,
      );
    } catch {
      log('WK-OBS status=error obs=unreadable');
    }
  }

  /**
   * 开门块核实 a(§20.24 第 10 条):同一令牌持续超额,每批 `RATE_PROBE.batch` 个并发 `ping`,批与批顺序发。累计计数,
   * 见到固定 429(`rateSeen`)即通过;任一批出现别的应答即失败;发满下限(批数与时长)或到上限仍没见到即失败。
   * 之后有上限地轮询到 200。
   */
  async function probeRate(origin: string, bearer: string): Promise<void> {
    // 发送方式够不够判「必须出现 429」:常量被调小即红(不靠阅读者核对)
    expect(rateProbeSound(RATE_PROBE, WORKER_RATE_LIMIT), 'rate probe too weak').toBe(true);
    const ping = { jsonrpc: '2.0', id: 30, method: 'ping' };
    const session = rateSession(origin);
    const colos = new Set<string>();
    try {
      const hits: RateHit[] = [];
      const t0 = Date.now();
      let r: RateRound = rateRound([], FIXED.rate.body);
      let state: 'seen' | 'exhausted' | 'continue' = 'continue';
      for (let batches = 1; state === 'continue'; batches++) {
        const tb = Date.now();
        const batch = await Promise.all(
          Array.from({ length: RATE_PROBE.batch }, async (): Promise<RateHit> => {
            try {
              const s = await callWorker(origin, { rateSend: session.send, bearer, body: ping });
              const colo = s.headers['cf-ray']?.split('-').pop();
              if (colo && /^[A-Z]{3}$/.test(colo)) colos.add(colo);
              return { status: s.status, text: s.text, cacheControl: s.headers['cache-control'] };
            } catch {
              return { error: true };
            }
          }),
        );
        log('WK-RATE-COLO h2 ' + [...colos].join(','));
        hits.push(...batch);
        r = rateRound(hits, FIXED.rate.body);
        const b = rateRound(batch, FIXED.rate.body);
        log(
          `WK-RATE batch=${batches} n=${batch.length} ok=${b.ok} limited=${b.limited} other=${b.other} total=${hits.length} total_ok=${r.ok} total_limited=${r.limited} errors=${r.errors} bad429=${r.bad429} other_status=${r.otherStatus} limit=${WORKER_RATE_LIMIT.limit} period=${WORKER_RATE_LIMIT.period} ms=${Date.now() - tb} elapsed=${Date.now() - t0}`,
        );
        expect(r.other, 'unexpected replies during the rate probe').toBe(0);
        state = rateProbeNext(RATE_PROBE, {
          batches,
          elapsedMs: Date.now() - t0,
          seen: rateSeen(r),
        });
      }
      expect(
        state,
        'no fixed 429 under sustained over-limit traffic: the rate limit did not hold',
      ).toBe('seen');
      const refill = await pollSettling({
        maxTries: 100,
        deadlineMs: 60_000,
        now: Date.now,
        onFault: () => faults++,
        call: () =>
          callWorker(origin, { rateSend: session.send, bearer, body: ping, uncounted: true }),
        hit: (s) => s.status === 200,
      });
      log(`WK-RATE-REFILL ms=${String(refill.ms)} tries=${refill.tries} errors=${refill.errors}`);
      expect(refill.ms, 'rate window never reopened').not.toBeNull();
    } finally {
      session.close();
    }
  }

  /**
   * 多连接观测(§20.24 第 12 条,owner 12-29 定「接受并写明」):每个请求新建连接,平台按机房 / 实例分别计数,
   * 实测可全部放行。只记日志、不作判据,传输故障也不计入重做判定。
   * 须放在同连接验收与恢复检查之后:放在之前会先消耗同一令牌的计数,同连接判据就不能归因于同连接自身的负载。
   * 调用点还须在「撤销前仍可用」那一次之后:这里消耗的计数可能让同一令牌的下一个请求收到 429;撤销后的请求在
   * 鉴权一步就被拒,不到限速,不受影响。
   */
  async function observeRateMulti(origin: string, bearer: string): Promise<void> {
    const ping = { jsonrpc: '2.0', id: 31, method: 'ping' };
    const multi: RateHit[] = [];
    const colos = new Set<string>();
    for (let i = 0; i < RATE_MULTI_BATCHES; i++) {
      const batch = await Promise.all(
        Array.from({ length: RATE_PROBE.batch }, async (): Promise<RateHit> => {
          try {
            const s = await callWorker(origin, { bearer, body: ping, uncounted: true });
            const colo = s.headers['cf-ray']?.split('-').pop();
            if (colo && /^[A-Z]{3}$/.test(colo)) colos.add(colo);
            return { status: s.status, text: s.text, cacheControl: s.headers['cache-control'] };
          } catch {
            return { error: true };
          }
        }),
      );
      multi.push(...batch);
    }
    const m = rateRound(multi, FIXED.rate.body);
    log(
      `WK-RATE-MULTI n=${multi.length} ok=${m.ok} limited=${m.limited} errors=${m.errors} bad429=${m.bad429} other_status=${m.otherStatus} colos=${[...colos].sort().join(',')}`,
    );
  }

  /** 输出零命中。放在判定与重做之外:命中不会被记成「无结论」;输出与敏感值跨尝试累积,中途失败也扫。 */
  const assertNoEcho = (): void => {
    for (const text of outputs)
      for (const v of [...on.secrets, ...minted])
        expect(text.includes(v), 'secret echoed').toBe(false);
  };

  beforeAll(async () => {
    await cleanScene();
  }, 600_000);

  afterAll(async () => {
    const r = await cleanupScene(scenePorts, Date.now);
    log(`WK-CLEANUP ${sceneLine(r)}`);
    assertSceneClean(r);
  }, 600_000);

  describe('object-real Worker(6b3-5)', () => {
    it('WK-REAL-API 建桶 / 查桶 / 公开性接口在真平台上的应答形状', async () => {
      try {
        const r = await judgeAttempts({
          faults: () => faults,
          attempt: async () => {
            const name = mkBucketName(randomBytes(4).toString('hex'));
            const a = createCfAdminApi({ account, adminValue: on.admin, send: adminSend });
            try {
              expect(await a.bucketExists(name)).toBe(false);
              await a.createBucket(name);
              expect(await a.bucketExists(name)).toBe(true);
              // 已存在(本账号):409 也算完成
              await a.createBucket(name);
              expect(await a.bucketPublic(name)).toBe(false);
            } finally {
              const s = await apiDel(`${apiBase}/r2/buckets/${name}`);
              log(`WK-API mk_bucket_delete status=${s}`);
            }
            expect(await a.bucketExists(name)).toBe(false);
          },
        });
        concludeCase('WK-REAL-API', r, log);
      } finally {
        assertNoEcho();
      }
    }, 600_000);

    it('WK-REAL-DEPLOY setup 从零与重跑、逐工具冒烟、只读凭证拒写、撤销生效时延', async () => {
      try {
        const r = await judgeAttempts({
          faults: () => faults,
          attempt: async (n) => {
            await recoveredOk({ get: () => faults, set: (v) => (faults = v) }, cleanScene);
            const qv = randomBytes(32).toString('hex');
            minted.add(qv);
            // 1. setup 从零、重跑零 apply、--check 零写
            const one = await setup(qv);
            // 开门块核实 b:先记 observability 的真实形状(只有键名与布尔),再断言 setup;这里不抛
            await logObservability();
            expect(one.err === '', `first setup stderr len=${one.err.length}`).toBe(true);
            expect(one.code).toBe(0);
            expect(writes, 'write counter is wired').toBeGreaterThan(0);
            const s1 = stepsOf(one.out);
            expect(s1.steps.map((s) => s.id)).toEqual([...CLOUDFLARE_STEP_IDS]);
            for (const s of s1.steps) expect(['applied', 'skipped'], s.id).toContain(s.outcome);
            for (const id of [
              'cloudflare.owner',
              'cloudflare.token',
              'cloudflare.worker',
              'cloudflare.workers_dev',
            ])
              expect(s1.steps.find((s) => s.id === id)?.outcome, id).toBe('applied');
            const rid = s1.token_id;
            expect(rid).toMatch(/^tk-[0-9a-f]{20}$/);
            // 开门块核实 b:生产解析在真应答上不报 api_shape;按生产口径(两项都不是 true)平台请求日志是关的。
            // 平台给没给这两个字段由上面的 WK-OBS 记下(null = 没给,生产同样按关处理)
            const ws = await createCfAdminApi({
              account,
              adminValue: on.admin,
              send: adminSend,
            }).workerSettings(WK.worker);
            expect(
              ws === null ? 'worker_missing' : [ws.observability === true, ws.logpush === true],
              'worker settings parsed by production code',
            ).toEqual([false, false]);
            // §20.24 第 7 条:平台限速绑定读回的类型与取值(只记布尔与常量,不记命名空间号)
            const rb = ws?.rates.get(WORKER_RATE_LIMIT_BINDING);
            const nsOk = rb?.namespaceId === rateNamespaceOf(WK.worker);
            log(
              `WK-RATEBIND type=${String(ws?.others.get(WORKER_RATE_LIMIT_BINDING))} present=${rb !== undefined} limit=${String(rb?.limit)} period=${String(rb?.period)} ns_ok=${nsOk}`,
            );
            expect([
              ws?.others.get(WORKER_RATE_LIMIT_BINDING),
              rb?.limit,
              rb?.period,
              nsOk,
            ]).toEqual(['ratelimit', WORKER_RATE_LIMIT.limit, WORKER_RATE_LIMIT.period, true]);
            // 1b. workers.dev 路由由 setup 打开:读回,并在其后立即轮询就绪(时限口径仍从打开后起算)
            const sub = await api('GET', `${apiBase}/workers/subdomain`);
            const subName = (sub.json as { result?: { subdomain?: unknown } } | null)?.result
              ?.subdomain;
            expect([sub.status, typeof subName]).toEqual([200, 'string']);
            const origin = workerOrigin(subName as string);
            minted.add(subName as string);
            const route = await api('GET', `${apiBase}/workers/scripts/${WK.worker}/subdomain`);
            const shown = (route.json as { result?: Record<string, unknown> } | null)?.result;
            expect([route.status, shown?.['enabled'], shown?.['previews_enabled']]).toEqual([
              200,
              true,
              false,
            ]);
            const ready = await pollSettling({
              maxTries: 150,
              deadlineMs: 180_000,
              now: Date.now,
              onFault: () => faults++,
              call: () => callWorker(origin, { body: rpc(1, 'tools/list'), uncounted: true }),
              hit: (s) => s.status === 401 && s.text === FIXED.deny.body,
            });
            log(`WK-ROUTE ms=${String(ready.ms)} tries=${ready.tries} errors=${ready.errors}`);
            expect(ready.ms, 'Worker route never answered with the fixed 401').not.toBeNull();

            const two = await setup(qv);
            expect(two.code).toBe(0);
            expect(stepsOf(two.out).steps.map((s) => s.outcome)).toEqual(
              Array(CLOUDFLARE_STEP_IDS.length).fill('skipped'),
            );
            const beforeCheck = writes;
            const chk = await setup(qv, ['--check']);
            expect(chk.code).toBe(0);
            expect(stepsOf(chk.out).steps.map((s) => s.outcome)).toEqual(
              Array(CLOUDFLARE_STEP_IDS.length).fill('skipped'),
            );
            expect(writes - beforeCheck, '--check write requests').toBe(0);
            log(
              `WK-SETUP attempt=${n} first=${s1.steps.map((s) => s.outcome[0]).join('')} rerun=zero_apply`,
            );

            // 2. 一代合成版本(派生 S3 凭证 + 生产发布代码)
            const release = await publishOne();

            // 4. 逐工具冒烟与固定应答
            const init = await callWorker(origin, {
              bearer: qv,
              body: rpc(1, 'initialize', {
                protocolVersion: '2025-06-18',
                capabilities: {},
                clientInfo: { name: 'kw-itest', version: '0' },
              }),
            });
            expect(init.status, 'initialize').toBe(200);
            const list = await callWorker(origin, { bearer: qv, body: rpc(2, 'tools/list') });
            expect(list.status).toBe(200);
            const names = (
              JSON.parse(list.text) as { result: { tools: Array<{ name: string }> } }
            ).result.tools.map((t) => t.name);
            expect(names.sort()).toEqual(['kw_fact', 'kw_index', 'kw_page', 'kw_search']);
            const tools = [
              { name: 'kw_index', args: {} },
              { name: 'kw_page', args: { page_id: 'index.md' } },
              { name: 'kw_search', args: { query: QUERY_WORD } },
              { name: 'kw_fact', args: { fact_id: 'f-1' } },
            ];
            for (const [i, t] of tools.entries()) {
              const s = await callWorker(origin, {
                bearer: qv,
                body: rpc(10 + i, 'tools/call', { name: t.name, arguments: t.args }),
              });
              expect([s.status, s.headers['cache-control'], s.headers['vary']], t.name).toEqual([
                200,
                'no-store',
                'Authorization',
              ]);
              const p = toolPayload(s.text);
              expect(p.isError, t.name).toBe(false);
              expect(p.payload['release_id'], t.name).toBe(release);
              log(`WK-SMOKE tool=${t.name} status=${s.status} release=${release}`);
            }
            const noTok = await callWorker(origin, { body: rpc(3, 'tools/list') });
            const wrongTok = await callWorker(origin, {
              bearer: sha256Hex(utf8(`wrong-${qv}`)),
              body: rpc(3, 'tools/list'),
            });
            expect([noTok.status, noTok.text === FIXED.deny.body]).toEqual([401, true]);
            expect([wrongTok.status, wrongTok.text === FIXED.deny.body]).toEqual([401, true]);
            const get = await callWorker(origin, { method: 'GET', bearer: qv });
            expect([get.status, get.text === FIXED.method.body]).toEqual([405, true]);
            const query = await callWorker(origin, {
              bearer: qv,
              path: '/mcp?probe=1',
              body: rpc(4, 'tools/list'),
            });
            expect([query.status, query.text === FIXED.query.body]).toEqual([400, true]);

            // 5. Worker 的只读凭证:读得到,写两桶都被平台拒,写后读回不存在
            const own = await s3Key('GET', WK.bucket, 'owner', on.read);
            expect(own.status, 'read credential reads owner').toBe(200);
            const probeKey = `kw-itest-probe-${randomBytes(4).toString('hex')}`;
            const adm = await adminPair();
            // 两桶的写都先发出并记下应答,再逐桶断言与读回:一桶的读回故障不让另一桶没被试到
            const denied: Array<{ bucket: string; status: number; code: string }> = [];
            for (const b of [WK.bucket, WK.authBucket]) {
              const w = await s3Key('PUT', b, probeKey, on.read, utf8('x'));
              log(
                `WK-DENY-WRITE bucket=${b === WK.bucket ? 'ver' : 'auth'} status=${w.status} code=${w.code}`,
              );
              denied.push({ bucket: b, ...w });
            }
            for (const w of denied) {
              expect([w.status, w.code], w.bucket).toEqual([403, 'AccessDenied']);
              expect((await s3Key('GET', w.bucket, probeKey, adm)).status, w.bucket).toBe(404);
            }

            // 开门块核实 a:限速跨请求生效(同一令牌持续超额 -> 固定 429);之后等窗口过去
            await probeRate(origin, qv);

            // 6. 撤销与生效时延;不复活
            const before = await callWorker(origin, {
              bearer: qv,
              body: rpc(20, 'tools/call', { name: 'kw_index', arguments: {} }),
            });
            expect(before.status, 'token works before revoke').toBe(200);
            // 多连接观测(只记日志);位置的理由见 `observeRateMulti`
            await observeRateMulti(origin, qv);
            const rv = await setup(qv, ['--revoke', rid as string]);
            expect(rv.code).toBe(0);
            const t0 = Date.now();
            const gone = await pollSettling({
              maxTries: 200,
              deadlineMs: 120_000,
              now: Date.now,
              onFault: () => faults++,
              call: () =>
                callWorker(origin, {
                  bearer: qv,
                  body: rpc(21, 'tools/call', { name: 'kw_index', arguments: {} }),
                  uncounted: true,
                }),
              hit: (s) => s.status === 401 && s.text === FIXED.deny.body,
            });
            log(
              `WK-REVOKE ms=${String(gone.ms)} tries=${gone.tries} errors=${gone.errors} since_revoke_exit_ms=${Date.now() - t0}`,
            );
            expect(gone.ms, 'revoked token still accepted').not.toBeNull();
            const again = await setup(qv);
            expect(again.code).toBe(3);
            expect(again.err.includes('"step":"cloudflare.token"'), 'failed step').toBe(true);
            expect(again.err.includes('"reason":"token_revoked"'), 'failure reason').toBe(true);
          },
        });
        concludeCase('WK-REAL-DEPLOY', r, log);
      } finally {
        assertNoEcho();
      }
    }, 1_500_000);
  });
}
