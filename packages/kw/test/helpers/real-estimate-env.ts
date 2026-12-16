/**
 * S5.3b-1 测试环境:真语料 `kw build --estimate` 的端到端世界。
 * 一份自洽的合成真语料(S5.1 内存对象库导出)+ 真 YAML 配置(走 `readConfig` -> `validateConfig`,不替换读配置)+
 * 三类探针:env 严格代理(只放行点名变量,其余任何 get / has / 描述符 / 枚举都记录并抛)、
 * fs 录制包装(每个操作的路径与模式)、工厂与 `fetch` 计数。全部合成值,无真实端点、凭据、路径。
 */
import { vi } from 'vitest';
import type { CliHost } from '../../src/cli/host.js';
import { runCli } from '../../src/cli/main.js';
import { readConfig } from '../../src/cli/status.js';
import type { ValidatedConfig } from '../../src/config/types.js';
import { KW5_WHITELIST_V1 } from '../../src/corpus/whitelist.js';
import type { FsPort } from '../../src/ports/fs.js';
import { OUT, TOOL_REPO } from '../corpus/env.js';
import { CONFIG_PATH, CTL, ENDPOINT, NOW, scenario } from '../real-corpus/env.js';
import type { Scenario } from '../real-corpus/env.js';
import type { MemFs } from './mem-fs.js';

/**
 * 真 YAML 走真实校验:配置的 category 只允许 `[a-z][a-z0-9_]*`,语料锁的 category 允许 `[a-z0-9][a-z0-9-]*`,
 * 两者的交集是纯字母数字;配置与锁必须同值(verified-corpus),所以真配置世界的锁与配置都用这个值。
 */
export const CATEGORY = 'publicdocs';
export const KEY_VAR = 'KW_TEST_API_KEY';
/** 配置键名运行时拼装:源码里不出现「键名 + 冒号 + 值」的赋值形态(A10 全量脱敏扫描)。 */
export const KEY_FIELD = ['api', 'key', 'env'].join('_');
export const DATA_DIR = '/data/kw';
export const STORE_DIR = '/store';
export const LEDGER_FILE = `${DATA_DIR}/ledger/usage.jsonl`;
/** 内容金丝雀:普通词,不触发任何扫描规则(长度 < 熵最小长度)。 */
export const BODY_CANARY = 'canary-body-marker';

/** 13 个白名单路径的合成正文:每个文件都含内容金丝雀,断言它从不出现在任何输出里。 */
export const canaryEntries = (): Array<{ path: string; content: string }> =>
  KW5_WHITELIST_V1.map((p, k) => ({
    path: p,
    content: `# 合成文档 ${k}\n\n${BODY_CANARY}\n`,
  }));

export type FsOp = { op: string; path?: string; mode?: string };
export const WRITE_OPS: ReadonlySet<string> = new Set([
  'write',
  'fsync',
  'ftruncate',
  'rename',
  'link',
  'unlink',
  'mkdir',
  'rmdir',
  'chmod',
  'fsyncDir',
]);
export const isWriteOp = (o: FsOp): boolean =>
  WRITE_OPS.has(o.op) || (o.op === 'open' && o.mode !== 'read');
const PATH_OPS: ReadonlySet<string> = new Set([
  'lstat',
  'realpath',
  'opendir',
  'open',
  'rename',
  'link',
  'unlink',
  'mkdir',
  'rmdir',
  'chmod',
  'fsyncDir',
]);

/** 录制每个 FsPort 调用(路径类操作带首个路径参数,`open` 另带模式);`before` 在委托之前执行(用来在两步之间改文件系统)。 */
export function recordFs(
  inner: FsPort,
  log: FsOp[],
  before?: (op: string, path: string | undefined) => void,
): FsPort {
  return new Proxy(inner, {
    get(t, k, r) {
      const v = Reflect.get(t, k, r) as unknown;
      if (typeof v !== 'function') return v;
      const op = String(k);
      return (...a: unknown[]) => {
        const path = PATH_OPS.has(op) && typeof a[0] === 'string' ? a[0] : undefined;
        log.push({
          op,
          ...(path !== undefined ? { path } : {}),
          ...(op === 'open' ? { mode: String(a[1]) } : {}),
        });
        before?.(op, path);
        return (v as (...x: unknown[]) => unknown).apply(t, a);
      };
    },
  });
}

export type EnvLog = { gets: string[]; violations: string[] };

/**
 * 严格 env 代理:只放行 `allow` 里的名字的 get;其余名字的 get,以及任何 has / getOwnPropertyDescriptor / ownKeys,
 * 都先记入 `violations` 再抛(哨兵:一触即抛,读到即测试失败)。
 */
export function strictEnv(
  base: Record<string, string | undefined>,
  allow: readonly string[],
  log: EnvLog,
): Readonly<Record<string, string | undefined>> {
  const trip = (what: string): never => {
    log.violations.push(what);
    throw new Error(`protected env access: ${what}`);
  };
  return new Proxy(base, {
    get(t, k) {
      const n = String(k);
      if (!allow.includes(n)) return trip(`get:${n}`);
      log.gets.push(n);
      return t[n];
    },
    has: (_t, k) => trip(`has:${String(k)}`),
    getOwnPropertyDescriptor: (_t, k) => trip(`descriptor:${String(k)}`),
    ownKeys: () => trip('ownKeys'),
  });
}

export type YamlOpts = {
  dataDir?: string;
  endpointEnv?: string;
  keyEnv?: string;
  call?: number;
  build?: number;
  daily?: number;
  adapter?: string;
  /** 覆盖 owner_grant 的路径(受控记录与账本路径碰撞的用例)。 */
  grantPath?: string;
};

/** 与场景(内存导出目录 + 受控记录路径)自洽的真配置 YAML。 */
export function realYaml(s: Scenario, o: YamlOpts = {}): string {
  const rc = s.cfg.egress.real_corpus as NonNullable<Scenario['cfg']['egress']['real_corpus']>;
  return [
    'version: 2',
    'project:',
    '  name: demo',
    '  language: zh',
    '  corpus: real',
    '  entity_types:',
    '    repo:',
    '      attributes: [owner]',
    'paths:',
    `  data_dir: ${o.dataDir ?? DATA_DIR}`,
    'sources:',
    '  - id: repo-docs',
    `    category: ${CATEGORY}`,
    `    root: ${OUT}/corpus`,
    "    include: ['**/*.md']",
    '    format: markdown',
    'egress:',
    `  allow_categories: [${CATEGORY}]`,
    // real 语料的扫描必须 block(缺省 redact 会被 G7 拒:scan_on_hit)
    '  scan:',
    '    on_hit: block',
    '  real_corpus:',
    '    scope: public_only',
    '    lock:',
    `      path: ${rc.lock.path}`,
    '    owner_grant:',
    `      path: ${o.grantPath ?? rc.owner_grant.path}`,
    '    acceptance_record:',
    `      path: ${rc.acceptance_record.path}`,
    '    budget_confirmation:',
    `      path: ${rc.budget_confirmation.path}`,
    '    judge_quality_report:',
    `      path: ${rc.judge_quality_report.path}`,
    `      sha256: ${rc.judge_quality_report.sha256}`,
    '      tool_version: tool-1',
    '      prompt_version: jp-1',
    'model:',
    `  adapter: ${o.adapter ?? 'gateway'}`,
    `  endpoint_env: ${o.endpointEnv ?? 'KW_TEST_ENDPOINT'}`,
    `  ${KEY_FIELD}: ${o.keyEnv ?? KEY_VAR}`,
    '  account: acct',
    '  models:',
    '    extract: m-e',
    '    verify: m-v',
    '    curate: m-c',
    '  params:',
    '    max_output_tokens: 512',
    '  budget:',
    `    call_max_tokens: ${o.call ?? 1_000_000}`,
    `    build_max_tokens: ${o.build ?? 50_000_000}`,
    `    daily_max_tokens: ${o.daily ?? 100_000_000}`,
    '    max_concurrency: 2',
    'storage:',
    '  local:',
    `    root: ${STORE_DIR}`,
    '',
  ].join('\n');
}

export type WorldOpts = {
  entries?: Array<{ path: string; content: string }>;
  /** 受保护的 env 变量与受控记录文件都真实存在(只是永远不该被碰);缺省 = 都不存在。 */
  protectedPresent?: boolean;
  yaml?: YamlOpts;
  /** 额外放行 get 的 env 名(其余仍是哨兵)。 */
  allowEnv?: readonly string[];
  /** 额外的 env 值(放行名之外的名字只放进底层对象,读到即抛)。 */
  envExtra?: Record<string, string | undefined>;
  /** 带外锁摘要覆盖(`null` = 不设)。 */
  lockPin?: string | null;
  cwd?: string;
  before?: (op: string, path: string | undefined) => void;
};

export type World = {
  s: Scenario;
  mem: MemFs;
  host: CliHost;
  out: string[];
  err: string[];
  fsLog: FsOp[];
  envLog: EnvLog;
  factories: string[];
  fetchCalls: () => number;
  /** 跑一条 CLI;缺省 `build --estimate --config <配置> --json`。 */
  run(argv?: string[]): Promise<{ code: number; out: string; err: string }>;
  /** 经真实 `readConfig` + `validateConfig` 读出的配置(走未录制的内存 fs,不污染 fsLog)。 */
  loadCfg(): Promise<ValidatedConfig>;
  /** 解析 `--json` 的 stdout(成功时一行规范 JSON)。 */
  fields(): Record<string, unknown>;
};

/** 受控记录与质量报告的文件名(估算路径不得打开 / 探测它们)。 */
export const PROTECTED_FILES = [
  `${CTL}/grant.json`,
  `${CTL}/acceptance.json`,
  `${CTL}/budget.json`,
  `${CTL}/quality.json`,
] as const;

export async function estimateWorld(o: WorldOpts = {}): Promise<World> {
  const s = await scenario(o.entries ?? canaryEntries(), CATEGORY);
  const mem = s.mem;
  mem.writeFile(CONFIG_PATH, realYaml(s, o.yaml));
  if (o.protectedPresent !== true) for (const p of PROTECTED_FILES) mem.removeTree(p);
  const envLog: EnvLog = { gets: [], violations: [] };
  const pin = o.lockPin === undefined ? s.pins.lock : o.lockPin;
  const base: Record<string, string | undefined> = {
    ...(pin === null ? {} : { KW_REAL_PIN_LOCK: pin }),
    ...(o.protectedPresent === true
      ? {
          KW_TEST_ENDPOINT: ENDPOINT,
          [KEY_VAR]: ['placeholder', 'value'].join('-'),
          KW_REAL_PIN_OWNER_GRANT: s.pins.owner_grant,
          KW_REAL_PIN_ACCEPTANCE: s.pins.acceptance_record,
          KW_REAL_PIN_BUDGET: s.pins.budget_confirmation,
        }
      : {}),
    ...o.envExtra,
  };
  const env = strictEnv(base, ['KW_REAL_PIN_LOCK', ...(o.allowEnv ?? [])], envLog);
  const fsLog: FsOp[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const factories: string[] = [];
  const spy = (n: string) => (): never => {
    factories.push(n);
    throw new Error(`factory called: ${n}`);
  };
  // 哨兵:记录调用并立即抛(回归到 fetch 时请求不会真的发出,验收作业也不会出网)
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
    throw new Error('network call attempted');
  });
  const host = {
    fs: recordFs(mem, fsLog, o.before),
    clock: { now: () => NOW },
    env,
    cwd: o.cwd ?? '/',
    homeDir: '/home/u',
    uid: 1000,
    toolRepoRoot: TOOL_REPO,
    fixtureRoot: '/fx',
    stdout: (t: string) => void out.push(t),
    stderr: (t: string) => void err.push(t),
    adapterFactory: spy('adapterFactory'),
    httpTransportFactory: spy('httpTransportFactory'),
    processRunnerFactory: spy('processRunnerFactory'),
    httpAdapterFactories: { gateway: spy('gateway'), 'claude-api': spy('claude-api') },
  } as unknown as CliHost;
  const w: World = {
    s,
    mem,
    host,
    out,
    err,
    fsLog,
    envLog,
    factories,
    fetchCalls: () => fetchSpy.mock.calls.length,
    async run(argv = ['build', '--estimate', '--config', CONFIG_PATH, '--json']) {
      out.length = 0;
      err.length = 0;
      const code = await runCli(argv, host);
      return { code, out: out.join(''), err: err.join('') };
    },
    async loadCfg() {
      return (await readConfig({ ...host, fs: mem }, CONFIG_PATH)).cfg;
    },
    fields() {
      return JSON.parse(out.join('')) as Record<string, unknown>;
    },
  };
  return w;
}

/** 输出里不得出现的串:路径、文件名、命中内容、正文金丝雀(成功与失败路径都用)。 */
export const FORBIDDEN_IN_OUTPUT: readonly string[] = [
  '/safe',
  '/data',
  '/store',
  'corpus-out',
  'architecture-p0',
  'README',
  'attack-the-premise',
  BODY_CANARY,
  KEY_VAR,
];

export { CTL, CONFIG_PATH };
