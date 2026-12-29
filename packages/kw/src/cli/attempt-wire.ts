/**
 * attempt 登记 -> 发送路径的接线(CONTRACT §19.26-w4):把登记库签发的 `AttemptStarted` 能力变成管线的 `attemptGuard`。
 * 本文件是 `registry/attempt` 的**值导入者之一**(依赖闸白名单:cli/leak-scan.ts 与本文件);管线本身只认一个 `() => void` 回调,不知道登记库。
 */
import { makeRegistryRootVerifier } from '../leakscan/registry-root.js';
import { PathGuard } from '../paths/guard.js';
import type { FsPort } from '../ports/fs.js';
import { KwError } from '../ports/errors.js';
import {
  assertAttemptCurrent,
  hasAttemptStart,
  recordResult,
  registerAttemptStart,
} from '../registry/attempt.js';
import type { AttemptStarted } from '../registry/attempt.js';
import { parseRegistryFlags } from '../registry/flags.js';
import type {
  EvalOutcome,
  ResultInput,
  StartInput,
  SynthKind,
  SynthStartInput,
  Terminal,
} from '../registry/records.js';
import type { RegistryDeps } from '../registry/store.js';
import { TOOL_VERSION } from '../util/versions.js';
import type { CliHost } from './host.js';
// 登记库的类型出口:受闸入口的其它模块只经本文件取登记类型(依赖闸:registry/ 的导入者只有本文件与 leak-scan 外壳)
export type { AttemptStarted, EvalOutcome, ResultInput, StartInput, SynthKind, Terminal };

/** 真装配的 attempt 绑定:能力 + 本次期望的 run_id(与能力自带的 run_id 独立传入,核对才有意义)。 */
export type RealWire = {
  readonly attempt: AttemptStarted;
  readonly run_id: string;
  /**
   * 额度层绑定(§19.26-w6;可选,缺省 = 行为不变):`id` = 额度身份,`maxTokens` = 确认额度;装配时原样交给主账本闸的 `quota` 依赖,
   * 之后只接受 `build_id` 前缀归属该额度的预留。**attempt 与额度是两件事**:前者核「已登记」,后者核「额度内」。
   */
  readonly quota?: { readonly id: string; readonly maxTokens: number };
};

/**
 * 每笔发送最先调用:不是登记库签发的能力 / 跨 run -> 抛 `E_REGISTRY{attempt}`;管线把任何抛出(含异常代理)折成 `denied{attempt}`,不外泄。
 * 每次调用都重新核对(不缓存首次结果):能力被换 / 作废后的下一笔即拒。
 */
export function attemptGuardOf(w: RealWire): () => void {
  const { attempt, run_id } = w;
  return () => assertAttemptCurrent(attempt, run_id);
}

// ---------------------------------------------------------------- 合成批的登记写入(CONTRACT §19.26-w6)
// 本文件是登记库写入口的**唯一**值导入点之一:`cli/synthetic-gate.ts` / `cli/synthetic-run.ts` 只经这里登记 / 写终态,不直接引 `registry/`。

/** 本装配实际通过的闸名(固定表:逐项 `passed`;`start` 的 `gates` 字段)。取值只增不改。 */
export const SYNTH_GATES: Readonly<Record<string, 'passed'>> = Object.freeze({
  names: 'passed',
  pins: 'passed',
  quota: 'passed',
  preflight: 'passed',
  prescan: 'passed',
  credential: 'passed',
  identity: 'passed',
});

/** 登记字段不收空格:判定提示版本串里的空格以 `_` 代替(只用于登记 `prompt_versions` 的值)。 */
export const registryTokenOf = (v: string): string => v.replace(/ /g, '_');

const HEX40 = /^[0-9a-f]{40}$/;
/** 工具提交变量(启动脚本核实后传入;**自报**,工具不独证):缺 / 形状错 -> 拒。 */
export const TOOL_COMMIT_ENV = 'KW_TOOL_COMMIT_SHA';
export function toolCommitShaOf(env: Readonly<Record<string, string | undefined>>): string {
  const v = env[TOOL_COMMIT_ENV];
  if (typeof v !== 'string' || !HEX40.test(v))
    throw new KwError('E_CONFIG', { path: TOOL_COMMIT_ENV, reason: 'bad_value' });
  return v;
}

export type SyntheticStartFacts = {
  readonly kind: SynthKind;
  readonly run_id: string;
  /** 请求实际编码的模型名(合成批 = verify 名)。 */
  readonly model: string;
  readonly adapter: string;
  readonly protocol: string;
  readonly wire_version: string;
  readonly endpoint_origin_sha256: string;
  readonly judge_prompt_version: string;
  /** 组合根 `host.clock.now()` 读一次:登记库内部不取时间。 */
  readonly started_at: string;
  readonly quota_id: string;
  readonly plan_sha256: string;
  readonly confirmation_sha256: string;
  readonly pairs_sha256: string;
  readonly tool_commit_sha: string;
};

/**
 * 合成批 `start` 的输入(§19.26-w6;`start` 记录来源单点):`run_location` 恒 `local`(§19.26-wa3);`started_at` 由调用方读一次传入;
 * 同进程重试装配传同一份(字节全等 -> 幂等重新签发)。键集以 `registerAttemptStart` 的严格校验为准,多 / 缺键在登记处拒。
 */
export function syntheticStartInputOf(f: SyntheticStartFacts): SynthStartInput {
  return {
    run_id: f.run_id,
    kind: f.kind,
    run_location: 'local',
    model: f.model,
    adapter: f.adapter,
    protocol: f.protocol,
    wire_version: f.wire_version,
    endpoint_origin_sha256: f.endpoint_origin_sha256,
    prompt_versions: { judge: registryTokenOf(f.judge_prompt_version) },
    started_at: f.started_at,
    budget_confirmation_ref: {
      quota_id: f.quota_id,
      plan_sha256: f.plan_sha256,
      confirmation_sha256: f.confirmation_sha256,
    },
    gates: SYNTH_GATES,
    tool_version: TOOL_VERSION,
    tool_commit_sha: f.tool_commit_sha,
    pairs_sha256: f.pairs_sha256,
  };
}

/**
 * 登记根核验器(子进程一侧):规则同 `kw leak-scan run` 外壳(`makeRegistryRootVerifier`),但子进程只知道数据目录 / 存储根 / 工具仓库——
 * 控制根与捕获根它不知道,与它们的不相交由外壳核(命名残余,§19.26-wa2 / Q-W5)。文件端口取 `host.leakScan.fs`(真实宿主里与 `host.fs` 同一个 `NodeFs`);
 * 没有它 = 无法核验 = 拒(`E_REGISTRY{root}`,不降级)。
 */
export function registryRootVerifierOf(
  host: Pick<CliHost, 'leakScan' | 'fs' | 'uid' | 'toolRepoRoot'>,
  cfg: { paths: { data_dir: string }; storage: { local: { root: string } } },
): (root: string) => Promise<void> {
  const ls = host.leakScan;
  return (root) => {
    if (ls === undefined) return Promise.reject(new KwError('E_REGISTRY', { reason: 'root' }));
    const guard = new PathGuard({
      fs: host.fs,
      uid: host.uid,
      toolRepoRoot: host.toolRepoRoot,
      allowInsideGit: false,
    });
    return makeRegistryRootVerifier({
      fs: ls.fs,
      guard,
      uid: host.uid,
      tool_repo_root: host.toolRepoRoot,
      surface_roots: [
        { channel_id: 'data_dir', root: cfg.paths.data_dir },
        { channel_id: 'storage_root', root: cfg.storage.local.root },
        { channel_id: 'tool_worktree', root: host.toolRepoRoot },
      ],
    })(root);
  };
}

/** 登记写入口(合成批与 build 共用同一份实现;两个窄类型只是各自的入参收窄)。 */
type AttemptRegistry = {
  has(run_id: string): Promise<boolean>;
  register(input: StartInput | SynthStartInput): Promise<AttemptStarted>;
  result(cap: AttemptStarted, input: ResultInput): Promise<{ result_sha256: string }>;
};
export type SyntheticRegistry = {
  /** 该 run 是否已有 `start`(同 run_id 重放一律拒,不依赖「字节恰好不同」)。 */
  has(run_id: string): Promise<boolean>;
  register(input: SynthStartInput): Promise<AttemptStarted>;
  result(cap: AttemptStarted, input: ResultInput): Promise<{ result_sha256: string }>;
};
/** build 真路径的登记写入口(CONTRACT §19.26-w9):形状同合成批,`register` 只收 build 的 `start`。 */
export type BuildRegistry = {
  has(run_id: string): Promise<boolean>;
  register(input: StartInput): Promise<AttemptStarted>;
  result(cap: AttemptStarted, input: ResultInput): Promise<{ result_sha256: string }>;
};

type RegistryPorts = {
  fs: FsPort;
  uid: number;
  root: string;
  verifyRoot: (root: string) => Promise<void>;
};

function registryOfPorts(deps: RegistryPorts): AttemptRegistry {
  const d: RegistryDeps = {
    fs: deps.fs,
    uid: deps.uid,
    root: deps.root,
    verifyRoot: deps.verifyRoot,
  };
  return {
    has: (run_id) => hasAttemptStart(d, run_id),
    register: (input) => registerAttemptStart(d, input),
    result: (cap, input) => recordResult(d, cap, input),
  };
}

/** 绑定登记根后的写入口:`register` 在 `start.json` 落盘(含目录同步)后才返回能力;`result` 只收能力。 */
export function syntheticRegistryOf(deps: RegistryPorts): SyntheticRegistry {
  return registryOfPorts(deps);
}

/** build 真路径的写入口(同上;`register` 在类型上只收 build / eval 的 `start`)。 */
export function buildRegistryOf(deps: RegistryPorts): BuildRegistry {
  return registryOfPorts(deps);
}

// ---------------------------------------------------------------- build 真路径的 start(CONTRACT §19.26-w9)

/** build 装配实际通过的闸名(固定表:逐项 `passed`;`start` 的 `gates` 字段)。取值只增不改。 */
export const BUILD_GATES: Readonly<Record<string, 'passed'>> = Object.freeze({
  pins: 'passed',
  lock: 'passed',
  grant: 'passed',
  approvals: 'passed',
  scan: 'passed',
  quality: 'passed',
  budget: 'passed',
  credential: 'passed',
  identity: 'passed',
});

export type BuildStartFacts = {
  readonly run_id: string;
  /** build 的请求横跨三个角色;`start.model` 记抽取角色的模型名(其余角色名由 `wire_version` + 判定器身份核对绑定)。 */
  readonly model: string;
  readonly adapter: string;
  readonly protocol: string;
  readonly wire_version: string;
  readonly endpoint_origin_sha256: string;
  readonly extract_prompt_version: string;
  readonly judge_prompt_version: string;
  /** 组合根 `host.clock.now()` 读一次:登记库内部不取时间。 */
  readonly started_at: string;
  readonly quota_id: string;
  readonly plan_sha256: string;
  readonly confirmation_sha256: string;
  /** 语料提交与锁摘要:取自闸通过物(已验证),不取调用方配置。 */
  readonly corpus_commit_sha: string;
  readonly corpus_lock_sha256: string;
  readonly tool_commit_sha: string;
};

/**
 * build 真路径 `start` 的输入(§19.26-w9;与合成批同一个来源单点风格):`run_location` 恒 `local`,`eval_lock_sha256` 恒 null,
 * `prompt_versions = {extract, judge}`(空格以 `_` 代替)。键集以 `registerAttemptStart` 的严格校验为准,多 / 缺键在登记处拒。
 */
export function buildStartInputOf(f: BuildStartFacts): StartInput {
  return {
    run_id: f.run_id,
    kind: 'build',
    run_location: 'local',
    model: f.model,
    adapter: f.adapter,
    protocol: f.protocol,
    wire_version: f.wire_version,
    endpoint_origin_sha256: f.endpoint_origin_sha256,
    corpus_commit_sha: f.corpus_commit_sha,
    corpus_lock_sha256: f.corpus_lock_sha256,
    eval_lock_sha256: null,
    prompt_versions: {
      extract: registryTokenOf(f.extract_prompt_version),
      judge: registryTokenOf(f.judge_prompt_version),
    },
    started_at: f.started_at,
    budget_confirmation_ref: {
      quota_id: f.quota_id,
      plan_sha256: f.plan_sha256,
      confirmation_sha256: f.confirmation_sha256,
    },
    gates: BUILD_GATES,
    tool_version: TOOL_VERSION,
    tool_commit_sha: f.tool_commit_sha,
  };
}

// ---------------------------------------------------------------- eval 真装配的 start(CONTRACT §25)

/** eval 装配实际通过的闸名(固定表;取值只增不改):build 的全部,加题集锁、被测版本、封存快照、来源口径与计划重算。 */
export const EVAL_GATES: Readonly<Record<string, 'passed'>> = Object.freeze({
  ...BUILD_GATES,
  eval_lock: 'passed',
  release: 'passed',
  snapshot: 'passed',
  sources_currency: 'passed',
  plan: 'passed',
});

export type EvalStartFacts = Omit<
  BuildStartFacts,
  'extract_prompt_version' | 'judge_prompt_version'
> & {
  readonly answer_prompt_version: string;
  readonly eval_lock_sha256: string;
  /** 被测版本摘要:取自已核验读取端的信任锚,不收调用方自报(§20.13a 第 5 条)。 */
  readonly release_sha256: string;
};

/** eval 真装配 `start` 的输入:`model` = 答题模型名;`release_sha256` 必带(换版重跑不会混进同一组 attempt)。 */
export function evalStartInputOf(f: EvalStartFacts): StartInput {
  return {
    run_id: f.run_id,
    kind: 'eval',
    run_location: 'local',
    model: f.model,
    adapter: f.adapter,
    protocol: f.protocol,
    wire_version: f.wire_version,
    endpoint_origin_sha256: f.endpoint_origin_sha256,
    corpus_commit_sha: f.corpus_commit_sha,
    corpus_lock_sha256: f.corpus_lock_sha256,
    eval_lock_sha256: f.eval_lock_sha256,
    prompt_versions: { answer: registryTokenOf(f.answer_prompt_version) },
    started_at: f.started_at,
    budget_confirmation_ref: {
      quota_id: f.quota_id,
      plan_sha256: f.plan_sha256,
      confirmation_sha256: f.confirmation_sha256,
    },
    gates: EVAL_GATES,
    tool_version: TOOL_VERSION,
    tool_commit_sha: f.tool_commit_sha,
    // MUTATION-ANCHOR: M-EVALREAL-START-RELEASE(不写被测版本 -> 换了库重跑混在同一题集锁下)
    release_sha256: f.release_sha256,
  };
}

/**
 * `--run-id` / `--registry-root` 的形状核对(同一份规则:`parseRegistryFlags`,不另抄):返回第一个不合法的旗标名,全部合法 -> null。
 * 逐个探测(另一个旗标用固定合法值),让调用方能说出是哪一个错。
 */
export function invalidRegistryFlagOf(
  run_id: string,
  registry_root: string,
): '--run-id' | '--registry-root' | null {
  try {
    parseRegistryFlags(['--run-id', run_id, '--registry-root', '/r']);
  } catch {
    return '--run-id';
  }
  try {
    parseRegistryFlags(['--run-id', 'r', '--registry-root', registry_root]);
  } catch {
    return '--registry-root';
  }
  return null;
}
