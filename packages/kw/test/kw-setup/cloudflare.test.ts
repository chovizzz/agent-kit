/**
 * KW6 6b3-4 `kw setup cloudflare`(§20.11 / §20.21):沿用 6c 步骤框架的同一组用例——从零、重跑零 apply 且字节不变、
 * `--check` 零写、冲突零写、逐个写请求注入中断后续跑(fast-check);另有查询令牌的 NO-RESURRECT 四例、轮换、撤销、
 * 钥匙串与环境变量两种来源、凭证零命中。平台与对象存储是 HTTP 层假件(签名重算),钥匙串是假 `security` 子进程。
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { AdminHttpRequest, PurgeHttpRequest } from '../../src/object/https-send.js';
import type { HttpResponse } from '../../src/object/s3.js';
import { checkOwner } from '../../src/remote/resolve.js';
import { ALLOC_INITIAL, READY_RECORD } from '../../src/remote/server.js';
import {
  CLOUDFLARE_STEP_IDS,
  KEYCHAIN_SERVICE,
  cloudflareOwnerRecord,
  rateNamespaceOf,
} from '../../src/setup/cloudflare.js';
import type { WorkerBundle } from '../../src/setup/cloudflare.js';
import { WorkerBundleError } from '../../src/setup/worker-bundle.js';
import { macKeychain } from '../../src/setup/secret-store.js';
import { queryTokenDigest as queryDigest } from '../../src/setup/tokens.js';
import { sha256Hex, utf8 } from '../../src/util/hash.js';
import { WORKER_RATE_LIMIT } from '../../src/util/worker-bindings.js';
import { authenticate, parseTokensDoc } from '../../worker/auth.js';
import { workerConfigOf } from '../../worker/index.js';
import { CONFIG, HOME, cliEnv } from '../helpers/cli-env.js';
import { holds } from '../helpers/prop.js';
import { R2_HOST, SYN } from '../object/s3-http-fake.js';
import { CfFake, FakeSecurity } from './cf-fake.js';

const DIR = CONFIG.slice(0, CONFIG.lastIndexOf('/'));
const BUCKET = SYN.bucket;
const AUTH = `${BUCKET}-auth`;
const WORKER = 'kw-demo-query';
const ITEM = `${KEYCHAIN_SERVICE}|demo:${BUCKET}`;
const READ = Object.freeze({ id: 'b2'.repeat(16), value: 'd4'.repeat(32) });
const SCHEME = ['https', ''].join(':');
const DAY = 86_400_000;
const T0 = Date.parse('2026-06-01T08:00:00.000Z');
const BUNDLE: WorkerBundle = Object.freeze({
  main: 'index.js',
  modules: [{ name: 'index.js', bytes: utf8('export default {};\n') }],
  compatibilityDate: '2025-06-01',
  compatibilityFlags: ['nodejs_compat'],
});

type YamlOpts = {
  corpus?: string;
  backend?: string;
  bucket?: string;
  tokenEnv?: boolean;
  scope?: string;
  approvalExpires?: string | null;
};

function yamlOf(o: YamlOpts = {}): string {
  const lines = [
    'version: 2',
    'project:',
    '  name: demo',
    `  corpus: ${o.corpus ?? 'fixture'}`,
    'storage:',
    `  backend: ${o.backend ?? 'cloudflare'}`,
    '  cloudflare:',
    '    account_id_env: KW_CF_ACCOUNT',
    '    token_env: KW_ADM',
    `    bucket: ${o.bucket ?? BUCKET}`,
    `    worker_name: ${WORKER}`,
    '    approval_id: appr-cf-1',
  ];
  if (o.tokenEnv === true)
    lines.push(
      'serve:',
      '  remote:',
      '    token_env: KW_QRY',
      `    project_scope: ${o.scope ?? 'demo'}`,
    );
  if (o.approvalExpires !== undefined && o.approvalExpires !== null)
    lines.push(
      'egress:',
      '  allow_categories: [synthetic]',
      '  approvals:',
      '    - id: appr-cf-1',
      '      purpose: storage',
      '      adapter: cloudflare',
      `      endpoint: '${SCHEME}//${R2_HOST}/${BUCKET}'`,
      `      account: '${SYN.account}'`,
      '      categories: [synthetic]',
      `      expires_at: '${o.approvalExpires}'`,
      '      approved_by: owner',
      "      approved_on: '2026-05-30'",
    );
  return `${lines.join('\n')}\n`;
}

type WorldOpts = {
  yaml?: string;
  keychain?: 'none';
  bundle?: null;
  env?: Record<string, string | undefined>;
  readFlags?: boolean;
};

function world(o: WorldOpts = {}) {
  const fake = new CfFake();
  const sec = new FakeSecurity();
  let nowMs = T0;
  let rnd = 0;
  const env: Record<string, string | undefined> = {
    KW_CF_ACCOUNT: SYN.account,
    KW_ADM: SYN.admin,
    KW_CF_READ_ID: READ.id,
    KW_CF_READ_VALUE: READ.value,
    ...o.env,
  };
  /** 发送端的外包一层:测试可换成带注入的版本。 */
  let send: (req: PurgeHttpRequest | AdminHttpRequest) => Promise<HttpResponse> = fake.send;
  let bundle: WorkerBundle | null = o.bundle === null ? null : BUNDLE;
  /** 打包产物的读取口(缺省交回当前 `bundle`;用例可换成会抛的)。 */
  let bundleRead: () => Promise<WorkerBundle | null> = async () => bundle;
  const e = cliEnv({
    host: {
      env,
      clock: { now: () => new Date(nowMs) },
      cloudflareSetup: () => ({
        apiSend: (req) => send(req),
        storeSend: (req) => send(req),
        keychain: o.keychain === 'none' ? null : macKeychain({ runner: sec, homeDir: HOME }),
        random32: () => new Uint8Array(32).fill(++rnd),
        workerBundle: () => bundleRead(),
      }),
    },
  });
  e.mem.writeFile(CONFIG, o.yaml ?? yamlOf(), 0o600);
  e.mem.setMode(DIR, 0o700);
  return {
    e,
    fake,
    sec,
    env,
    setSend: (s: typeof send) => (send = s),
    setBundle: (b: WorkerBundle) => (bundle = b),
    setBundleRead: (f: () => Promise<WorkerBundle | null>) => (bundleRead = f),
    advance: (ms: number) => (nowMs += ms),
    run: (...extra: string[]) =>
      e.run([
        'setup',
        'cloudflare',
        '--config',
        CONFIG,
        '--json',
        // `--rotate` / `--revoke` 不接受只读凭证旗标
        ...(o.readFlags === false || extra.includes('--rotate') || extra.includes('--revoke')
          ? []
          : ['--read-id-env', 'KW_CF_READ_ID', '--read-secret-env', 'KW_CF_READ_VALUE']),
        ...extra,
      ]),
  };
}

type Out = { steps: Array<{ id: string; outcome: string }>; token_id?: string };
const parsed = (out: string): Out => JSON.parse(out) as Out;
const outcomes = (out: string): string[] => parsed(out).steps.map((s) => s.outcome);
const dec = (b: Uint8Array | undefined): string | undefined =>
  b === undefined ? undefined : new TextDecoder().decode(b);

/** 远端与本机的全部状态(对象字节、Worker 部署与路由、钥匙串)。 */
function snapshot(w: ReturnType<typeof world>): string {
  const buckets = [...w.fake.r2.buckets.keys()]
    .sort()
    .map((b) => [b, w.fake.r2.keys(b).map((k) => [k, dec(w.fake.r2.bytes(b, k))])]);
  return JSON.stringify({
    buckets,
    workers: [...w.fake.workers.entries()],
    routes: [...w.fake.routes],
    keychain: [...w.sec.items.entries()],
  });
}

const tokensOf = (w: ReturnType<typeof world>) => {
  const b = w.fake.r2.bytes(AUTH, 'tokens');
  expect(b).toBeDefined();
  return parseTokensDoc(b as Uint8Array);
};
const keychainValue = (w: ReturnType<typeof world>): string => {
  const v = w.sec.items.get(ITEM);
  expect(typeof v).toBe('string');
  return v as string;
};
const authOk = (w: ReturnType<typeof world>, value: string, nowMs = T0): boolean =>
  authenticate(value, tokensOf(w), { project: 'demo', nowMs }).ok;

/** R2 写请求的「桶/键」序列。 */
const r2Puts = (w: ReturnType<typeof world>): string[] =>
  w.fake.r2.seen
    .filter((r) => r.host === R2_HOST && r.method === 'PUT')
    .map((r) => r.path.slice(1));

const STEP_COUNT = CLOUDFLARE_STEP_IDS.length;

describe('kw setup cloudflare(§20.11 / §20.21)', () => {
  it('从零:两桶 -> owner -> 授权桶 owner -> 分配记录 -> ready -> 令牌 -> Worker;字节与形状被下游认可', async () => {
    const w = world();
    const r = await w.run();
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
    expect(parsed(r.out).steps.map((s) => s.id)).toEqual([...CLOUDFLARE_STEP_IDS]);
    expect(outcomes(r.out)).toEqual([
      'skipped',
      'skipped',
      'applied',
      'applied',
      'skipped',
      'applied',
      'applied',
      'applied',
      'applied',
      'applied',
      'applied',
      'skipped',
      'applied',
    ]);
    expect([...w.fake.routes]).toEqual([WORKER]);
    // I9 次序与只碰两桶
    expect(r2Puts(w)).toEqual([
      `${BUCKET}/owner`,
      `${AUTH}/owner`,
      `${BUCKET}/alloc`,
      `${BUCKET}/ready`,
      `${AUTH}/tokens`,
    ]);
    expect([...w.fake.r2.buckets.keys()].sort()).toEqual([BUCKET, AUTH].sort());
    const owner = w.fake.r2.bytes(BUCKET, 'owner') as Uint8Array;
    expect(dec(owner)).toBe(dec(cloudflareOwnerRecord('demo', 'fixture', BUCKET)));
    expect(dec(w.fake.r2.bytes(AUTH, 'owner'))).toBe(dec(owner));
    let ownerErr: string | null = null;
    try {
      checkOwner(owner, true, {
        project: 'demo',
        corpusClass: 'fixture',
        backend: 'cloudflare',
        buckets: { bucket: BUCKET, authBucket: AUTH },
      });
    } catch (err) {
      ownerErr = String(err);
    }
    expect(ownerErr).toBeNull();
    expect(dec(w.fake.r2.bytes(BUCKET, 'alloc'))).toBe(ALLOC_INITIAL);
    expect(dec(w.fake.r2.bytes(BUCKET, 'ready'))).toBe(READY_RECORD);
    // 钥匙串里一个值,授权桶一条记录,Worker 的鉴权认它
    const value = keychainValue(w);
    const rows = tokensOf(w);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.expires_at).toBe(T0 + 90 * DAY);
    expect(authOk(w, value)).toBe(true);
    expect(parsed(r.out).token_id).toBe(rows[0]?.token_id);
    // Worker:绑定能被 Worker 自己的配置解析接受;日志关
    const dep = w.fake.workers.get(WORKER);
    expect(dep).toBeDefined();
    const benv = Object.fromEntries((dep?.bindings ?? []).map((b) => [b.name, b.text]));
    const wc = workerConfigOf(benv);
    expect(wc.scope).toEqual({
      project: 'demo',
      corpusClass: 'fixture',
      bucket: BUCKET,
      authBucket: AUTH,
    });
    expect(wc.reader).toEqual({ id: READ.id, value: READ.value });
    expect(
      dep?.bindings
        .filter((b) => b.type === 'secret_text')
        .map((b) => b.name)
        .sort(),
    ).toEqual(['KW_READ_ID', 'KW_READ_VALUE']);
    expect(dep?.logpush).toBe(false);
    expect(dep?.observability).toEqual({ enabled: false });
    // 平台限速绑定(§20.24 第 7 条):类型、名、命名空间号、取值逐字段
    // MUTATION-ANCHOR(测试侧): M-SETUP-CF-RATE-BINDING
    expect(dep?.bindings.filter((b) => b.type === 'ratelimit')).toEqual([
      {
        type: 'ratelimit',
        name: 'KW_RATE_LIMIT',
        namespace_id: rateNamespaceOf(WORKER),
        simple: { limit: 30, period: 10 },
      },
    ]);
    expect(WORKER_RATE_LIMIT).toEqual({ limit: 30, period: 10 });
    expect(dep?.bindings.map((b) => b.name).sort()).toEqual([
      'KW_BUCKET',
      'KW_CORPUS_CLASS',
      'KW_DEPLOY_SHA256',
      'KW_OBJECT_ENDPOINT',
      'KW_PROJECT',
      'KW_RATE_LIMIT',
      'KW_READ_ID',
      'KW_READ_VALUE',
    ]);
    // 本机配置只读
    expect(w.e.mem.readText(CONFIG)).toBe(yamlOf());
    expect(w.e.mem.list(DIR)).toEqual(['kw.yaml']);
  });

  // MUTATION-ANCHOR(测试侧): M-SETUP-SECRET-SINK
  it('凭证与令牌零命中:输出、错误、本机文件、子进程 argv;令牌值只进钥匙串写入的标准输入', async () => {
    const w = world();
    const r = await w.run();
    expect(r.code).toBe(0);
    const value = keychainValue(w);
    const files = w.e.mem
      .walk('/')
      .filter((p) => !p.endsWith('/'))
      .map((p) => w.e.mem.readText(`/${p}`))
      .join('\n');
    const argv = w.sec.calls.map((c) => [c.file, ...c.args].join(' ')).join('\n');
    for (const v of [value, SYN.admin, READ.id, READ.value]) {
      expect(r.out + r.err, 'output').not.toContain(v);
      expect(files, 'files').not.toContain(v);
      expect(argv, 'argv').not.toContain(v);
    }
    expect(r.out + r.err).not.toContain(SYN.account);
    const stdins = w.sec.calls.filter((c) => c.stdin.includes(value));
    expect(stdins.map((c) => c.args)).toEqual([['-i']]);
    // 子进程环境只给 HOME
    expect(w.sec.calls.every((c) => Object.keys(c.env).join(',') === 'HOME')).toBe(true);
  });

  it('重跑:全部跳过、零写、字节不变;--check 零写退出 0', async () => {
    const w = world();
    expect((await w.run()).code).toBe(0);
    const before = snapshot(w);
    const writes = w.fake.writes();
    const kc = w.sec.writes();
    const two = await w.run();
    expect(two.code).toBe(0);
    expect(outcomes(two.out)).toEqual(Array(STEP_COUNT).fill('skipped'));
    // MUTATION-ANCHOR(测试侧): M-SETUP-SKIP-EXISTING
    expect(w.fake.writes() - writes).toBe(0);
    expect(w.sec.writes() - kc).toBe(0);
    expect(snapshot(w)).toBe(before);
    const chk = await w.run('--check');
    expect(chk.code).toBe(0);
    expect(w.fake.writes() - writes).toBe(0);
    expect(snapshot(w)).toBe(before);
  });

  it('--check 从零:零写(平台、对象存储、钥匙串),退出码 3', async () => {
    const w = world();
    const r = await w.run('--check');
    expect(r.code).toBe(3);
    expect(r.err).toContain('E_SETUP_STEP');
    // MUTATION-ANCHOR(测试侧): M-SETUP-CHECK-NOWRITE
    expect(w.fake.writes()).toBe(0);
    expect(w.sec.writes()).toBe(0);
    expect(outcomes(r.out)).toEqual([
      'skipped',
      'skipped',
      ...Array(STEP_COUNT - 2).fill('missing'),
    ]);
  });

  const seed = (
    f: CfFake,
    o: {
      owner?: Uint8Array;
      authOwner?: Uint8Array;
      alloc?: boolean;
      ready?: boolean;
      revoked?: boolean;
      extra?: boolean;
    },
  ): void => {
    for (const b of [BUCKET, AUTH]) f.r2.buckets.set(b, new Map());
    if (o.owner !== undefined) f.r2.put(BUCKET, 'owner', o.owner);
    if (o.authOwner !== undefined) f.r2.put(AUTH, 'owner', o.authOwner);
    if (o.alloc === true) f.r2.put(BUCKET, 'alloc', utf8(ALLOC_INITIAL));
    if (o.ready === true) f.r2.put(BUCKET, 'ready', utf8(READY_RECORD));
    if (o.revoked === true)
      f.r2.put(BUCKET, 'revoked', utf8('{"at":"2026-05-01T00:00:00.000Z","project":"demo","v":1}'));
    if (o.extra === true) f.r2.put(BUCKET, 'notes', utf8('x'));
  };
  const mine = cloudflareOwnerRecord('demo', 'fixture', BUCKET);

  it.each([
    [
      '版本桶开着 r2.dev 公开访问',
      (f: CfFake) => {
        seed(f, {});
        f.managedPublic.add(BUCKET);
      },
      'cloudflare.public',
      'bucket_public',
    ],
    [
      '授权桶绑了自定义域名',
      (f: CfFake) => {
        seed(f, {});
        f.customDomains.set(AUTH, ['kw.example.invalid']);
      },
      'cloudflare.public',
      'bucket_public',
    ],
    [
      '版本桶属别的项目',
      (f: CfFake) => seed(f, { owner: cloudflareOwnerRecord('other', 'fixture', BUCKET) }),
      'cloudflare.owner',
      'not_owned',
    ],
    [
      '同项目、别的语料类别',
      (f: CfFake) => seed(f, { owner: cloudflareOwnerRecord('demo', 'real', BUCKET) }),
      'cloudflare.owner',
      'corpus_class',
    ],
    [
      '版本桶非空而无 owner',
      (f: CfFake) => seed(f, { extra: true }),
      'cloudflare.owner',
      'not_owned',
    ],
    // MUTATION-ANCHOR(测试侧): M-SETUP-CF-REVOKED
    [
      '已撤销的命名空间',
      (f: CfFake) => seed(f, { owner: mine, authOwner: mine, revoked: true }),
      'cloudflare.owner',
      'revoked',
    ],
    [
      '别的项目且已撤销(归属结论先于撤销)',
      (f: CfFake) =>
        seed(f, { owner: cloudflareOwnerRecord('other', 'fixture', BUCKET), revoked: true }),
      'cloudflare.owner',
      'not_owned',
    ],
    [
      '授权桶属别的项目',
      (f: CfFake) =>
        seed(f, { owner: mine, authOwner: cloudflareOwnerRecord('other', 'fixture', BUCKET) }),
      'cloudflare.auth_owner',
      'not_owned',
    ],
    // MUTATION-ANCHOR(测试侧): M-SETUP-CF-ALLOC-NORESET
    [
      'ready 在而分配记录缺失(不补建)',
      (f: CfFake) => seed(f, { owner: mine, authOwner: mine, ready: true }),
      'cloudflare.alloc',
      'alloc_missing',
    ],
    // MUTATION-ANCHOR(测试侧): M-SETUP-CF-WORKER-FOREIGN
    [
      '同名 Worker 属别的项目',
      (f: CfFake) =>
        f.workers.set(WORKER, {
          bindings: [{ type: 'plain_text', name: 'KW_PROJECT', text: 'other' }],
          logpush: false,
          observability: { enabled: false },
          modules: ['index.js'],
          main: 'index.js',
        }),
      'cloudflare.worker',
      'worker_foreign',
    ],
  ])('冲突(%s):零写,退出码 3', async (_n, setup, step, reason) => {
    const w = world();
    setup(w.fake);
    const before = snapshot(w);
    const r = await w.run();
    expect(r.code).toBe(3);
    expect(r.err).toContain('E_SETUP_STEP');
    expect(parsed(r.out).steps.find((s) => s.outcome === 'conflict')?.id).toBe(step);
    expect(r.err).toContain(`docs/SETUP-cloudflare.md#${step.replace('.', '-').replace('_', '-')}`);
    // MUTATION-ANCHOR(测试侧): M-SETUP-CONFLICT-REFUSE
    expect(w.fake.writes()).toBe(0);
    expect(w.sec.writes()).toBe(0);
    expect(snapshot(w)).toBe(before);
    expect(r.err).toContain(`"reason":"${reason}"`);
    expect(r.err).toContain(`"step":"${step}"`);
  });

  // MUTATION-ANCHOR(测试侧): M-SETUP-CF-LOGS-OFF
  it('平台请求日志被打开:worker_logs 冲突,不改 Worker', async () => {
    const w = world();
    expect((await w.run()).code).toBe(0);
    const dep = w.fake.workers.get(WORKER);
    expect(dep).toBeDefined();
    w.fake.workers.set(WORKER, {
      ...(dep as NonNullable<typeof dep>),
      observability: { enabled: true },
    });
    const before = snapshot(w);
    const writes = w.fake.writes();
    const r = await w.run();
    expect(r.code).toBe(3);
    expect(r.err).toContain('"reason":"worker_logs_on"');
    expect(w.fake.writes() - writes).toBe(0);
    expect(snapshot(w)).toBe(before);
  });

  // MUTATION-ANCHOR(测试侧): M-SETUP-CF-WORKERS-DEV
  it('workers.dev 路由被关掉:--check 零写报 missing;重跑只打开路由', async () => {
    const w = world();
    expect((await w.run()).code).toBe(0);
    w.fake.routes.clear();
    const before = snapshot(w);
    const writes = w.fake.writes();
    const chk = await w.run('--check');
    expect(chk.code).toBe(3);
    expect(chk.err).toContain('"step":"cloudflare.workers_dev"');
    expect(outcomes(chk.out)).toEqual([...Array(STEP_COUNT - 1).fill('skipped'), 'missing']);
    expect(w.fake.writes() - writes).toBe(0);
    expect(snapshot(w)).toBe(before);
    const r = await w.run();
    expect(r.code).toBe(0);
    expect(outcomes(r.out)).toEqual([...Array(STEP_COUNT - 1).fill('skipped'), 'applied']);
    expect([...w.fake.routes]).toEqual([WORKER]);
    expect(w.fake.writes() - writes).toBe(1);
  });

  it('打开路由应答成功但读回仍未开:recheck_not_done', async () => {
    const w = world();
    w.fake.ignoreRouteEnable = true;
    const r = await w.run();
    expect(r.code).toBe(3);
    expect(r.err).toContain('"step":"cloudflare.workers_dev"');
    expect(r.err).toContain('"reason":"recheck_not_done"');
    expect(outcomes(r.out).at(-1)).toBe('failed');
    expect(w.fake.routes.size).toBe(0);
  });

  it('平台请求日志开着:路由保持关闭', async () => {
    const w = world();
    expect((await w.run()).code).toBe(0);
    w.fake.routes.clear();
    const dep = w.fake.workers.get(WORKER);
    expect(dep).toBeDefined();
    w.fake.workers.set(WORKER, { ...(dep as NonNullable<typeof dep>), logpush: true });
    const r = await w.run();
    expect(r.code).toBe(3);
    expect(r.err).toContain('"reason":"worker_logs_on"');
    expect(w.fake.routes.size).toBe(0);
  });

  // MUTATION-ANCHOR(测试侧): M-SETUP-CF-PUBLIC-BOTH
  it('版本桶缺、授权桶在且公开:首轮即 bucket_public,零写(不先建版本桶)', async () => {
    const w = world();
    w.fake.r2.buckets.set(AUTH, new Map());
    w.fake.managedPublic.add(AUTH);
    const r = await w.run();
    expect(r.code).toBe(3);
    expect(r.err).toContain('"reason":"bucket_public"');
    expect(r.err).toContain('"step":"cloudflare.public"');
    expect(w.fake.api.filter((a) => a.method === 'POST')).toEqual([]);
    expect(w.fake.writes()).toBe(0);
    expect(w.sec.writes()).toBe(0);
  });

  // MUTATION-ANCHOR(测试侧): M-SETUP-CF-WORKER-EXACT-BINDINGS
  it.each([
    ['多一个 R2 桶绑定', { type: 'r2_bucket', name: 'EXTRA_BUCKET' }],
    ['多一个机密绑定', { type: 'secret_text', name: 'EXTRA_VALUE' }],
    ['多一个纯文本绑定', { type: 'plain_text', name: 'EXTRA_TEXT', text: 'x' }],
    [
      '多一个限速绑定',
      {
        type: 'ratelimit',
        name: 'EXTRA_RATE',
        namespace_id: '123456789',
        simple: { limit: 1, period: 10 },
      },
    ],
  ])('Worker 绑定集合不精确(%s):重新部署,收回多出的绑定', async (_n, extra) => {
    const w = world();
    expect((await w.run()).code).toBe(0);
    const dep = w.fake.workers.get(WORKER) as NonNullable<ReturnType<typeof w.fake.workers.get>>;
    const names = dep.bindings.map((b) => b.name).sort();
    w.fake.workers.set(WORKER, { ...dep, bindings: [...dep.bindings, extra] });
    const r = await w.run();
    expect(r.code).toBe(0);
    expect(outcomes(r.out)).toEqual([
      ...Array(10).fill('skipped'),
      'applied',
      'skipped',
      'skipped',
    ]);
    expect(
      w.fake.workers
        .get(WORKER)
        ?.bindings.map((b) => b.name)
        .sort(),
    ).toEqual(names);
  });

  type Bound = { type: string; name: string; namespace_id?: unknown; simple?: unknown };
  const RATE_NAME = 'KW_RATE_LIMIT';
  // MUTATION-ANCHOR(测试侧): M-SETUP-CF-RATE-FRESH
  it.each<[string, (b: Bound) => Bound | null]>([
    ['限速绑定被删', () => null],
    ['命名空间号被改', (b) => ({ ...b, namespace_id: '100000001' })],
    ['limit 被改', (b) => ({ ...b, simple: { limit: 1000, period: 10 } })],
    ['period 被改', (b) => ({ ...b, simple: { limit: 30, period: 60 } })],
    ['同名绑定换成机密', (b) => ({ type: 'secret_text', name: b.name })],
  ])(
    '限速绑定与本命令不符(%s):--check 报 missing 零写;重跑重新上传,绑定回到本命令的取值',
    async (_n, change) => {
      const w = world();
      expect((await w.run()).code).toBe(0);
      const dep = w.fake.workers.get(WORKER) as NonNullable<ReturnType<typeof w.fake.workers.get>>;
      const want = dep.bindings.find((b) => b.name === RATE_NAME);
      expect(want).toBeDefined();
      const rest = dep.bindings.filter((b) => b.name !== RATE_NAME);
      const changed = change(want as Bound);
      w.fake.workers.set(WORKER, {
        ...dep,
        bindings: changed === null ? rest : [...rest, changed],
      });
      const before = snapshot(w);
      const writes = w.fake.writes();
      const chk = await w.run('--check');
      expect(chk.code).toBe(3);
      expect(chk.err).toContain('"step":"cloudflare.worker"');
      expect(w.fake.writes() - writes).toBe(0);
      expect(snapshot(w)).toBe(before);
      const r = await w.run();
      expect(r.code).toBe(0);
      expect(outcomes(r.out)).toEqual([
        ...Array(10).fill('skipped'),
        'applied',
        'skipped',
        'skipped',
      ]);
      expect(w.fake.workers.get(WORKER)?.bindings.find((b) => b.name === RATE_NAME)).toEqual(want);
      // 再跑一次:零 apply
      expect(outcomes((await w.run()).out)).toEqual(Array(STEP_COUNT).fill('skipped'));
    },
  );

  // MUTATION-ANCHOR(测试侧): M-SETUP-CF-SETTINGS-RATE
  it.each<[string, Partial<Bound>]>([
    ['命名空间号是数', { namespace_id: 123456789 }],
    ['缺 simple', { simple: undefined }],
    ['simple.limit 是串', { simple: { limit: '30', period: 10 } }],
  ])('设置读回里限速绑定形状不对(%s):worker 一步 io_api_shape,零上传', async (_n, over) => {
    const w = world();
    expect((await w.run()).code).toBe(0);
    const dep = w.fake.workers.get(WORKER) as NonNullable<ReturnType<typeof w.fake.workers.get>>;
    w.fake.workers.set(WORKER, {
      ...dep,
      bindings: dep.bindings.map((b) => (b.name === RATE_NAME ? { ...b, ...over } : b)),
    });
    const puts = w.fake.api.filter((a) => a.method === 'PUT').length;
    const r = await w.run();
    expect(r.code).toBe(3);
    expect(r.err).toContain('"step":"cloudflare.worker"');
    expect(r.err).toContain('"reason":"io_api_shape"');
    expect(w.fake.api.filter((a) => a.method === 'PUT').length).toBe(puts);
  });

  // MUTATION-ANCHOR(测试侧): M-SETUP-CF-RATE-NAMESPACE
  it('限速命名空间号:由 Worker 名按规则推出,9 位首位非 0,不同名不同号,重跑不变', () => {
    const rule = (name: string): string =>
      String(
        100_000_000 +
          (Number.parseInt(sha256Hex(utf8(`kw-rate-namespace:${name}`)).slice(0, 8), 16) %
            900_000_000),
      );
    for (const name of [WORKER, 'kw-other-query', 'a', `k${'w'.repeat(62)}`]) {
      const id = rateNamespaceOf(name);
      expect(id).toMatch(/^[1-9][0-9]{8}$/);
      expect(id).toBe(rule(name));
      expect(rateNamespaceOf(name)).toBe(id);
    }
    expect(rateNamespaceOf(WORKER)).not.toBe(rateNamespaceOf('kw-other-query'));
    // 只由 Worker 名决定:不读配置的其余部分
    expect(rateNamespaceOf.length).toBe(1);
  });

  // MUTATION-ANCHOR(测试侧): M-SETUP-CF-WORKER-OWNER-FIRST
  it('上传 Worker 前复核归属:worker 步检查时 owner 被换 -> owner_first,零上传', async () => {
    const w = world();
    let registeredToken = false;
    w.setSend(async (req) => {
      // 令牌已登记并复核之后,只有 worker 步会读 Worker 设置;此后只有上传前的复核会再看版本桶
      if (registeredToken && req.method === 'GET' && req.path.endsWith(`/${WORKER}/settings`))
        w.fake.r2.put(BUCKET, 'owner', cloudflareOwnerRecord('other', 'fixture', BUCKET));
      const res = await w.fake.send(req);
      if (req.method === 'PUT' && req.path === `/${AUTH}/tokens`) registeredToken = true;
      return res;
    });
    const r = await w.run();
    expect(r.code).toBe(3);
    expect(r.err).toContain('"reason":"owner_first"');
    expect(r.err).toContain('"step":"cloudflare.worker"');
    expect(w.fake.api.filter((a) => a.method === 'PUT')).toEqual([]);
    expect(w.fake.workers.size).toBe(0);
  });

  it.each([
    ['版本桶名以 -auth 结尾', { bucket: 'kw-demo-auth' }, 'bucket_name'],
    ['版本桶名过长', { bucket: `k${'w'.repeat(58)}` }, 'bucket_name'],
    ['后端不是 cloudflare', { backend: 'local' }, 'backend_not_cloudflare'],
    ['project_scope 与项目不同', { tokenEnv: true, scope: 'other' }, 'project_scope'],
  ])('配置步冲突(%s):零请求', async (_n, y, reason) => {
    const w = world({ yaml: yamlOf(y) });
    const r = await w.run();
    expect(r.code).toBe(3);
    expect(r.err).toContain(`"reason":"${reason}"`);
    expect(r.err).toContain('"step":"cloudflare.config"');
    expect(w.fake.r2.seen).toEqual([]);
  });

  it.each([
    ['账号未设', { KW_CF_ACCOUNT: undefined }, 'account_missing'],
    ['账号形状不合', { KW_CF_ACCOUNT: 'A1'.repeat(16) }, 'account_shape'],
    ['管理令牌未设', { KW_ADM: undefined }, 'admin_missing'],
    ['管理令牌带换行', { KW_ADM: `${SYN.admin}\n` }, 'admin_missing'],
  ])('凭证步冲突(%s):零请求,不回显取值', async (_n, env, reason) => {
    const w = world({ env });
    const r = await w.run();
    expect(r.code).toBe(3);
    expect(r.err).toContain(`"reason":"${reason}"`);
    expect(w.fake.r2.seen).toEqual([]);
    expect(r.err).not.toContain(SYN.admin);
    expect(r.out).not.toContain(SYN.admin);
    for (const v of Object.values(env))
      if (v !== undefined) expect(r.out + r.err).not.toContain(v.trim());
  });

  it('管理令牌被平台拒:admin 冲突 io_auth,零写', async () => {
    const w = world();
    w.fake.r2.tokenStatus = 'disabled';
    const r = await w.run();
    expect(r.code).toBe(3);
    expect(r.err).toContain('"reason":"io_auth"');
    expect(r.err).toContain('"step":"cloudflare.admin"');
    expect(w.fake.writes()).toBe(0);
  });

  it('建桶被拒:bucket 一步失败,固定 reason,不回显', async () => {
    const w = world();
    w.fake.denyCreate = true;
    const r = await w.run();
    expect(r.code).toBe(3);
    expect(r.err).toContain('"step":"cloudflare.bucket"');
    expect(r.err).toContain('"reason":"io_auth"');
    expect(r.err).not.toContain(SYN.account);
    expect(r.err).not.toContain('api.cloudflare.com');
  });

  it('Worker 打包产物未交付:前面各步完成,worker 一步 worker_bundle_missing', async () => {
    const w = world({ bundle: null });
    const r = await w.run();
    expect(r.code).toBe(3);
    expect(r.err).toContain('"step":"cloudflare.worker"');
    expect(r.err).toContain('"reason":"worker_bundle_missing"');
    expect(outcomes(r.out).slice(0, 10)).not.toContain('failed');
    expect(w.fake.workers.size).toBe(0);
    expect(authOk(w, keychainValue(w))).toBe(true);
  });

  it.each([
    ['未给只读凭证的变量名', { readFlags: false }, 'read_credential_missing'],
    ['只读凭证未设', { env: { KW_CF_READ_VALUE: undefined } }, 'read_credential_missing'],
    ['只读凭证形状不合', { env: { KW_CF_READ_ID: 'B2'.repeat(16) } }, 'read_credential_shape'],
  ])('Worker 只读凭证(%s):worker 一步失败,零上传', async (_n, o, reason) => {
    const w = world(o);
    const r = await w.run();
    expect(r.code).toBe(3);
    expect(r.err).toContain(`"reason":"${reason}"`);
    expect(w.fake.api.filter((a) => a.method === 'PUT')).toEqual([]);
    expect(r.err).toContain('"step":"cloudflare.worker"');
    for (const v of [READ.id, READ.value, 'B2'.repeat(16)]) expect(r.out + r.err).not.toContain(v);
  });

  it('6b3-5 多模块产物:模块名带目录原样上传,入口是 worker/index.js;重跑零 apply', async () => {
    const w = world();
    w.setBundle({
      ...BUNDLE,
      main: 'worker/index.js',
      modules: [
        { name: 'src/util/x.js', bytes: utf8('export const x = 1;\n') },
        {
          name: 'worker/index.js',
          bytes: utf8("import { x } from '../src/util/x.js';\nexport default { x };\n"),
        },
      ],
    });
    expect((await w.run()).code).toBe(0);
    const dep = w.fake.workers.get(WORKER);
    expect([dep?.main, dep?.modules]).toEqual([
      'worker/index.js',
      ['src/util/x.js', 'worker/index.js'],
    ]);
    const r = await w.run();
    expect(r.code).toBe(0);
    expect(outcomes(r.out)).toEqual(Array(STEP_COUNT).fill('skipped'));
  });

  // MUTATION-ANCHOR(测试侧): M-SETUP-CF-BUNDLE-INVALID
  it('6b3-5 打包产物不合(读取口抛 WorkerBundleError):worker 一步 worker_bundle_invalid,零上传', async () => {
    const w = world();
    w.setBundleRead(async () => {
      throw new WorkerBundleError('incomplete');
    });
    const r = await w.run();
    expect(r.code).toBe(3);
    expect(r.err).toContain('"step":"cloudflare.worker"');
    expect(r.err).toContain('"reason":"worker_bundle_invalid"');
    expect(w.fake.workers.size).toBe(0);
  });

  it('打包产物变了:Worker 重新上传(同项目),其余跳过', async () => {
    const w = world();
    expect((await w.run()).code).toBe(0);
    w.setBundle({
      ...BUNDLE,
      modules: [{ name: 'index.js', bytes: utf8('export default { a: 1 };\n') }],
    });
    const r = await w.run();
    expect(r.code).toBe(0);
    expect(outcomes(r.out)).toEqual([
      ...Array(10).fill('skipped'),
      'applied',
      'skipped',
      'skipped',
    ]);
  });

  it.each([['工具缺失', (s: FakeSecurity) => (s.missing = true), 'keychain_tool_missing']])(
    '钥匙串(%s):令牌一步冲突,整次零写',
    async (_n, set, reason) => {
      const w = world();
      set(w.sec);
      const r = await w.run();
      expect(r.code).toBe(3);
      expect(r.err).toContain(`"reason":"${reason}"`);
      expect(r.err).toContain('"step":"cloudflare.token"');
      expect(w.fake.writes()).toBe(0);
    },
  );

  it('没有可用钥匙串(非 macOS):keychain_unavailable,零写', async () => {
    const w = world({ keychain: 'none' });
    const r = await w.run();
    expect(r.code).toBe(3);
    expect(r.err).toContain('"reason":"keychain_unavailable"');
    expect(w.fake.writes()).toBe(0);
  });

  // MUTATION-ANCHOR(测试侧): M-SETUP-STORE-BEFORE-REGISTER
  it.each([
    ['写入静默未生效', (s: FakeSecurity) => (s.dropWrites = true)],
    ['写进去的是别的值', (s: FakeSecurity) => (s.corruptWrites = true)],
  ])('先存后登记(%s):读回不一致即不登记', async (_n, set) => {
    const w = world();
    set(w.sec);
    const r = await w.run();
    expect(r.code).toBe(3);
    expect(r.err).toContain('"reason":"keychain_write_unconfirmed"');
    expect(w.fake.r2.bytes(AUTH, 'tokens')).toBeUndefined();
  });

  it('写记录前复核归属:版本桶 owner 写入后被换成别的项目 -> owner_first,授权桶零写', async () => {
    // owner 步写入并复核通过之后、授权桶 owner 步的检查读到授权桶时才换(此后只有 requireOwned 会再看版本桶)
    const w = world();
    let wrote = false;
    w.setSend(async (req) => {
      if (wrote && req.method === 'GET' && req.path === `/${AUTH}/owner`)
        w.fake.r2.put(BUCKET, 'owner', cloudflareOwnerRecord('other', 'fixture', BUCKET));
      const res = await w.fake.send(req);
      if (req.method === 'PUT' && req.path === `/${BUCKET}/owner`) wrote = true;
      return res;
    });
    const r = await w.run();
    expect(r.code).toBe(3);
    expect(r.err).toContain('"reason":"owner_first"');
    expect(r2Puts(w)).toEqual([`${BUCKET}/owner`]);
    expect(w.fake.r2.bytes(AUTH, 'owner')).toBeUndefined();
  });

  it('配置文件可被他人改写(0666) -> config_unsafe_path,零请求零写', async () => {
    const w = world();
    w.e.mem.writeFile(CONFIG, yamlOf(), 0o666);
    const r = await w.run();
    expect(r.code).toBe(3);
    expect(r.err).toContain('config_unsafe_path');
    expect(w.fake.r2.seen).toHaveLength(0);
    expect(w.fake.workers.size).toBe(0);
    expect(w.sec.writes()).toBe(0);
  });

  it('先存后登记:存进钥匙串之后、登记之前中断 -> 重跑登记同一个值,不再生成', async () => {
    const w = world();
    w.setSend(async (req) => {
      if (req.method === 'PUT' && req.path === `/${AUTH}/tokens`) throw new Error('cut');
      return w.fake.send(req);
    });
    const one = await w.run();
    expect(one.code).toBe(3);
    const value = keychainValue(w);
    expect(w.fake.r2.bytes(AUTH, 'tokens')).toBeUndefined();
    w.setSend(w.fake.send);
    const two = await w.run();
    expect(two.code).toBe(0);
    expect(w.sec.writes()).toBe(1);
    expect(keychainValue(w)).toBe(value);
    expect(authOk(w, value)).toBe(true);
  });

  /**
   * 写请求依次是:建两桶(管理接口)、四条记录(条件写)、`tokens`(条件写,重读重试)、上传 Worker、打开 workers.dev 路由(后两个走管理接口)。
   * 中断那次的退出码:管理接口写 -> 3;记录写发出前断 -> 重读见缺 -> 3,生效后丢应答 -> 重读见已在 -> 0;
   * `tokens` 写两种都由重读重试收敛 -> 0。
   */
  const WRITES = [
    { before: 3, after: 3 },
    { before: 3, after: 3 },
    { before: 3, after: 0 },
    { before: 3, after: 0 },
    { before: 3, after: 0 },
    { before: 3, after: 0 },
    { before: 0, after: 0 },
    { before: 3, after: 3 },
    { before: 3, after: 3 },
  ] as const;

  it.each(
    WRITES.flatMap((codes, i) =>
      (['before', 'after'] as const).map((how) => [i + 1, how, codes[how]] as const),
    ),
  )('第 %i 个写请求中断(%s):该次退出码 %i,重跑后终态与一次走通相同', async (nth, how, code) => {
    const clean = world();
    expect((await clean.run()).code).toBe(0);
    const want = snapshot(clean);
    expect(clean.fake.writes()).toBe(WRITES.length);
    const w = world();
    let k = 0;
    w.setSend(async (req) => {
      if (req.method !== 'GET' && ++k === nth) {
        if (how === 'before') throw new Error('cut');
        await w.fake.send(req);
        throw new Error('lost');
      }
      return w.fake.send(req);
    });
    expect((await w.run()).code).toBe(code);
    expect(k).toBeGreaterThanOrEqual(nth);
    w.setSend(w.fake.send);
    const again = await w.run();
    expect(again.code).toBe(0);
    expect(snapshot(w)).toBe(want);
    const third = await w.run();
    expect(outcomes(third.out)).toEqual(Array(STEP_COUNT).fill('skipped'));
  });
});

describe('查询令牌:轮换、撤销与 NO-RESURRECT(§20.11)', () => {
  it('--rotate(钥匙串来源):新值覆盖钥匙串并登记,旧记录仍有效;只跑三步', async () => {
    const w = world();
    expect((await w.run()).code).toBe(0);
    const old = keychainValue(w);
    const r = await w.run('--rotate');
    expect(r.code).toBe(0);
    expect(parsed(r.out).steps.map((s) => s.id)).toEqual([
      'cloudflare.config',
      'cloudflare.admin',
      'cloudflare.token',
    ]);
    const fresh = keychainValue(w);
    expect(fresh).not.toBe(old);
    expect(tokensOf(w)).toHaveLength(2);
    expect(authOk(w, old)).toBe(true);
    expect(authOk(w, fresh)).toBe(true);
    // 覆盖写带 -U;值只在标准输入
    const last = w.sec.calls.filter((c) => c.args[0] === '-i').at(-1);
    expect(last?.stdin.startsWith('add-generic-password -U ')).toBe(true);
    // 新值不进输出、本机文件与子进程 argv
    expect(r.out + r.err).not.toContain(fresh);
    const files = w.e.mem
      .walk('/')
      .filter((p) => !p.endsWith('/'))
      .map((p) => w.e.mem.readText(`/${p}`))
      .join('\n');
    expect(files).not.toContain(fresh);
    expect(w.sec.calls.map((c) => [c.file, ...c.args].join(' ')).join('\n')).not.toContain(fresh);
  });

  it('--revoke:写 revoked_at 不删记录;重复撤销是成功空操作;没有该标识 -> token_unknown', async () => {
    const w = world();
    const one = await w.run();
    const id = parsed(one.out).token_id as string;
    expect(typeof id).toBe('string');
    const r = await w.run('--revoke', id);
    expect(r.code).toBe(0);
    const rows = tokensOf(w);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.revoked_at).toBe(T0);
    const writes = w.fake.writes();
    // MUTATION-ANCHOR(测试侧): M-SETUP-REVOKE-IDEMPOTENT
    const again = await w.run('--revoke', id);
    expect(again.code).toBe(0);
    expect(outcomes(again.out)).toEqual(['skipped', 'skipped', 'skipped']);
    expect(w.fake.writes() - writes).toBe(0);
    const unknown = await w.run('--revoke', 'tk-nope');
    expect(unknown.code).toBe(3);
    expect(unknown.err).toContain('"reason":"token_unknown"');
  });

  // MUTATION-ANCHOR(测试侧): M-SETUP-CF-REVOKE-NOECHO
  it('--revoke 收到记录里没有的值(如误贴了令牌):输出与错误里不出现它', async () => {
    const w = world();
    expect((await w.run()).code).toBe(0);
    const pasted = 'e9'.repeat(32);
    const r = await w.run('--revoke', pasted);
    expect(r.code).toBe(3);
    expect(r.err).toContain('"reason":"token_unknown"');
    expect(r.out + r.err).not.toContain(pasted);
    expect(parsed(r.out).token_id).toBeUndefined();
  });

  // MUTATION-ANCHOR(测试侧): M-SETUP-CF-NARROW-NO-READ
  it.each([
    ['--rotate', ['--rotate']],
    ['--revoke', ['--revoke', 'tk-x']],
  ])('%s 同时给只读凭证旗标:flag_conflict,零请求', async (_n, args) => {
    const w = world({ readFlags: false });
    const r = await w.run(
      ...args,
      '--read-id-env',
      'KW_CF_READ_ID',
      '--read-secret-env',
      'KW_CF_READ_VALUE',
    );
    expect(r.code).toBe(2);
    expect(r.err).toContain('flag_conflict');
    expect(w.fake.r2.seen).toEqual([]);
  });

  it.each([
    [['--read-id-env', '--rotate', 'KW_CF_READ_ID', '--read-secret-env', 'KW_CF_READ_VALUE']],
    [['--read-secret-env', '--rotate', 'KW_CF_READ_VALUE', '--read-id-env', 'KW_CF_READ_ID']],
  ])('--rotate 夹在取值旗标与值之间(%j):退出码 2,不静默摘掉', async (args) => {
    const w = world({ readFlags: false });
    const r = await w.run(...args);
    expect(r.code).toBe(2);
    expect(r.err).toContain('flag_value');
    expect(w.fake.r2.seen).toEqual([]);
    expect(w.sec.writes()).toBe(0);
  });

  // MUTATION-ANCHOR(测试侧): M-SETUP-NO-RESURRECT
  it('NO-RESURRECT 1 撤销后:普通重跑 token_revoked 零写,旧令牌持续 401;--rotate 后新令牌有效', async () => {
    const w = world();
    const id = parsed((await w.run()).out).token_id as string;
    const old = keychainValue(w);
    expect((await w.run('--revoke', id)).code).toBe(0);
    const before = snapshot(w);
    const r = await w.run();
    expect(r.code).toBe(3);
    expect(r.err).toContain('"reason":"token_revoked"');
    expect(snapshot(w)).toBe(before);
    expect(authOk(w, old)).toBe(false);
    expect((await w.run('--rotate')).code).toBe(0);
    expect(authOk(w, old)).toBe(false);
    expect(authOk(w, keychainValue(w))).toBe(true);
    expect(tokensOf(w).find((x) => x.token_id === id)?.revoked_at).toBe(T0);
  });

  it('NO-RESURRECT 2 过期后:普通重跑 token_expired 零写,旧令牌持续 401', async () => {
    const w = world();
    expect((await w.run()).code).toBe(0);
    const old = keychainValue(w);
    w.advance(90 * DAY);
    const before = snapshot(w);
    const r = await w.run();
    expect(r.code).toBe(3);
    expect(r.err).toContain('"reason":"token_expired"');
    expect(snapshot(w)).toBe(before);
    expect(authOk(w, old, T0 + 90 * DAY)).toBe(false);
  });

  it('NO-RESURRECT 3 旧环境变量重放:撤销过的值重放 -> token_revoked;--rotate 同值 -> token_not_changed', async () => {
    const A = 'a7'.repeat(32);
    const B = 'b8'.repeat(32);
    const w = world({ yaml: yamlOf({ tokenEnv: true }), env: { KW_QRY: A } });
    const id = parsed((await w.run()).out).token_id as string;
    expect(authOk(w, A)).toBe(true);
    expect(w.sec.calls).toEqual([]);
    expect((await w.run('--revoke', id)).code).toBe(0);
    w.env['KW_QRY'] = B;
    expect((await w.run('--rotate')).code).toBe(0);
    expect(authOk(w, B)).toBe(true);
    w.env['KW_QRY'] = A;
    const before = snapshot(w);
    const replay = await w.run();
    expect(replay.code).toBe(3);
    expect(replay.err).toContain('"reason":"token_revoked"');
    // MUTATION-ANCHOR(测试侧): M-SETUP-NO-ROTATE
    const rot = await w.run('--rotate');
    expect(rot.code).toBe(3);
    expect(rot.err).toContain('"reason":"token_not_changed"');
    expect(snapshot(w)).toBe(before);
    expect(authOk(w, A)).toBe(false);
  });

  it('NO-RESURRECT 4 撤销与登记交错:登记生效后应答丢失、其间被撤销 -> 重读见已撤销,不复活', async () => {
    const w = world();
    w.setSend(async (req) => {
      const res = await w.fake.send(req);
      if (req.method === 'PUT' && req.path === `/${AUTH}/tokens` && res.status === 200) {
        // 别的管理者此刻撤销了刚登记的记录
        const doc = JSON.parse(dec(w.fake.r2.bytes(AUTH, 'tokens')) as string) as {
          v: number;
          tokens: Array<Record<string, string>>;
        };
        for (const t of doc.tokens) t['revoked_at'] = '2026-06-01T08:00:00.000Z';
        w.fake.r2.put(AUTH, 'tokens', utf8(JSON.stringify(doc)));
        throw new Error('lost');
      }
      return res;
    });
    const one = await w.run();
    expect(one.code).toBe(3);
    expect(one.err).toContain('"reason":"token_revoked"');
    w.setSend(w.fake.send);
    const value = keychainValue(w);
    const two = await w.run();
    expect(two.code).toBe(3);
    expect(two.err).toContain('"reason":"token_revoked"');
    const rows = tokensOf(w);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.revoked_at).toBe(T0);
    expect(authOk(w, value)).toBe(false);
  });

  it.each([
    ['未设', undefined, 'token_env_unset'],
    ['带换行', `${'a7'.repeat(32)}\n`, 'token_env_shape'],
    ['大写', 'A7'.repeat(32), 'token_env_shape'],
  ])('环境变量来源(%s):令牌一步冲突,整次零写,不退回钥匙串', async (_n, v, reason) => {
    const w = world({ yaml: yamlOf({ tokenEnv: true }), env: { KW_QRY: v } });
    const r = await w.run();
    expect(r.code).toBe(3);
    expect(r.err).toContain(`"reason":"${reason}"`);
    expect(w.fake.writes()).toBe(0);
    expect(w.sec.calls).toEqual([]);
    if (v !== undefined) expect(r.out + r.err).not.toContain(v.trim());
  });

  // MUTATION-ANCHOR(测试侧): M-SETUP-CF-TOKEN-APPR
  it('真语料:没有 storage 审批 -> token_approval,整次零写', async () => {
    const w = world({ yaml: yamlOf({ corpus: 'real' }) });
    const r = await w.run();
    expect(r.code).toBe(3);
    expect(r.err).toContain('"reason":"token_approval"');
    expect(w.fake.writes()).toBe(0);
    expect(w.sec.writes()).toBe(0);
  });

  it('真语料:审批已过期 -> token_approval', async () => {
    const w = world({
      yaml: yamlOf({ corpus: 'real', approvalExpires: '2026-05-31T00:00:00.000Z' }),
    });
    const r = await w.run();
    expect(r.code).toBe(3);
    expect(r.err).toContain('"reason":"token_approval"');
    expect(w.fake.writes()).toBe(0);
    expect(w.sec.writes()).toBe(0);
  });

  it('真语料:审批到期晚于 90 天 -> expires_at 截到 90 天', async () => {
    const w = world({
      yaml: yamlOf({ corpus: 'real', approvalExpires: '2026-12-18T08:00:00.000Z' }),
    });
    expect((await w.run()).code).toBe(0);
    expect(tokensOf(w)[0]?.expires_at).toBe(T0 + 90 * DAY);
  });

  // MUTATION-ANCHOR(测试侧): M-SETUP-CF-TOKEN-TTL
  it('真语料:expires_at 取 90 天与审批到期的较早者;owner 记 real', async () => {
    const exp = '2026-06-11T08:00:00.000Z';
    const w = world({ yaml: yamlOf({ corpus: 'real', approvalExpires: exp }) });
    const r = await w.run();
    expect(r.code).toBe(0);
    expect(tokensOf(w)[0]?.expires_at).toBe(Date.parse(exp));
    expect(dec(w.fake.r2.bytes(BUCKET, 'owner'))).toBe(
      dec(cloudflareOwnerRecord('demo', 'real', BUCKET)),
    );
  });

  it('撤销不要求审批:真语料、审批已过期仍可 --revoke', async () => {
    const w = world({
      yaml: yamlOf({ corpus: 'real', approvalExpires: '2026-06-11T08:00:00.000Z' }),
    });
    const id = parsed((await w.run()).out).token_id as string;
    w.e.mem.writeFile(
      CONFIG,
      yamlOf({ corpus: 'real', approvalExpires: '2026-05-31T00:00:00.000Z' }),
      0o600,
    );
    const r = await w.run('--revoke', id);
    expect(r.code).toBe(0);
    expect(tokensOf(w)[0]?.revoked_at).toBe(T0);
  });

  it('已撤销的命名空间:--rotate 冲突 revoked;--revoke 仍可执行', async () => {
    const w = world();
    const id = parsed((await w.run()).out).token_id as string;
    w.fake.r2.put(
      BUCKET,
      'revoked',
      utf8('{"at":"2026-06-01T08:00:00.000Z","project":"demo","v":1}'),
    );
    const rot = await w.run('--rotate');
    expect(rot.code).toBe(3);
    expect(rot.err).toContain('"reason":"revoked"');
    expect((await w.run('--revoke', id)).code).toBe(0);
  });

  it('授权桶 tokens 畸形:冲突 tokens_shape,不改它', async () => {
    const w = world();
    expect((await w.run()).code).toBe(0);
    w.fake.r2.put(AUTH, 'tokens', utf8('{"v":1,"tokens":[{"x":1}]}'));
    const before = snapshot(w);
    const r = await w.run();
    expect(r.code).toBe(3);
    expect(r.err).toContain('"reason":"tokens_shape"');
    expect(snapshot(w)).toBe(before);
  });

  it('未完整 setup 就 --rotate / --revoke:not_set_up,零写', async () => {
    const w = world();
    for (const args of [['--rotate'], ['--revoke', 'tk-x']]) {
      const r = await w.run(...args);
      expect(r.code).toBe(3);
      expect(r.err).toContain('"reason":"not_set_up"');
    }
    expect(w.fake.writes()).toBe(0);
    expect(w.sec.writes()).toBe(0);
  });

  it.each([
    ['--rotate 与 --revoke 同给', ['--rotate', '--revoke', 'tk-x']],
    ['--rotate 重复', ['--rotate', '--rotate']],
    ['--revoke 标识不合形状', ['--revoke', 'tk x']],
  ])('旗标错误(%s):退出码 2,零请求', async (_n, args) => {
    const w = world();
    const r = await w.run(...args);
    expect(r.code).toBe(2);
    expect(w.fake.r2.seen).toEqual([]);
  });

  it('只读凭证旗标只给一个:退出码 2', async () => {
    const w = world({ readFlags: false });
    const r = await w.run('--read-id-env', 'KW_CF_READ_ID');
    expect(r.code).toBe(2);
    expect(w.fake.r2.seen).toEqual([]);
  });
});

describe('6b3-6 加固', () => {
  const foreign = (cls: 'fixture' | 'real', project: string): Uint8Array =>
    cloudflareOwnerRecord(project, cls, BUCKET);

  // MUTATION-ANCHOR(测试侧): M-SETUP-CF-LOGS-OFF, M-SETUP-CF-OBS-SUB-ON
  it.each([
    ['logpush', { logpush: true }],
    ['分项 logs', { observability: { enabled: false, logs: { enabled: true } } }],
    ['分项 traces', { observability: { enabled: false, traces: { enabled: true } } }],
  ])('请求日志经%s被打开:worker_logs 冲突,零写', async (_n, drift) => {
    const w = world();
    expect((await w.run()).code).toBe(0);
    const dep = w.fake.workers.get(WORKER) as NonNullable<ReturnType<typeof w.fake.workers.get>>;
    w.fake.workers.set(WORKER, { ...dep, ...drift });
    const before = snapshot(w);
    const writes = w.fake.writes();
    const r = await w.run();
    expect(r.code).toBe(3);
    expect(r.err).toContain('"reason":"worker_logs_on"');
    expect(w.fake.writes() - writes).toBe(0);
    expect(snapshot(w)).toBe(before);
  });

  it.each([
    [['--read-id-env', '--revoke', 'KW_CF_READ_ID', '--read-secret-env', 'KW_CF_READ_VALUE']],
    [['--read-secret-env', '--revoke', 'KW_CF_READ_VALUE', '--read-id-env', 'KW_CF_READ_ID']],
  ])('--revoke 夹在取值旗标与值之间(%j):退出码 2,零请求', async (args) => {
    const w = world({ readFlags: false });
    const r = await w.run(...args);
    expect(r.code).toBe(2);
    expect(r.err).toContain('flag_value');
    expect(w.fake.r2.seen).toEqual([]);
  });

  // MUTATION-ANCHOR(测试侧): M-SETUP-CF-REVOKE-ID
  it('--revoke 收到 64 位十六进制:即使记录里有同名标识也不读不写记录', async () => {
    const w = world();
    expect((await w.run()).code).toBe(0);
    const pasted = 'e9'.repeat(32);
    const doc = JSON.parse(dec(w.fake.r2.bytes(AUTH, 'tokens')) as string) as {
      tokens: Array<Record<string, string>>;
    };
    (doc.tokens[0] as Record<string, string>)['token_id'] = pasted;
    w.fake.r2.put(AUTH, 'tokens', utf8(JSON.stringify(doc)));
    const reads = (): number => w.fake.r2.seen.filter((s) => s.path === `/${AUTH}/tokens`).length;
    const n = reads();
    const before = snapshot(w);
    const r = await w.run('--revoke', pasted);
    expect(r.code).toBe(3);
    expect(r.err).toContain('"reason":"token_unknown"');
    expect(r.out + r.err).not.toContain(pasted);
    expect(reads()).toBe(n);
    expect(snapshot(w)).toBe(before);
  });

  // MUTATION-ANCHOR(测试侧): M-SETUP-CF-REVOKE-NOECHO
  it('--revoke 标识形状合而记录里没有:不进输出', async () => {
    const w = world();
    expect((await w.run()).code).toBe(0);
    const r = await w.run('--revoke', 'tk-absent');
    expect(r.code).toBe(3);
    expect(r.err).toContain('"reason":"token_unknown"');
    expect(r.out + r.err).not.toContain('tk-absent');
    expect(parsed(r.out).token_id).toBeUndefined();
  });

  // MUTATION-ANCHOR(测试侧): M-SETUP-CF-TOKEN-FOREIGN
  it.each([
    ['授权桶属别的项目', AUTH, foreign('fixture', 'other'), 'not_owned'],
    ['版本桶是别的语料类别', BUCKET, foreign('real', 'demo'), 'corpus_class'],
  ])('%s:--rotate / --revoke 报归属原因而不是 not_set_up', async (_n, bucket, owner, reason) => {
    const w = world();
    const id = parsed((await w.run()).out).token_id as string;
    w.fake.r2.put(bucket, 'owner', owner);
    const before = snapshot(w);
    for (const args of [['--rotate'], ['--revoke', id]]) {
      const r = await w.run(...args);
      expect(r.code).toBe(3);
      expect(r.err).toContain(`"reason":"${reason}"`);
      expect(r.err).toContain('"step":"cloudflare.token"');
    }
    expect(snapshot(w)).toBe(before);
  });

  // MUTATION-ANCHOR(测试侧): M-SETUP-CF-TOKEN-AUTH-OWNER
  it('令牌一步检查之后授权桶改属:owner_first,钥匙串与记录零写', async () => {
    const w = world();
    expect((await w.run()).code).toBe(0);
    const before = keychainValue(w);
    const tokens = dec(w.fake.r2.bytes(AUTH, 'tokens'));
    let swapped = false;
    w.setSend(async (req) => {
      const res = await w.fake.send(req);
      // 首轮检查读完记录之后才换
      if (!swapped && req.method === 'GET' && req.path === `/${AUTH}/tokens`) {
        swapped = true;
        w.fake.r2.put(AUTH, 'owner', foreign('fixture', 'other'));
      }
      return res;
    });
    const r = await w.run('--rotate');
    expect(r.code).toBe(3);
    expect(r.err).toContain('"reason":"owner_first"');
    expect(keychainValue(w)).toBe(before);
    expect(dec(w.fake.r2.bytes(AUTH, 'tokens'))).toBe(tokens);
  });

  // MUTATION-ANCHOR(测试侧): M-SETUP-CF-TOKEN-REVOKED-APPLY
  it('归属复核之后命名空间被撤销:revoked,钥匙串与记录零写', async () => {
    const w = world();
    expect((await w.run()).code).toBe(0);
    const before = keychainValue(w);
    const tokens = dec(w.fake.r2.bytes(AUTH, 'tokens'));
    let reads = 0;
    w.setSend(async (req) => {
      const res = await w.fake.send(req);
      // 第 1 次是首轮检查,第 2 次是令牌一步动手前的归属复核;撤销落在它之后
      if (req.method === 'GET' && req.path === `/${BUCKET}/revoked` && ++reads === 2)
        w.fake.r2.put(
          BUCKET,
          'revoked',
          utf8('{"at":"2026-06-01T08:00:00.000Z","project":"demo","v":1}'),
        );
      return res;
    });
    const r = await w.run('--rotate');
    expect(r.code).toBe(3);
    expect(r.err).toContain('"reason":"revoked"');
    expect(keychainValue(w)).toBe(before);
    expect(dec(w.fake.r2.bytes(AUTH, 'tokens'))).toBe(tokens);
  });

  // MUTATION-ANCHOR(测试侧): M-SETUP-CF-TOKEN-FULL-FIRST
  it('--rotate 检查之后记录被写满:tokens_full,钥匙串里的有效值不被覆盖', async () => {
    const w = world();
    expect((await w.run()).code).toBe(0);
    const before = keychainValue(w);
    let filled = false;
    w.setSend(async (req) => {
      const res = await w.fake.send(req);
      if (!filled && req.method === 'GET' && req.path === `/${AUTH}/tokens`) {
        filled = true;
        const doc = JSON.parse(dec(w.fake.r2.bytes(AUTH, 'tokens')) as string) as {
          tokens: Array<Record<string, string>>;
        };
        const first = doc.tokens[0] as Record<string, string>;
        for (let i = doc.tokens.length; i < 100; i++)
          doc.tokens.push({
            ...first,
            [['token', 'id'].join('_')]: `tk-fill${i}`,
            sha256: i.toString(16).padStart(64, '0'),
          });
        w.fake.r2.put(AUTH, 'tokens', utf8(JSON.stringify(doc)));
      }
      return res;
    });
    const r = await w.run('--rotate');
    expect(r.code).toBe(3);
    expect(r.err).toContain('"reason":"tokens_full"');
    expect(keychainValue(w)).toBe(before);
  });

  // MUTATION-ANCHOR(测试侧): M-SETUP-CF-ALLOC-APPLY-RECHECK
  it('分配记录检查之后 ready 被别人写入:alloc_missing,不补建', async () => {
    const w = world();
    let injected = false;
    w.setSend(async (req) => {
      const res = await w.fake.send(req);
      if (!injected && req.method === 'GET' && req.path === `/${BUCKET}/ready`) {
        // 首轮检查阶段桶还不存在;等建桶与 owner 之后那一次再写
        if (w.fake.r2.bytes(BUCKET, 'owner') !== undefined) {
          injected = true;
          w.fake.r2.put(BUCKET, 'ready', utf8(READY_RECORD));
        }
      }
      return res;
    });
    const r = await w.run();
    expect(injected).toBe(true);
    expect(r.code).toBe(3);
    expect(r.err).toContain('"reason":"alloc_missing"');
    expect(r.err).toContain('"step":"cloudflare.alloc"');
    expect(w.fake.r2.bytes(BUCKET, 'alloc')).toBeUndefined();
  });

  // MUTATION-ANCHOR(测试侧): M-SETUP-CF-ALLOC-APPLY-RECHECK
  it('ready 读到之后版本桶没了:alloc_missing,不当作做完', async () => {
    const w = world();
    let seen = 0;
    w.setSend(async (req) => {
      const res = await w.fake.send(req);
      if (req.method === 'GET' && req.path === `/${BUCKET}/ready` && seen === 0) {
        if (w.fake.r2.bytes(BUCKET, 'owner') !== undefined) {
          seen = 1;
          w.fake.r2.put(BUCKET, 'ready', utf8(READY_RECORD));
        }
      } else if (req.method === 'GET' && req.path === `/${BUCKET}/ready` && seen === 1) {
        seen = 2;
        w.fake.r2.buckets.delete(BUCKET);
      }
      return res;
    });
    const r = await w.run();
    expect(seen).toBe(2);
    expect(r.code).toBe(3);
    expect(r.err).toContain('"reason":"alloc_missing"');
    expect(r.err).toContain('"step":"cloudflare.alloc"');
  });
});

describe('查询令牌状态机属性(fast-check)', () => {
  type Op =
    | { k: 'setup' }
    | { k: 'rotate' }
    | { k: 'revoke'; pick: number }
    | { k: 'advance'; days: number }
    | { k: 'cut'; how: 'before' | 'after'; then: 'setup' | 'rotate' | 'revoke'; pick: number };
  const op: fc.Arbitrary<Op> = fc.oneof(
    fc.constant<Op>({ k: 'setup' }),
    fc.constant<Op>({ k: 'rotate' }),
    fc.nat(5).map((pick): Op => ({ k: 'revoke', pick })),
    fc.integer({ min: 1, max: 60 }).map((days): Op => ({ k: 'advance', days })),
    fc
      .record({
        how: fc.constantFrom<'before' | 'after'>('before', 'after'),
        then: fc.constantFrom<'setup' | 'rotate' | 'revoke'>('setup', 'rotate', 'revoke'),
        pick: fc.nat(5),
      })
      .map((r): Op => ({ k: 'cut', ...r })),
  );

  // MUTATION-ANCHOR(测试侧): M-SETUP-NO-RESURRECT
  it('任意登记 / 轮换 / 撤销 / 时钟前进 / 写中断序列:记录只增不改,已撤销或已过期的值不再有效', async () => {
    await holds(
      fc.asyncProperty(fc.array(op, { minLength: 1, maxLength: 7 }), async (ops) => {
        const w = world();
        let now = T0;
        /** 出现过的本机令牌值(摘要 -> 值)。 */
        const values = new Map<string, string>();
        /** 已观察到失效(撤销或过期)的摘要。 */
        const dead = new Set<string>();
        let prev: ReturnType<typeof parseTokensDoc> = [];
        const ids = (): string[] => prev.map((r) => r.token_id);
        const runOne = async (what: 'setup' | 'rotate' | 'revoke', pick: number): Promise<void> => {
          if (what === 'setup') await w.run();
          else if (what === 'rotate') await w.run('--rotate');
          else await w.run('--revoke', ids()[pick % Math.max(1, ids().length)] ?? 'tk-none');
        };
        for (const o of ops) {
          if (o.k === 'advance') {
            w.advance(o.days * DAY);
            now += o.days * DAY;
          } else if (o.k === 'cut') {
            let fired = false;
            w.setSend(async (req) => {
              if (!fired && req.method === 'PUT' && req.path === `/${AUTH}/tokens`) {
                fired = true;
                if (o.how === 'before') throw new Error('cut');
                await w.fake.send(req);
                throw new Error('lost');
              }
              return w.fake.send(req);
            });
            await runOne(o.then, o.pick);
            w.setSend(w.fake.send);
          } else await runOne(o.k, o.k === 'revoke' ? o.pick : 0);
          const v = w.sec.items.get(ITEM);
          if (v !== undefined) values.set(queryDigest(v), v);
          const bytes = w.fake.r2.bytes(AUTH, 'tokens');
          const rows = bytes === undefined ? [] : parseTokensDoc(bytes);
          // 只增不改:旧记录逐字段保留,`revoked_at` 只会从无到有
          for (const old of prev) {
            const cur = rows.find((r) => r.token_id === old.token_id);
            expect(cur === undefined ? 'gone' : 'kept').toBe('kept');
            const c = cur as (typeof rows)[number];
            expect([c.sha256, c.created_at, c.expires_at]).toEqual([
              old.sha256,
              old.created_at,
              old.expires_at,
            ]);
            if (old.revoked_at !== null) expect(c.revoked_at).toBe(old.revoked_at);
          }
          for (const r of rows)
            if (r.revoked_at !== null || !(now < r.expires_at)) dead.add(r.sha256);
          // 失效过的值:Worker 的鉴权永远不再认
          for (const d of dead) {
            const val = values.get(d);
            if (val !== undefined)
              expect(authenticate(val, rows, { project: 'demo', nowMs: now }).ok).toBe(false);
          }
          prev = rows;
        }
      }),
      { numRuns: 30 },
    );
  });
});
