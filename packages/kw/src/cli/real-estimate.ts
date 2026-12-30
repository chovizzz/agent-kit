/**
 * `kw build --estimate`(real 语料)的估算入口(CONTRACT §19.16,S5.3b-1)。
 * 能力面刻意收窄:入口只收 `EstimateEnv`(精确五键:只读 fs / 时钟 / uid / 工具仓库根 / 语料锁带外摘要),
 * 类型与运行时都拿不到环境对象、适配器与传输工厂、完整 `CliHost`、写类 fs 方法;不读 key / 端点 / 其它三个 pin,不发网络,不落盘。
 * 上界来自不经适配器的纯函数 `wireInputUpperBound`;「今日已计」走严格账本读取(只有可信父链下叶子不存在才算 0)。
 * 本模块只引纯逻辑与只读端口;运行时依赖闭包由 `test/gates/real-estimate-deps.test.ts` 钉住。
 */
import { strictTodayCharged } from '../budget/today-read.js';
import { httpWireVersion } from '../adapters/codecs.js';
import { roleModelNames, wireInputUpperBound } from '../adapters/wire-bound.js';
import type { ValidatedConfig } from '../config/types.js';
import { fsPortOfReadOnly, readOnlyFsOf } from '../fs/read-only.js';
import type { ReadOnlyFs } from '../fs/read-only.js';
import { estimateBuild } from '../pipeline/estimate.js';
import { KwError } from '../ports/errors.js';
import type { Clock, FsPort } from '../ports/fs.js';
import type { ModelAdapter } from '../ports/model.js';
import { assertRealEstimateGate } from '../realcorpus/estimate-gate.js';
import type { ReportSink } from '../realcorpus/estimate-report.js';
import { publicExceptionFacts, PUBLIC_EXCEPTION_NOTE } from '../realcorpus/facts.js';
import { readLockPinOnly, REAL_PIN_ENV_PREFIX } from '../realcorpus/pins.js';
import { buildPlanOf } from '../realcorpus/run-plan.js';
import type { BuildPlan } from '../realcorpus/run-plan.js';
import type { SourceReader } from '../source/reader.js';
import { extractPromptCfgOf, extractPromptVersionOf, extractSystemOf } from '../model/extract.js';
import { judgePromptOf, VERIFY_OUTPUT_CAP } from '../model/judge.js';
import { declaresSubject } from '../util/source-subject.js';
import { sha256Hex } from '../util/hash.js';
import { CHUNKER_VERSION } from '../util/versions.js';
import { sealedReaderFromVerified } from './real-estimate-reader.js';

export type EstimateEnv = {
  fs: ReadOnlyFs;
  clock: Clock;
  uid: number;
  toolRepoRoot: string;
  lockPin: string;
};

/** 宿主侧入参(只比 `EstimateEnv` 多一个环境对象,用来读唯一允许的变量);`CliHost` 的其余成员不进来。 */
export type EstimateHost = {
  env: Readonly<Record<string, string | undefined>>;
  fs: ReadOnlyFs;
  clock: Clock;
  uid: number;
  toolRepoRoot: string;
};

export type RealEstimateResult = {
  fields: Record<string, unknown>;
  exit: 0 | 4;
  /** 仅在注入了 `ReportSink` 时出现:`written` = 本次落盘,`unchanged` = 磁盘上已有逐字节相同的报告。 */
  report?: 'written' | 'unchanged';
};

const ENV_KEYS: readonly string[] = ['clock', 'fs', 'lockPin', 'toolRepoRoot', 'uid'];
const internal = (reason: string): KwError => new KwError('E_INTERNAL', { reason });

/** 入口键集精确相等:多一个(适配器工厂 / env / 传输 / 完整 host)或少一个都在任何读取之前拒。 */
export function assertEstimateEnvKeys(env: object): void {
  // MUTATION-ANCHOR: M-S53B-EST-ENV-KEYS(去掉 -> 额外能力经入口对象溜进估算路径)
  // 自有键(含不可枚举与 symbol)精确相等,且原型只能是 Object.prototype / null(不接受继承来的额外能力)
  const proto: unknown = Object.getPrototypeOf(env);
  const keys = Reflect.ownKeys(env);
  if (
    (proto !== Object.prototype && proto !== null) ||
    keys.length !== ENV_KEYS.length ||
    keys.some((k) => typeof k !== 'string') ||
    (keys as string[]).sort().some((k, i) => k !== ENV_KEYS[i])
  )
    throw internal('estimate_env');
}

const corrupt = (reason: string): KwError => new KwError('E_LEDGER_CORRUPT', { reason });

/**
 * 严格「今日已计」的调用面(读取本体在 `budget/today-read.ts`):受控记录路径表取自 `egress.real_corpus` 的五条路径;
 * 没有 `real_corpus` 块 = 无从判定角色碰撞,按 `ledger_path` 拒(fail-closed,与抽出前一致)。
 */
function todayChargedOf(
  fs: FsPort,
  c: ValidatedConfig,
  clock: Clock,
  uid: number,
  toolRepoRoot: string,
  configPath: string,
): Promise<number> {
  const rc = c.egress.real_corpus;
  if (rc === undefined) return Promise.reject(corrupt('ledger_path'));
  return strictTodayCharged(
    fs,
    { data_dir: c.paths.data_dir, timezone: c.model.budget.timezone },
    clock,
    uid,
    toolRepoRoot,
    {
      paths: [
        rc.owner_grant.path,
        rc.acceptance_record.path,
        rc.budget_confirmation.path,
        rc.judge_quality_report.path,
        rc.lock.path,
      ],
      configPath,
    },
  );
}

/**
 * build 估算的**唯一**计算点(S5.2c-1b 抽出,行为不变):`kw build --estimate`(落盘报告)与完整闸 G9 位置的运行计划重算(`cli/real-plan.ts`)共用,
 * 两处不可能各用一套估算函数(同源是 `plan_sha256` 能对上的前提)。上界来自不经适配器的纯函数 `wireInputUpperBound`;`source` 由调用方给(已验证语料的封存读取器)。
 */
export async function estimateBuildOf(i: {
  cfg: ValidatedConfig;
  fs: FsPort;
  clock: Clock;
  source: SourceReader;
  charged: () => Promise<number>;
}): Promise<{
  est: Awaited<ReturnType<typeof estimateBuild>>;
  adapterId: 'gateway' | 'claude-api';
  wire: string;
}> {
  const c = i.cfg;
  const adapterId = c.model.adapter;
  if (adapterId !== 'gateway' && adapterId !== 'claude-api')
    throw new KwError('E_CONFIG', { path: 'model.adapter', reason: 'wire_version' });
  const wire = httpWireVersion(adapterId, c.model.protocol);
  // 缺 `model.models` -> 拒(估算的上界取各角色模型的最大值,没有模型表就没有可信上界;不当作空表)
  if (c.model.models === undefined)
    throw new KwError('E_CONFIG', { path: 'model.models', reason: 'missing' });
  const models = roleModelNames(c.model.models);
  // 窄实现:只有 `inputUpperBound`,值来自纯函数(不构造传输 / 适配器)
  const adapter: Pick<ModelAdapter, 'inputUpperBound'> = {
    inputUpperBound: (r) => wireInputUpperBound(wire, models, r),
  };
  const est = await estimateBuild({
    cfg: c,
    fs: i.fs,
    clock: i.clock,
    source: i.source,
    adapter,
    curate: false,
    charged: i.charged,
  });
  return { est, adapterId, wire };
}

/**
 * 运行计划的**唯一**构造点(同上,`estimateBuildOf` 的配对):`corpusLockSha256` 是语料锁字节摘要
 * (估算入口取带外 pin,完整闸取已验证的 `corpus.lockSha256`;两者经 G2 相等)。
 */
export function buildPlanFromEstimate(
  c: ValidatedConfig,
  corpusLockSha256: string,
  adapterId: string,
  wire: string,
  est: Awaited<ReturnType<typeof estimateBuild>>,
): BuildPlan {
  const models = c.model.models;
  // 与 `estimateBuildOf` 同口径:没有模型表就没有计划(不依赖调用方先调过 `estimateBuildOf`)
  if (models === undefined)
    throw new KwError('E_CONFIG', { path: 'model.models', reason: 'missing' });
  const extractCfg = extractPromptCfgOf(c);
  const judge = judgePromptOf(declaresSubject(c.sources));
  // MUTATION-ANCHOR: M-CUR-PLAN-INDEPENDENT(把来源现行口径混进任一计划字段 -> 拨开关就得到新额度,real-plan 用例红)
  return buildPlanOf({
    corpus_lock_sha256: corpusLockSha256,
    adapter: adapterId,
    protocol: c.model.protocol ?? null,
    wire_version: wire,
    models: { extract: models.extract, verify: models.verify },
    prompt_versions: { extract: extractPromptVersionOf(extractCfg), verify: judge.version },
    templates_sha256: {
      extract: sha256Hex(extractSystemOf(extractCfg)),
      verify: sha256Hex(judge.system),
    },
    chunker_version: CHUNKER_VERSION,
    output_caps: { extract: c.model.params.max_output_tokens, verify: VERIFY_OUTPUT_CAP },
    retry_max_attempts: c.model.retry.max_attempts,
    calls: est.calls,
    tokens: { extract: est.extract_tokens, verify: est.verify_tokens },
  });
}

export async function estimateRealCorpus(
  env: EstimateEnv,
  cfg: ValidatedConfig,
  configPath: string,
  // MUTATION-ANCHOR: M-RUNPLAN-SINK-NOT-IN-ENV(把写端口塞进 EstimateEnv -> 入口五键精确相等的既有断言与新负例红)
  sink?: ReportSink,
): Promise<RealEstimateResult> {
  assertEstimateEnvKeys(env);
  // 一次性取入口快照:再包一层只读(即便调用方的 fs 带写方法,这里之后也只有七个读方法)
  const clock = env.clock;
  const uid = env.uid;
  const toolRepoRoot = env.toolRepoRoot;
  const lockPin = env.lockPin;
  const ro = readOnlyFsOf(env.fs);
  const fs = fsPortOfReadOnly(ro);
  const pass = await assertRealEstimateGate({ cfg, configPath, fs, uid, toolRepoRoot, lockPin });
  const c = pass.cfg;
  const { est, adapterId, wire } = await estimateBuildOf({
    cfg: c,
    fs,
    clock,
    source: sealedReaderFromVerified({ fs, clock }, pass),
    charged: () => todayChargedOf(fs, c, clock, uid, toolRepoRoot, configPath),
  });
  const fields: Record<string, unknown> = {
    estimate: est.total,
    extract_tokens: est.extract_tokens,
    verify_tokens: est.verify_tokens,
    curate_tokens: est.curate_tokens,
    chunks: est.chunks,
    over: est.over,
    estimate_scope: 'build',
    endpoint_facts: { ...publicExceptionFacts() },
    public_exception_note: PUBLIC_EXCEPTION_NOTE,
    note: 'not_a_budget_confirmation',
  };
  const exit = est.over.build || est.over.daily || est.over.call ? 4 : 0;
  // 不带写端口 = 现状(零写入,不构造计划):默认路径的行为与 stdout 键集逐字节不变(M-RUNPLAN-DEFAULT-ZERO-WRITE)
  if (sink === undefined) return { fields, exit };
  const plan = buildPlanFromEstimate(c, lockPin, adapterId, wire, est);
  const r = await sink.commit(plan);
  return { fields, exit, report: r.written ? 'written' : 'unchanged' };
}

/** 变量名冲突检查(读任何环境变量之前):build 估算与 eval 估算共用(S5.2b-2 抽出,行为不变)。 */
export function assertEstimateNamesDisjoint(cfg: ValidatedConfig): void {
  const ee = cfg.model.endpoint_env;
  const ak = cfg.model.api_key_env;
  const reserved = (n: string | undefined): boolean =>
    n !== undefined && (n.startsWith(REAL_PIN_ENV_PREFIX) || n === 'KW_CONFIG');
  // MUTATION-ANCHOR: M-S53B-EST-NAME-CLASH(去掉 -> 配置把密钥 / 端点变量名指向本入口会读的变量)
  if ((ee !== undefined && ee === ak) || reserved(ee) || reserved(ak))
    throw new KwError('E_CONFIG', { path: 'model.endpoint_env', reason: 'aliases_key' });
}

/**
 * 命令入口:先核变量名(读任何环境变量之前),再只读 `KW_REAL_PIN_LOCK` 一个名字,然后交给 `estimateRealCorpus`。
 * 端点 / 密钥变量名只是配置里的字符串,**从不被读取**;它们不得互相同名、不得占用 pin 名或 `KW_CONFIG`(那些名字本入口会读)。
 */
export async function runRealEstimate(
  host: EstimateHost,
  cfg: ValidatedConfig,
  configPath: string,
  sink?: ReportSink,
): Promise<RealEstimateResult> {
  assertEstimateNamesDisjoint(cfg);
  const lockPin = readLockPinOnly(host.env);
  return await estimateRealCorpus(
    { fs: host.fs, clock: host.clock, uid: host.uid, toolRepoRoot: host.toolRepoRoot, lockPin },
    cfg,
    configPath,
    sink,
  );
}
