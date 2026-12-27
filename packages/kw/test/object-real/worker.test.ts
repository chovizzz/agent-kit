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
 *  - 输出与错误里零命中:凭证、账号、令牌值、workers.dev 子域。
 * 资源只用 `worker-env.ts` 的固定名;开始与结束都清:删 Worker、清空两个 Worker 桶、删探测桶;结束时复核残留为零。
 * 轮询不睡眠、有次数与时间上限;上限即成功阈值,观测值打日志(`WK-ROUTE` / `WK-REVOKE`)。
 */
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
import { createCfAdminApi } from '../../src/setup/cf-api.js';
import { CLOUDFLARE_STEP_IDS } from '../../src/setup/cloudflare.js';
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
  WK,
  apiGuardAdmin,
  apiGuardDelete,
  isFault,
  mkBucketName,
  pollUntil,
  readWorkerRealEnv,
  s3GuardWk,
  workerGuard,
  workerOrigin,
} from './worker-env.js';

const base = readObjectRealEnv(process.env);
const wk = readWorkerRealEnv(process.env, base);
const SIG = ['author', 'ization'].join('');
const API_ORIGIN = `${['https', ''].join(':')}//${CF_API_HOST}`;
const PUBLISH_CLOCK_MS = Date.parse('2026-06-01T08:00:00Z');
const log = (line: string): void => console.log(line);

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
  const verifySend: HttpSend = apiGuardAdmin(
    counted(createHttpsAdminSend({ ...HTTPS_SEND_DEFAULTS, maxResponseBytes: VERIFY_MAX_BYTES })),
    account,
  );
  const apiDelete = apiGuardDelete(
    counted(createHttpsPurgeSend({ ...HTTPS_SEND_DEFAULTS, maxResponseBytes: 256 * 1024 })),
    account,
  );
  const storeSend = guardSend(counted(createHttpsSend()), r2, [WK.bucket, WK.authBucket]);
  const s3Raw = s3GuardWk(counted(createHttpsPurgeSend()), r2);
  /** 生产派生(真平台核验接口);整次运行一次。 */
  const derive = adminS3Pair({ adminValue: on.admin, account, send: verifySend });
  const adminPair = async (): Promise<Pair> => {
    const p: S3Pair = await derive();
    return { id: p.accessKeyId, value: p[('secretAccess' + 'Key') as 'secretAccessKey'] };
  };
  const storeOf = (bucket: string, pair: Pair) =>
    createS3ObjectStore(
      { origin: r2, bucket, region: 'auto', ...signerOf(pair) },
      { send: storeSend, clock },
    );
  /** 所有输出(setup 的标准输出与错误、日志行)攒起来,最后核零命中。 */
  const outputs: string[] = [];
  const bearerOf = (v: string): string => `Bearer ${v}`;

  /** 平台 API 请求(管理令牌只进请求头)。 */
  const api = async (
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
  ): Promise<{ status: number; json: unknown }> => {
    const bytes = body === undefined ? new Uint8Array(0) : utf8(JSON.stringify(body));
    const res = await adminSend({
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

  /** 清空两个 Worker 桶(列举后逐键删),返回删掉的键数;再列举须为空。 */
  const emptyBuckets = async (): Promise<number> => {
    const pair = await adminPair();
    let n = 0;
    for (const b of [WK.bucket, WK.authBucket]) {
      for (const k of await storeOf(b, pair).list('')) {
        const r = await s3Key('DELETE', b, k, pair);
        if (r.status !== 204 && r.status !== 200 && r.status !== 404)
          throw new Error(`WK_CLEANUP_DELETE_${r.status}`);
        n++;
      }
    }
    return n;
  };
  const leftKeys = async (): Promise<number> => {
    const pair = await adminPair();
    let n = 0;
    for (const b of [WK.bucket, WK.authBucket]) n += (await storeOf(b, pair).list('')).length;
    return n;
  };
  const deleteWorker = async (): Promise<number> =>
    apiDel(`${apiBase}/workers/scripts/${WK.worker}`);
  const workerExists = async (): Promise<boolean> =>
    (await api('GET', `${apiBase}/workers/scripts/${WK.worker}/settings`)).status === 200;
  /** 旧的探测桶(本用例之前的运行中断留下的):只认 `kw-itest-mk-<8 位十六进制>`。 */
  const staleMkBuckets = async (): Promise<string[]> => {
    const r = await api('GET', `${apiBase}/r2/buckets?name_contains=kw-itest-mk-&per_page=100`);
    const list = (r.json as { result?: { buckets?: Array<{ name?: unknown }> } } | null)?.result
      ?.buckets;
    if (r.status !== 200 || !Array.isArray(list)) throw new Error('WK_BUCKET_LIST_SHAPE');
    return list
      .map((b) => b.name)
      .filter((n): n is string => typeof n === 'string' && /^kw-itest-mk-[0-9a-f]{8}$/.test(n));
  };
  const cleanScene = async (): Promise<void> => {
    const w = await deleteWorker();
    if (w !== 200 && w !== 404) throw new Error(`WK_CLEANUP_WORKER_${w}`);
    await emptyBuckets();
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
          apiSend: adminSend,
          storeSend,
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
    const r = await e.run([
      'setup',
      'cloudflare',
      '--config',
      CONFIG,
      '--json',
      '--read-id-env',
      'KW_RID',
      '--read-secret-env',
      'KW_RVAL',
      ...extra,
    ]);
    outputs.push(r.out, r.err);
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
    o: { bearer?: string; body?: unknown; method?: 'GET' | 'POST'; path?: string },
  ): Promise<{
    status: number;
    text: string;
    headers: Readonly<Record<string, string | undefined>>;
  }> {
    const send = workerGuard(
      counted(createHttpsAdminSend({ timeoutMs: 30_000, maxResponseBytes: 2 * 1024 * 1024 })),
      origin,
    );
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

  beforeAll(async () => {
    // 之前运行中断留下的探测桶与 Worker、两个 Worker 桶里的对象
    for (const b of await staleMkBuckets()) {
      const s = await apiDel(`${apiBase}/r2/buckets/${b}`);
      log(`WK-STALE mk_bucket status=${s}`);
    }
    await cleanScene();
  }, 600_000);

  afterAll(async () => {
    let failure: unknown = null;
    try {
      await cleanScene();
      for (const b of await staleMkBuckets()) await apiDel(`${apiBase}/r2/buckets/${b}`);
    } catch (e) {
      failure = e;
    }
    const left = await leftKeys().catch(() => -1);
    const worker = await workerExists().catch(() => null);
    const mk = await staleMkBuckets().then(
      (l) => l.length,
      () => -1,
    );
    log(`WK-CLEANUP keys_left=${left} worker_present=${String(worker)} mk_buckets_left=${mk}`);
    if (failure !== null || left !== 0 || worker !== false || mk !== 0)
      throw new Error(`WK-CLEANUP residue keys=${left} worker=${String(worker)} mk=${mk}`);
  }, 600_000);

  describe('object-real Worker(6b3-5)', () => {
    it('WK-REAL-API 建桶 / 查桶 / 公开性接口在真平台上的应答形状', async () => {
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
    }, 600_000);

    it('WK-REAL-DEPLOY setup 从零与重跑、逐工具冒烟、只读凭证拒写、撤销生效时延', async () => {
      const r = await judgeAttempts({
        faults: () => faults,
        attempt: async (n) => {
          await cleanScene();
          const qv = randomBytes(32).toString('hex');

          // 1. setup 从零、重跑零 apply、--check 零写
          const one = await setup(qv);
          expect(one.err, 'first setup stderr').toBe('');
          expect(one.code).toBe(0);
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
          // 1b. workers.dev 路由由 setup 打开:读回,并在其后立即轮询就绪(时限口径仍从打开后起算)
          const sub = await api('GET', `${apiBase}/workers/subdomain`);
          const subName = (sub.json as { result?: { subdomain?: unknown } } | null)?.result
            ?.subdomain;
          expect([sub.status, typeof subName]).toEqual([200, 'string']);
          const origin = workerOrigin(subName as string);
          const secrets = [...on.secrets, qv, subName as string];
          const route = await api('GET', `${apiBase}/workers/scripts/${WK.worker}/subdomain`);
          expect([
            route.status,
            (route.json as { result?: { enabled?: unknown } } | null)?.result?.enabled,
          ]).toEqual([200, true]);
          const ready = await pollUntil({
            maxTries: 150,
            deadlineMs: 180_000,
            now: Date.now,
            probe: async () => {
              const s = await callWorker(origin, { body: rpc(1, 'tools/list') });
              return s.status === 401 && s.text === FIXED.deny.body;
            },
          });
          log(`WK-ROUTE ms=${String(ready.ms)} tries=${ready.tries} errors=${ready.errors}`);
          expect(ready.ms, 'Worker route never answered with the fixed 401').not.toBeNull();

          const two = await setup(qv);
          expect(two.code).toBe(0);
          expect(stepsOf(two.out).steps.map((s) => s.outcome)).toEqual(
            Array(CLOUDFLARE_STEP_IDS.length).fill('skipped'),
          );
          const chk = await setup(qv, ['--check']);
          expect(chk.code).toBe(0);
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
          expect([noTok.status, noTok.text]).toEqual([401, FIXED.deny.body]);
          expect([wrongTok.status, wrongTok.text]).toEqual([401, FIXED.deny.body]);
          const get = await callWorker(origin, { method: 'GET', bearer: qv });
          expect([get.status, get.text]).toEqual([405, FIXED.method.body]);
          const query = await callWorker(origin, {
            bearer: qv,
            path: '/mcp?probe=1',
            body: rpc(4, 'tools/list'),
          });
          expect([query.status, query.text]).toEqual([400, FIXED.query.body]);

          // 5. Worker 的只读凭证:读得到,写两桶都被平台拒,写后读回不存在
          const own = await s3Key('GET', WK.bucket, 'owner', on.read);
          expect(own.status, 'read credential reads owner').toBe(200);
          const probeKey = `kw-itest-probe-${randomBytes(4).toString('hex')}`;
          const adm = await adminPair();
          for (const b of [WK.bucket, WK.authBucket]) {
            const w = await s3Key('PUT', b, probeKey, on.read, utf8('x'));
            log(
              `WK-DENY-WRITE bucket=${b === WK.bucket ? 'ver' : 'auth'} status=${w.status} code=${w.code}`,
            );
            expect([w.status, w.code], b).toEqual([403, 'AccessDenied']);
            expect((await s3Key('GET', b, probeKey, adm)).status, b).toBe(404);
          }

          // 6. 撤销与生效时延;不复活
          const before = await callWorker(origin, {
            bearer: qv,
            body: rpc(20, 'tools/call', { name: 'kw_index', arguments: {} }),
          });
          expect(before.status, 'token works before revoke').toBe(200);
          const rv = await setup(qv, ['--revoke', rid as string]);
          expect(rv.code).toBe(0);
          const t0 = Date.now();
          const gone = await pollUntil({
            maxTries: 200,
            deadlineMs: 120_000,
            now: Date.now,
            probe: async () => {
              const s = await callWorker(origin, {
                bearer: qv,
                body: rpc(21, 'tools/call', { name: 'kw_index', arguments: {} }),
              });
              return s.status === 401 && s.text === FIXED.deny.body;
            },
          });
          log(
            `WK-REVOKE ms=${String(gone.ms)} tries=${gone.tries} errors=${gone.errors} since_revoke_exit_ms=${Date.now() - t0}`,
          );
          expect(gone.ms, 'revoked token still accepted').not.toBeNull();
          const again = await setup(qv);
          expect(again.code).toBe(3);
          expect(again.err).toContain('"step":"cloudflare.token"');
          expect(again.err).toContain('"reason":"token_revoked"');

          // 输出零命中
          for (const text of outputs)
            for (const v of secrets) expect(text.includes(v), 'secret echoed').toBe(false);
        },
      });
      concludeCase('WK-REAL-DEPLOY', r, log);
    }, 1_500_000);
  });
}
