/**
 * `kw build --estimate`(real 语料)的估算入口(CONTRACT §19.16,S5.3b-1)。
 * 能力面刻意收窄:入口只收 `EstimateEnv`(精确五键:只读 fs / 时钟 / uid / 工具仓库根 / 语料锁带外摘要),
 * 类型与运行时都拿不到环境对象、适配器与传输工厂、完整 `CliHost`、写类 fs 方法;不读 key / 端点 / 其它三个 pin,不发网络,不落盘。
 * 上界来自不经适配器的纯函数 `wireInputUpperBound`;「今日已计」走严格账本读取(只有可信父链下叶子不存在才算 0)。
 * 本模块只引纯逻辑与只读端口;运行时依赖闭包由 `test/gates/real-estimate-deps.test.ts` 钉住。
 */
import { dailyCharged, dayOf } from '../budget/accounting.js';
import { replayBytes } from '../budget/ledger-core.js';
import { httpWireVersion } from '../adapters/codecs.js';
import { roleModelNames, wireInputUpperBound } from '../adapters/wire-bound.js';
import type { ValidatedConfig } from '../config/types.js';
import { fsPortOfReadOnly, readOnlyFsOf } from '../fs/read-only.js';
import type { ReadOnlyFs } from '../fs/read-only.js';
import { readSmallFile } from '../fs/util.js';
import { PathGuard } from '../paths/guard.js';
import { estimateBuild } from '../pipeline/estimate.js';
import { KwError } from '../ports/errors.js';
import type { Clock, FsPort } from '../ports/fs.js';
import { FsNotFoundError } from '../ports/fs.js';
import type { ModelAdapter } from '../ports/model.js';
import { assertRealEstimateGate } from '../realcorpus/estimate-gate.js';
import type { ReportSink } from '../realcorpus/estimate-report.js';
import { publicExceptionFacts, PUBLIC_EXCEPTION_NOTE } from '../realcorpus/facts.js';
import { readLockPinOnly, REAL_PIN_ENV_PREFIX } from '../realcorpus/pins.js';
import { buildPlanOf } from '../realcorpus/run-plan.js';
import type { BuildPlan } from '../realcorpus/run-plan.js';
import type { SourceReader } from '../source/reader.js';
import { EXTRACT_PROMPT_VERSION } from '../model/extract.js';
import { JUDGE_PROMPT_VERSION, VERIFY_OUTPUT_CAP } from '../model/judge.js';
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

const LEDGER_REL = 'ledger/usage.jsonl';
const LEDGER_MAX = 256 * 1024 * 1024;
const corrupt = (reason: string): KwError => new KwError('E_LEDGER_CORRUPT', { reason });

const dropDotSegments = (p: string): string => {
  // 相对路径原样返回(交给 PathGuard 拒:fail-closed);只整理绝对路径
  if (!p.startsWith('/')) return p;
  return `/${p
    .split('/')
    .filter((c) => c !== '' && c !== '.')
    .join('/')}`;
};

/**
 * 路径相同:字面相等,或仅大小写不同。大小写不敏感的文件系统(macOS / Windows 缺省)上 `Usage.jsonl` 与 `usage.jsonl` 是同一个文件,
 * 不能让受控记录靠换大小写躲过角色碰撞检查;大小写敏感的系统上这会多拒一条只差大小写的合法路径,属 fail-closed 方向。
 */
const sameName = (a: string, b: string): boolean => a === b || a.toLowerCase() === b.toLowerCase();

/**
 * 受控记录(授权 / 验收 / 预算 / 质量报告)的路径不得与账本叶子相同(字面或经父目录别名解析后相同):
 * 配置校验不禁止角色碰撞,否则这些「估算永不读取」的文件会被当账本打开。只对其父目录做解析,不触碰这些文件本身。
 */
async function assertNotControlRecord(
  guard: PathGuard,
  cfg: ValidatedConfig,
  configPath: string,
  ledgerFile: string,
  ledgerReal: string,
): Promise<void> {
  const rc = cfg.egress.real_corpus;
  if (rc === undefined) throw corrupt('ledger_path');
  const paths = [
    rc.owner_grant.path,
    rc.acceptance_record.path,
    rc.budget_confirmation.path,
    rc.judge_quality_report.path,
    rc.lock.path,
    // `--config ./kw.yaml` 按 cwd 拼出的路径带 `/./`,而 `PathGuard` 只收规范绝对路径,不先去掉就被误报成 ledger_path。
    // `.` 段与空段不改变解析结果;`..` 原样保留,仍被 `PathGuard` 拒。**只整理配置路径**:其余受控记录来自配置正文,
    // 前置的角色碰撞检查按原字符串比对,这里若整理它们就会放行那一步没认出来的非规范写法(fail-closed:一律拒)
    // MUTATION-ANCHOR: M-S53B-EST-DOT-SEGMENTS(改回原始 configPath -> 合法的 `./` 相对配置路径被误拒为 ledger_path)
    dropDotSegments(configPath),
  ];
  // MUTATION-ANCHOR: M-S53B-EST-LEDGER-ROLE(去掉 -> 受控记录路径指向账本时,估算按账本打开并读取它)
  // MUTATION-ANCHOR: M-S53B-EST-DOT-CONFIG-ONLY(对全部角色都整理点段 -> 非规范的受控记录路径被放行)
  for (const p of paths) {
    // 受控记录路径必须是绝对路径:相对路径(含单段文件名)不得靠「父目录取根」之类的隐含解析通过角色碰撞检查
    if (!p.startsWith('/')) throw corrupt('ledger_path');
    const cut = p.lastIndexOf('/');
    let dir: string;
    try {
      dir = await guard.resolveTarget(cut <= 0 ? '/' : p.slice(0, cut));
    } catch {
      throw corrupt('ledger_path');
    }
    const cand = `${dir === '/' ? '' : dir}/${p.slice(cut + 1)}`;
    if (
      sameName(p, ledgerFile) ||
      sameName(p, ledgerReal) ||
      sameName(cand, ledgerReal) ||
      sameName(cand, ledgerFile)
    )
      throw corrupt('ledger_path');
  }
}

async function leafIsNonRegularUnderTrustedParent(
  fs: FsPort,
  guard: PathGuard,
  file: string,
): Promise<boolean> {
  try {
    await guard.resolveTarget(file.slice(0, file.lastIndexOf('/')));
    return (await fs.lstat(file)).kind !== 'file';
  } catch {
    return false;
  }
}

/** `real`(已 realpath 化的叶子路径)的最深已存在祖先必须是目录;其它类型或非「不存在」的错误 -> ledger_unreadable。 */
async function assertAncestorDir(fs: FsPort, real: string): Promise<void> {
  let cur = real;
  for (;;) {
    const cut = cur.lastIndexOf('/');
    if (cut <= 0) return; // 到根了(根必是目录)
    cur = cur.slice(0, cut);
    try {
      const st = await fs.lstat(cur);
      if (st.kind !== 'dir') throw corrupt('ledger_unreadable');
      return;
    } catch (e) {
      if (e instanceof KwError) throw e;
      if (!(e instanceof FsNotFoundError)) throw corrupt('ledger_unreadable');
    }
  }
}

/**
 * 严格的「今日已计」:先经 `PathGuard.resolveTarget` 判父目录链可信(任一级符号链接必须指向其父目录之内),
 * 叶子字面 `lstat` 必须是常规文件(链接 / FIFO / 目录 -> ledger_unreadable);读完再解析一次,前后两次 realpath 化的目标必须相同(ledger_changed)。
 * 只有「父链可信 + 叶子 ENOENT + 前后一致」才算 0;半行 / 重放失败上抛。枚举化的 reason,不带路径。
 */
async function strictTodayCharged(
  fs: FsPort,
  cfg: ValidatedConfig,
  clock: Clock,
  uid: number,
  toolRepoRoot: string,
  configPath: string,
): Promise<number> {
  const file = `${cfg.paths.data_dir}/${LEDGER_REL}`;
  const guard = new PathGuard({ fs, uid, toolRepoRoot, allowInsideGit: true });
  const resolve = async (): Promise<string> => {
    try {
      return await guard.resolveTarget(file);
    } catch {
      throw corrupt('ledger_path');
    }
  };
  let before: string;
  try {
    before = await guard.resolveTarget(file);
  } catch {
    // 父目录链可信、只是叶子本身是链接(悬空 / 指向父目录之外)时,与「叶子是符号链接」同一类(CONTRACT §19.16 第 8 条:链接 -> ledger_unreadable);
    // 父链本身不可信仍报 ledger_path。只对叶子做一次 lstat(不跟随),不打开
    if (await leafIsNonRegularUnderTrustedParent(fs, guard, file))
      throw corrupt('ledger_unreadable');
    throw corrupt('ledger_path');
  }
  await assertNotControlRecord(guard, cfg, configPath, file, before);
  let st;
  try {
    st = await fs.lstat(file);
  } catch (e) {
    if (!(e instanceof FsNotFoundError)) throw corrupt('ledger_unreadable');
    st = null;
  }
  // 叶子不存在时,最深的已存在祖先必须是目录:`ENOTDIR`(父路径是常规文件)在生产 fs 里与 ENOENT 同被报成「不存在」,
  // 不得把它当作「账本还没建」
  // MUTATION-ANCHOR: M-S53B-EST-LEDGER-DIR(去掉 -> data_dir/ledger 是常规文件时按缺失算 0)
  if (st === null) await assertAncestorDir(fs, before);
  let bytes: Uint8Array | null = null;
  if (st !== null) {
    // MUTATION-ANCHOR: M-S53B-EST-LEDGER-LEAF(放行链接 / 非常规叶子 -> 读到别处或阻塞在 FIFO)
    if (st.kind !== 'file') throw corrupt('ledger_unreadable');
    // 已知限制:路径检查与按路径读取之间,有写权限的本地攻击者可「换走再换回」父目录链(前后两次解析相同);
    // 本入口不是针对恶意本地用户的沙箱(DEFENSE_SCOPE),账本只用来估「今日已计」,读到的字节仍要通过规范链重放
    try {
      bytes = await readSmallFile(fs, file, LEDGER_MAX);
    } catch (e) {
      if (e instanceof KwError) throw e;
      throw corrupt('ledger_unreadable');
    }
  }
  // 已见到常规文件、读取却得到「不存在」:被删或被换(同一解析路径下也可能),不当作空账本
  if (st !== null && bytes === null) throw corrupt('ledger_changed');
  // MUTATION-ANCHOR: M-S53B-EST-LEDGER-CHG(去掉 -> 读取期间父目录链被换走,ENOENT 当作空账本)
  if ((await resolve()) !== before) throw corrupt('ledger_changed');
  if (bytes === null) return 0;
  let replayed;
  try {
    replayed = replayBytes(bytes);
  } catch (e) {
    if (e instanceof KwError && e.code === 'E_LEDGER_CORRUPT') throw corrupt('ledger_content');
    throw e;
  }
  if (replayed.tornBytes.length > 0) throw corrupt('torn_tail');
  const s = replayed.state;
  return dailyCharged(s, dayOf(clock.now(), cfg.model.budget.timezone, s.lastDay));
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
  return buildPlanOf({
    corpus_lock_sha256: corpusLockSha256,
    adapter: adapterId,
    protocol: c.model.protocol ?? null,
    wire_version: wire,
    models: { extract: models.extract, verify: models.verify },
    prompt_versions: { extract: EXTRACT_PROMPT_VERSION, verify: JUDGE_PROMPT_VERSION },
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
    charged: () => strictTodayCharged(fs, c, clock, uid, toolRepoRoot, configPath),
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
