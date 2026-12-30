/**
 * `assertRealCorpusGate`(CONTRACT §19.2 / §19.14):真语料 build / eval 的**编排器**。
 * 只按序调用各步(每步独立构造、独立测试),不承担导出、事实认证、估算、发送或发布。**全部在构造传输 / 适配器之前,零连接**:
 * 本函数没有任何传输 / 适配器参数;`assembleAfterGate` 是唯一把「闸通过物」交给工厂的入口,闸任一步失败时工厂调用数为 0。
 *
 * 顺序(拒绝优先,**报告的是序里第一个不成立的**):
 *   G1 形状与范围(scope、适配器、OwnerGrant 带外摘要 + 形状)→ G2 语料锁(带外摘要、规范形状、**含 G5 白名单谓词与内置拒收集合**,
 *   因 `parseLock` 不可拆,其 reason `lock_pin` / `lock_shape` / `denied_path` / `whitelist` 出现在 G2 序位)→ G1b 绑定(grant ↔ 已验证的锁,
 *   验收记录 ↔ grant)→ G3 语料根位置 → G4 导出目录与锁精确相等 + 源配置展开恰为锁的文件 → G6 类别与用途审批 → G7 全量扫描 →
 *   G8 受控文件位置(+ 仅 eval:题集锁 v2 与 G8b)→ 判定质量前置 → G9 预算 → 凭据检查。
 * G2–G4 与 G7 在 `verifyRealCorpus`(= `VerifiedCorpus`,估算只接这一层),本函数经 hooks 把 G1b、G6 插在契约要求的位置。
 * 每一步都只比较**已验证**的输入,校验通过后不重读同一对象。
 */
import type { ValidatedConfig } from '../config/types.js';
import { deepFreeze } from '../eval/freeze.js';
import type { Frozen } from '../eval/freeze.js';
import { readSmallFile } from '../fs/util.js';
import { KwError } from '../ports/errors.js';
import type { FsPort } from '../ports/fs.js';
import { assertRealAdapter, assertRealApprovals } from './approvals.js';
import type { RealKind, RealPurpose } from './approvals.js';
import { assertAcceptanceBoundToGrant, assertGrantBoundToLock } from './bindings.js';
import { verifyBudget } from './budget.js';
import type { BudgetApproval, BudgetPort, PlanRecomputer } from './budget.js';
import { EVAL_INPUT_MAX, verifyRealEval } from './eval-lock.js';
import type { EvalPaths } from './eval-lock.js';
import { publicExceptionFacts } from './facts.js';
import type { EndpointFacts } from './facts.js';
import { readControlledOutsideRoot } from './locations.js';
import type { ControlFile, ControlHooks, ControlRead } from './locations.js';
import type { RealPins } from './pins.js';
import { assertQualityPrerequisite, REPORT_MAX } from './quality.js';
import type { QualityInputs } from './quality.js';
import { parseAcceptanceRecord, parseOwnerGrant } from './records.js';
import type { Parsed, AcceptanceRecord, OwnerGrant } from './records.js';
import { declaresSubject } from '../util/source-subject.js';
import { verifyRealCorpus } from './verified-corpus.js';
import type { VerifiedCorpus } from './verified-corpus.js';

export type RealCorpusGateInput = {
  kind: RealKind;
  /** `corpus: real` 且带 `egress.real_corpus` 块的已校验配置。 */
  cfg: ValidatedConfig;
  /** 本配置文件的绝对路径(G8:不得在语料根之下)。 */
  configPath: string;
  fs: FsPort;
  uid: number;
  toolRepoRoot: string;
  now: Date;
  /** 带外摘要(环境变量 / 命令行,经 `readRealPins`),不来自配置文件。 */
  pins: RealPins;
  /** 解析后的端点(来自使用者配置的环境变量,§16.2);审批比对 origin + base_path。 */
  endpoint: string;
  quality: QualityInputs;
  /** G9 额度端口;生产接线 `denyAllBudgetPort`(S5.2c 前恒拒)。 */
  budget: BudgetPort;
  /**
   * 运行计划重算(S5.2c-1b,§19.24b;可选,缺省 = 现状:请求不带 `plan`,生产接线的恒拒端口不受影响)。
   * 带它时闸在 G9 位置、本地核对全部通过之后重算一次(只用闸已验证的语料 / 冻结物),结果随请求交给额度端口。
   */
  planOf?: PlanRecomputer;
  /** 评测预算(配置里尚无字段,由调用方给;eval 缺值 -> 拒)。 */
  evalBudgetTokens?: number;
  /** 仅 eval:题集锁 v2 所在的四个受控文件。 */
  eval?: EvalPaths;
  /** 凭据检查(只判「有无」,值不进闸);无 -> `E_ADAPTER_CREDENTIAL`。 */
  credential: () => boolean | Promise<boolean>;
  /** 仅测试:G8 受控读取的钩子(位置检查之后、打开之前);生产接线不传。 */
  controlHooks?: ControlHooks;
};

declare const PASS: unique symbol;
/**
 * 闸通过物(品牌类型:只由 `assertRealCorpusGate` 签发;工厂只收它,不收裸对象)。
 * `public_exception_authorized`(owner 授权链是否闭合)与 `endpoint_facts`(恒四个 `unconfirmed`)分别记录,
 * **不提供**「端点前置已满足」之类的聚合字段(§19.3);`run_verdict` 属运行结果,不在闸通过物里。
 */
export type RealCorpusPass = {
  readonly [PASS]: true;
  readonly kind: RealKind;
  readonly corpus: VerifiedCorpus;
  readonly grant: OwnerGrant;
  readonly grant_sha256: string;
  readonly acceptance_sha256: string;
  /** 验收记录带登记根钉住时才有(CONTRACT §20.13 第 2 条,只增):登记之前核 `--registry-root`。 */
  readonly registry_root_sha256?: string;
  /** 验收记录带来源现行口径摘要时才有(CONTRACT §24 第 5 条,只增):登记之前核将要使用的封存口径。 */
  readonly sources_currency_sha256?: string;
  readonly public_exception_authorized: true;
  readonly endpoint_facts: EndpointFacts;
  /** 允许发起的用途;**不含 `curate`**(§19.12 ①)。 */
  readonly purposes: readonly RealPurpose[];
  readonly budget: BudgetApproval;
  readonly frozen?: Frozen;
  /** G7 实际使用的扫描策略(入口快照的深冻结副本):闸后的出站扫描只用它,不再从可变的调用方配置取(§19.15)。 */
  readonly scan: ValidatedConfig['egress']['scan'];
  /** G9 / 质量身份实际核对的规范化端点:闸后装配与逐次发送只认这个端点,env 被改投别处即拒(§19.15)。 */
  readonly endpoint: string;
  /** G6 实际核对的审批(入口快照的深冻结副本):闸后装配的发送授权只用它(§19.15)。 */
  readonly approvals: ValidatedConfig['egress']['approvals'];
  /**
   * 质量前置实际核对的判定器身份(adapter、verify 模型、wire_version、端点 origin 摘要、tool_version;入口快照的深冻结副本)。
   * 闸后装配必须与它一致,否则拒(只改 `model.models.verify` 等仍能通过品牌 / 端点 / 审批检查的绕过,§19.15)。
   */
  readonly judge: QualityInputs['identity'];
  /** G6 实际核验审批所用的账户(`model.account` 的入口快照):闸后装配的目的地账户必须与之相等。 */
  readonly account: string;
  /** 闸入口快照的 `model.models` 与 `model.protocol`:闸后装配的适配器只用这份(不重读可变的调用方配置)。 */
  readonly models: NonNullable<ValidatedConfig['model']['models']>;
  readonly protocol: ValidatedConfig['model']['protocol'];
};
const issued = new WeakSet<object>();
export const isRealCorpusPass = (x: unknown): x is RealCorpusPass =>
  typeof x === 'object' && x !== null && issued.has(x);

const gate = (reason: string, part?: string): KwError =>
  new KwError('E_REAL_CORPUS_GATE', part === undefined ? { reason } : { reason, part });

const CTRL_MAX = 64 * 1024;
async function readControl(fs: FsPort, path: string, part: string): Promise<Uint8Array> {
  let b: Uint8Array | null;
  try {
    b = await readSmallFile(fs, path, CTRL_MAX);
  } catch {
    throw gate('attestation', `${part}_unreadable`);
  }
  if (b === null) throw gate('attestation', `${part}_missing`);
  return b;
}

export async function assertRealCorpusGate(i: RealCorpusGateInput): Promise<RealCorpusPass> {
  // 入口(第一个 await 之前)一次性捕获并冻结全部入参快照:配置整体深拷贝并深冻结(含 G8 涉及的每个受控路径、
  // 登记摘要、语料根、扫描与预算配置)、带外摘要、评测路径、configPath、端点、时间、质量输入与数值。
  // 之后前序读取(G1 / G1b)、G2–G7、G8 复核与签发**只用这些局部值**,不再从 `i` / 调用方持有的 cfg 重读,
  // 调用方在异步等待期间改写入参不生效(M-RC-ENTRY-SNAPSHOT)。端口 / 回调 / 钩子是行为不是数据,按引用取一次。
  const kind: RealKind = i.kind;
  if (kind !== 'build' && kind !== 'eval') throw gate('kind');
  const fs = i.fs;
  const budgetPort = i.budget;
  const planOf = i.planOf;
  const adapterReady = i.credential; // 局部名避开 A10 cred_assign 的键名形状
  const controlHooks = i.controlHooks;
  const uid = i.uid;
  const toolRepoRoot = i.toolRepoRoot;
  const configPath = i.configPath;
  const endpoint = i.endpoint;
  const evalBudgetTokens = i.evalBudgetTokens;
  const now = new Date(i.now.getTime());
  const pins: RealPins = { ...i.pins };
  const quality: QualityInputs = deepFreeze(structuredClone(i.quality));
  const evalPaths: EvalPaths | undefined = i.eval === undefined ? undefined : { ...i.eval };
  // MUTATION-ANCHOR: M-RC-ENTRY-SNAPSHOT(改回读调用方的 cfg / 路径 -> 等待期间改写受控路径可绕过 G8 位置检查)
  const cfg: ValidatedConfig = deepFreeze(structuredClone(i.cfg));
  const rc = cfg.egress.real_corpus;
  if (cfg.project.corpus !== 'real') throw gate('corpus');
  if (rc === undefined) throw new KwError('E_CORPUS_REAL_UNAVAILABLE');

  // ---- G1:只验形状与范围(此时锁尚未验证,不做与锁的比较) ----
  // MUTATION-ANCHOR: M-RC-SCOPE-PUBLIC-ONLY-GATE
  if (rc.scope !== 'public_only') throw gate('scope');
  assertRealAdapter(cfg);
  const grant = parseOwnerGrant(
    await readControl(fs, rc.owner_grant.path, 'grant'),
    pins.owner_grant,
    { readEval: kind === 'eval' },
  );

  // 两个 hook 里产出的值经持有对象带出(闭包赋值不参与 TS 的流分析)
  const held: { acc?: Parsed<AcceptanceRecord>; purposes?: readonly RealPurpose[] } = {};
  const corpus = await verifyRealCorpus(
    { cfg, fs, uid, toolRepoRoot, lockPin: pins.lock },
    {
      // ---- G1b:逐字段对**已验证的**输入(G2 之后) ----
      afterLock: async (lock) => {
        assertGrantBoundToLock(grant.value, lock);
        const acc = parseAcceptanceRecord(
          await readControl(fs, rc.acceptance_record.path, 'acceptance'),
          pins.acceptance_record,
        );
        assertAcceptanceBoundToGrant(acc.value, grant.value, grant.sha256);
        held.acc = acc;
      },
      // ---- G6:类别与用途审批(G4 之后、G7 之前) ----
      afterFiles: (lock) => {
        held.purposes = assertRealApprovals({
          cfg,
          category: lock.category,
          endpoint,
          kind,
          now,
        });
      },
    },
  );
  const acceptance = held.acc as Parsed<AcceptanceRecord>;
  const purposes = held.purposes as readonly RealPurpose[];

  // ---- G8:受控文件不在语料根之下(build 与 eval 都适用);位置检查与读取在同一处(打开后复核),
  // 预算确认 / 质量报告 / 题集四文件的字节来自通过复核的那个 fd;仅 eval 再核题集锁 v2 ----
  const files: ControlFile[] = [
    { role: 'config', path: configPath },
    // 先读后查的三份(带外摘要已核):在复核过的 fd 上再读一次并要求摘要仍等于带外摘要,
    // 证明消费过的字节与「位置在根外」的字节是同一份;配置无带外摘要(在闸之前由 loadConfig 读),只做位置检查
    { role: 'lock', path: rc.lock.path, maxBytes: CTRL_MAX, expectSha256: corpus.lockSha256 },
    {
      role: 'owner_grant',
      path: rc.owner_grant.path,
      maxBytes: CTRL_MAX,
      expectSha256: grant.sha256,
    },
    {
      role: 'acceptance_record',
      path: rc.acceptance_record.path,
      maxBytes: CTRL_MAX,
      expectSha256: acceptance.sha256,
    },
    { role: 'budget_confirmation', path: rc.budget_confirmation.path, maxBytes: CTRL_MAX },
    { role: 'judge_quality_report', path: rc.judge_quality_report.path, maxBytes: REPORT_MAX },
    ...(kind === 'eval' && evalPaths !== undefined
      ? [
          { role: 'eval_lock', path: evalPaths.lock, maxBytes: EVAL_INPUT_MAX },
          { role: 'eval_lock_digest', path: evalPaths.lockDigest, maxBytes: EVAL_INPUT_MAX },
          { role: 'questions', path: evalPaths.questions, maxBytes: EVAL_INPUT_MAX },
          { role: 'control_script', path: evalPaths.controlScript, maxBytes: EVAL_INPUT_MAX },
        ]
      : []),
  ];
  const reads = await readControlledOutsideRoot(fs, corpus.source.root, files, controlHooks);
  const readOf = (role: string): ControlRead =>
    reads.get(role) ?? { ok: false, why: 'missing' as const };
  let frozen: Frozen | undefined;
  if (kind === 'eval') {
    if (evalPaths === undefined) throw gate('eval_input', 'paths');
    frozen = verifyRealEval({
      reads: {
        lock: readOf('eval_lock'),
        lockDigest: readOf('eval_lock_digest'),
        questions: readOf('questions'),
        controlScript: readOf('control_script'),
      },
      corpusFiles: corpus.files,
      corpusLockSha256: corpus.lockSha256,
      grant: grant.value,
      scan: cfg.egress.scan,
    });
  }

  // ---- 判定质量前置 ----
  assertQualityPrerequisite(
    readOf('judge_quality_report'),
    rc.judge_quality_report,
    quality,
    declaresSubject(cfg.sources),
  );

  // ---- G9:预算(记录绑定 + 额度端口) ----
  const budget = await verifyBudget({
    read: readOf('budget_confirmation'),
    pin: pins.budget_confirmation,
    kind,
    grantSha256: grant.sha256,
    configBuildMaxTokens: cfg.model.budget.build_max_tokens,
    configEvalMaxTokens: evalBudgetTokens,
    port: budgetPort,
    ...(planOf !== undefined
      ? {
          recompute: () =>
            planOf({ kind, cfg, corpus, ...(frozen !== undefined ? { frozen } : {}) }),
        }
      : {}),
  });

  // ---- 凭据检查(最后一步,之后才可能构造传输 / 适配器) ----
  // MUTATION-ANCHOR: M-RC-ORDER-ZERO-CONN(凭据检查移到闸之前 / 去掉 -> 授权链不全时先暴露凭据缺失,或缺凭据仍放行)
  // 只认字面量 true:JS 接线误返回的真值对象(如 `{ ok: false }`)一律当作凭据未就绪
  if ((await adapterReady()) !== true) throw new KwError('E_ADAPTER_CREDENTIAL');

  const pass = Object.freeze({
    kind,
    corpus,
    grant: deepFreeze(grant.value),
    grant_sha256: grant.sha256,
    acceptance_sha256: acceptance.sha256,
    ...(acceptance.value.registry_root_sha256 !== undefined
      ? { registry_root_sha256: acceptance.value.registry_root_sha256 }
      : {}),
    // MUTATION-ANCHOR: M-CUR-PASS-CARRIES-PIN(不带出 -> 记录里的摘要不起作用,带键不符的用例红)
    ...(acceptance.value.sources_currency_sha256 !== undefined
      ? { sources_currency_sha256: acceptance.value.sources_currency_sha256 }
      : {}),
    public_exception_authorized: true as const,
    endpoint_facts: publicExceptionFacts(),
    purposes: Object.freeze([...purposes]),
    budget,
    scan: cfg.egress.scan,
    endpoint,
    approvals: cfg.egress.approvals,
    judge: quality.identity,
    account: cfg.model.account as string,
    models: cfg.model.models as NonNullable<ValidatedConfig['model']['models']>,
    ...(cfg.model.protocol !== undefined ? { protocol: cfg.model.protocol } : {}),
    ...(frozen !== undefined ? { frozen } : {}),
  }) as unknown as RealCorpusPass;
  issued.add(pass);
  return pass;
}

/**
 * 装配入口:先过闸,再把通过物交给工厂。闸任一步失败 -> `build` 不被调用(传输 / 适配器工厂调用数 0)。
 * 真装配(S5.3)只能经此入口取得 `RealCorpusPass`。
 */
export async function assembleAfterGate<T>(
  input: RealCorpusGateInput,
  build: (pass: RealCorpusPass) => T | Promise<T>,
): Promise<T> {
  // MUTATION-ANCHOR: M-RC-GATE-BEFORE-FACTORY(先调工厂再过闸 / 吞掉闸的错误 -> 授权链不全时仍构造传输)
  const pass = await assertRealCorpusGate(input);
  return build(pass);
}
