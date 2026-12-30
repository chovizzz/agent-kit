/**
 * 组合根(§14.2):唯一允许 new 具体实现、创建签发端、读环境的层。
 * 夹具 + fake 的内置审批只在这里产生,且要求 `corpus: fixture` 与 `adapter: fake` 同时成立。
 */
import { assertBackendOpen } from './backends.js';
import { FakeModelAdapter, parseFakeScript } from '../adapters/fake.js';
import { createClaudeCliAdapter } from '../adapters/claude-cli.js';
import { createProcessRunner } from '../adapters/cli-runner.js';
import { createHttpTransport } from '../adapters/http-transport.js';
import { httpAdapterFactories, httpWireVersion } from '../adapters/registry.js';
import type { FakeScript } from '../adapters/fake.js';
import { assertBuildApproval, createApprovalGate, createAuthVerifier } from '../approval/gate.js';
import type { BypassReport } from '../adapters/dispatch.js';
import { createBudgetGate } from '../budget/gate.js';
import type { BudgetGate } from '../budget/gate.js';
import { createFileLedger } from '../budget/ledger.js';
import type { Approval, ValidatedConfig } from '../config/types.js';
import type { Purpose as ApprovalPurpose } from '../approval/check.js';
import { isRealCorpusPass } from '../realcorpus/gate.js';
import type { RealCorpusPass } from '../realcorpus/gate.js';
import type { Scanner } from '../scan/scanner.js';
import type { SourceReader } from '../source/reader.js';
import { openUnderRoot } from '../config/validate.js';
import { createEvidenceVerifier } from '../evidence/verifier.js';
import { createAuthenticator } from '../evidence/auth.js';
import { judgeFromScript, parseJudgeScript } from '../evidence/judge.js';
import { createMerger } from '../merge/merger.js';
import { createModelCurator } from '../model/curate.js';
import { buildExtractKey } from '../cache/key.js';
import { createFsCandidateCache } from '../cache/candidate-cache.js';
import { createCachedExtractor } from '../cache/cached-extractor.js';
import type { CacheStats } from '../cache/cached-extractor.js';
import {
  createModelCandidateSource,
  extractPromptCfgOf,
  extractPromptVersionOf,
  extractSystemOf,
} from '../model/extract.js';
import type { OnExactCandidates } from '../model/extract.js';
import { createModelSupportJudge, judgePromptOf, VERIFY_OUTPUT_CAP } from '../model/judge.js';
import { declaresSubject } from '../util/source-subject.js';
import { createModelPipeline } from '../model/pipeline.js';
import { createGenerationAllocator } from '../alloc/generation.js';
import { createRevisionAllocator } from '../alloc/revision.js';
import { PathGuard } from '../paths/guard.js';
import { createPublisher } from '../publish/publisher.js';
import { createReleaseReader } from '../publish/reader.js';
import type { ReleaseReader, Timer } from '../publish/types.js';
import { createMirrorReader } from '../remote/pull.js';
import { mirrorCheckOf, remoteBuildOf } from './remote-wiring.js';
import { KwError } from '../ports/errors.js';
import { FsExistsError } from '../ports/fs.js';
import type { FsPort } from '../ports/fs.js';
import type {
  ApprovalGate,
  Destination,
  ModelAdapter,
  DenyLayer,
  ModelPipeline,
  ModelPurpose,
  VoucherClaimer,
} from '../ports/model.js';
import type { Candidate, Chunk, SupportJudge } from '../ports/types.js';
import type { ProvenanceGate } from '../ports/provenance.js';
import type { Provenance } from '../model/provenance.js';
import type { Curator } from '../render/types.js';
import { CLI_ACCOUNT, CLI_ENDPOINT } from '../util/cli-dest.js';
import { isLoopbackHost, normalizeEndpoint, splitEndpoint } from '../util/endpoint.js';
import { canonicalJson, sha256Hex } from '../util/hash.js';
import type { PipelineDeps } from '../pipeline/pipeline.js';
import { createScanner } from '../scan/scanner.js';
import { createSourceReader } from '../source/reader.js';
import { assertAnswerModelMatchesLock } from '../eval/answer-model.js';
import { deepFreeze } from '../eval/freeze.js';
import { isBatchBudgetApproval } from './batch-budget-verify.js';
import type { BatchBudgetApproval } from './batch-budget-verify.js';
import { attemptGuardOf } from './attempt-wire.js';
import type { RealWire } from './attempt-wire.js';
import type { AdapterFactory, CliHost } from './host.js';

export const FIXTURE_ACCOUNT = 'fixture';
export const FIXTURE_ENDPOINT = 'none:';
const PURPOSES: readonly ModelPurpose[] = ['extract', 'verify', 'curate'];

/** 内置审批的唯一判据:夹具语料 且 fake 适配器,两个条件缺一不可。 */
export function isFixtureFake(cfg: Pick<ValidatedConfig, 'project' | 'model'>): boolean {
  return cfg.project.corpus === 'fixture' && cfg.model.adapter === 'fake';
}

/** 夹具 + fake 的内置审批(1 天有效,只覆盖 extract / verify / curate 与已允许类别);任一条件不满足 -> 空。 */
export function builtinFixtureApprovals(
  cfg: Pick<ValidatedConfig, 'project' | 'model' | 'egress'>,
  now: Date,
): Approval[] {
  if (!isFixtureFake(cfg)) return [];
  return PURPOSES.map((purpose) => ({
    id: `builtin-fixture-${purpose}`,
    purpose,
    adapter: 'fake',
    endpoint: FIXTURE_ENDPOINT,
    account: FIXTURE_ACCOUNT,
    categories: [...cfg.egress.allow_categories],
    expires_at: new Date(now.getTime() + 24 * 3600 * 1000).toISOString(),
    approved_by: 'builtin-fixture',
    approved_on: now.toISOString().slice(0, 10),
  }));
}

/**
 * 评测答题(`kw eval` 的夹具 + fake 路径)的内置审批:**只**覆盖 `answer` 用途(1 天有效,已允许类别);
 * 与 `builtinFixtureApprovals` 分开(后者不含 answer 是既有断言,S5.3 钉住);夹具 + fake 之外 -> 空。
 */
export function evalFixtureApprovals(
  cfg: Pick<ValidatedConfig, 'project' | 'model' | 'egress'>,
  now: Date,
): Approval[] {
  if (!isFixtureFake(cfg)) return [];
  return [
    {
      id: 'builtin-fixture-answer',
      purpose: 'answer',
      adapter: 'fake',
      endpoint: FIXTURE_ENDPOINT,
      account: FIXTURE_ACCOUNT,
      categories: [...cfg.egress.allow_categories],
      expires_at: new Date(now.getTime() + 24 * 3600 * 1000).toISOString(),
      approved_by: 'builtin-fixture',
      approved_on: now.toISOString().slice(0, 10),
    },
  ];
}

export const destinationOf = (cfg: Pick<ValidatedConfig, 'model'>): Destination => ({
  adapter: cfg.model.adapter,
  endpoint: FIXTURE_ENDPOINT,
  account: FIXTURE_ACCOUNT,
});

/** 将发送的数据类别 = 被允许且有源的类别。 */
export const categoriesOf = (cfg: Pick<ValidatedConfig, 'sources'>): string[] =>
  [...new Set(cfg.sources.filter((s) => s.allowed).map((s) => s.category))].sort();

async function readFixtureJson(cfg: ValidatedConfig, fs: FsPort, path: string): Promise<unknown> {
  for (const s of cfg.sources) {
    if (!path.startsWith(s.root + '/')) continue;
    const b = await openUnderRoot(
      fs,
      s.root,
      s.rootIdentity,
      path.slice(s.root.length + 1).split('/'),
    );
    if (b === null) break;
    try {
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(b));
    } catch {
      throw new KwError('E_CONFIG', { path, reason: 'script_json' }); // 脚本是文件输入:语法 / 编码错误按配置错误处理
    }
  }
  throw new KwError('E_FIXTURE_CONDITION', { reason: 'script_unreadable' });
}

const defaultFactory: AdapterFactory = (a) =>
  new FakeModelAdapter({
    script: a.script,
    verifier: a.verifier,
    vouchers: a.vouchers,
    onBypass: a.onBypass,
    sleep: a.sleep,
    ...(a.judge ? { judge: a.judge } : {}),
  });

/** 虚拟 / 真实调度器上的可中止休眠:到期或 signal 触发即返回(delay_ms 不得静默失效)。 */
function abortableSleep(
  sch: Pick<CliHost['scheduler'], 'sleep'>,
  ms: number,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((res) => {
    signal.addEventListener('abort', () => res(), { once: true });
    void sch.sleep(ms).then(res, res);
  });
}

/**
 * 适配器侧派发端口的延迟绑定(KW1h #1):适配器在 BudgetGate 之前构造,所以认领端口与旁路上报先交一个壳,
 * `bind` 时再接到 Gate。未绑定时认领一律 `forged`(无从认领即拒);绑定前的旁路上报累计后在 bind 时 flush。
 * `voucher_reused` 不在此计:Gate 在认领时已自己计一次(只在一处计数,不双计)。
 */
export type DispatchWiring = {
  vouchers: VoucherClaimer;
  onBypass: BypassReport;
  bind(budget: Pick<BudgetGate, 'reportBypass' | 'claimVoucher'>, buildId: string): void;
};

export function createDispatchWiring(): DispatchWiring {
  let bound: { budget: Pick<BudgetGate, 'reportBypass' | 'claimVoucher'>; buildId: string } | null =
    null;
  let early = 0;
  return {
    vouchers: {
      claim: (v, x) => (bound ? bound.budget.claimVoucher(v, x) : 'forged'),
    },
    onBypass: (kind) => {
      // MUTATION-ANCHOR: M-BYPASS-WIRE
      if (kind === 'voucher_reused') return;
      if (bound) bound.budget.reportBypass(bound.buildId);
      else early++;
    },
    bind(budget, buildId): void {
      if (bound) throw new KwError('E_INTERNAL', { reason: 'dispatch_wiring_rebound' });
      bound = { budget, buildId };
      for (; early > 0; early--) budget.reportBypass(buildId);
    },
  };
}

export type Approved = {
  gate: ApprovalGate;
  dispatch: DispatchWiring;
  adapter: ModelAdapter;
  dest: Destination;
  /** 每次发送前现取(不缓存):fake 恒为内置目的地;真适配器每次从 env 重新解析。 */
  resolveDestination: () => Destination;
  categories: string[];
  /**
   * 真正要跑(而不是只估算)之前调用一次的副作用准备;只有需要落盘的适配器才有(claude-cli:本次运行专用的沙箱目录)。
   * `--estimate` 与审批 / 凭据核对不得调用它(估算只读)。
   */
  prepare?: () => Promise<void>;
};

/** env 里的端点(完整 URL)规范化为「origin + base_path」;缺失 / 不可规范化 / 非 http(s) -> null。 */
export function endpointFromEnv(
  cfg: Pick<ValidatedConfig, 'model'>,
  host: Pick<CliHost, 'env'>,
): string | null {
  const name = cfg.model.endpoint_env;
  const raw = name === undefined ? undefined : host.env[name];
  if (raw === undefined || raw === '') return null;
  const n = normalizeEndpoint(raw);
  return n !== null && splitEndpoint(n) !== null ? n : null;
}

/** 一次装配要求的审批范围:构建 = 三个用途 × 源类别;质量评测 = verify × 合成评测类别。 */
type ApprovalScope = {
  categories: readonly string[];
  purposes: readonly ApprovalPurpose[];
  /** 给了 = 发送授权只用这份审批(真路径:通过物里 G6 核对过的那份,且已按用途过滤);缺省 = `cfg.egress.approvals`。 */
  approvals?: readonly Approval[];
  /** 给了 = 端点必须等于它(真路径:通过物里闸核对过的端点);装配时与逐次发送时 env 改投别处都拒。 */
  pinnedEndpoint?: string;
  /** 给了 = 适配器的 `models` / `protocol` 用这份(真路径:通过物的入口快照,装配后改调用方配置不生效)。 */
  models?: NonNullable<ValidatedConfig['model']['models']>;
  protocol?: ValidatedConfig['model']['protocol'];
  /**
   * 出站形态判别(CONTRACT §19.26-w4;缺省 = 既有行为不变):`loopback_replay` = 只许回环端点(旧 eval-judge 路径:无 G9 / 登记 / 出站扫描,
   * 非回环一律拒);`gated` = 已过受闸入口(真语料通过物;发往非回环仍需其余各闸)。**只增判别,不放宽任何既有闸**。
   */
  egress?: 'loopback_replay' | 'gated';
  /**
   * 只由两个受闸入口传入:合成批(`approveForSyntheticBatch`)与 build 真路径(`approveForRegisteredBuild`,§19.26-w9):放行 `protocol: responses` 的非回环端点。
   * 第三个是 eval 真装配(`approveForRegisteredEval`,§25)。缺省(含 `approveForRealBuild`、夹具路径、旧 eval-judge 路径)= 非回环 responses 仍被
   * M-RESP-REMOTE-GATE 拦。装配与逐次发送两处都认它;不是 `egress: 'gated'` 的一刀切推论。
   */
  allowRemoteResponses?: true;
  /** 只由 `approveForRegisteredEval` 传入(§25):给了 = 本次构造的适配器实例支持 `answer`,上界名表随之多一个名字;build / 合成批不得给。 */
  answerModel?: string;
};

/** 判定质量评测的数据类别(CONTRACT §16.6):对集发往真网关属出境,需 egress.approvals 显式覆盖。 */
export const JUDGE_EVAL_CATEGORY = 'synthetic-judge-eval';

/** 真适配器(gateway / claude-api)的装配:端点 / 传输安全 -> 构建前审批 -> 凭据 -> 才构造 transport 与适配器。 */
function constructHttp(
  cfg: ValidatedConfig,
  host: CliHost,
  adapter: 'gateway' | 'claude-api',
  scope: ApprovalScope = { categories: categoriesOf(cfg), purposes: PURPOSES },
): Approved {
  const m = cfg.model;
  if (
    m.endpoint_env === undefined ||
    m.api_key_env === undefined ||
    m.account === undefined ||
    m.models === undefined
  )
    throw new KwError('E_CONFIG_HALF', { path: 'model' });
  // 装配时一次性取 models / protocol:发送瞬间的闭包不再读可变的 cfg(真路径取通过物的快照)
  const models = scope.models ?? m.models;
  const protocol = scope.protocol ?? m.protocol;
  const endpoint = endpointFromEnv(cfg, host);
  if (endpoint === null)
    throw new KwError('E_CONFIG', { path: 'model.endpoint_env', reason: 'bad_endpoint' });
  // 通过物里的端点可能是未规范化写法:两侧都规范化后比较(规范化失败 -> 空串,必不相等)
  const pinned =
    scope.pinnedEndpoint === undefined
      ? undefined
      : (normalizeEndpoint(scope.pinnedEndpoint) ?? '');
  // MUTATION-ANCHOR: M-S53-ENDPOINT-PINNED(去掉 -> 过闸后 env 改投另一个同样有审批的端点,质量核验未覆盖它)
  if (pinned !== undefined && endpoint !== pinned)
    throw new KwError('E_REAL_CORPUS_GATE', { reason: 'endpoint_changed' });
  const ep = splitEndpoint(endpoint) as NonNullable<ReturnType<typeof splitEndpoint>>;
  // 非回环 http 一律拒;回环 http 只给 corpus: fixture 的录放桩(§16.2)
  const loopbackOk = cfg.project.corpus === 'fixture' && isLoopbackHost(ep.hostname);
  // MUTATION-ANCHOR: M-HTTP-INSECURE-CONFIG
  if (ep.scheme === 'http' && !loopbackOk)
    throw new KwError('E_CONFIG', { path: 'model.endpoint_env', reason: 'insecure_origin' });
  // KW5 临时代码闸(CONTRACT §19.11):responses 协议在 S5.2b / S5.2c / S5.5 落地前不得对非回环端点装配
  // (所有真 HTTP 装配 —— build 与 eval-judge —— 都经本函数,在审批 / 凭据 / transport / 工厂之前拒)。回环判定沿用 isLoopbackHost
  // MUTATION-ANCHOR: M-RESP-REMOTE-GATE
  const remoteResponsesOk = scope.allowRemoteResponses === true;
  if (protocol === 'responses' && !isLoopbackHost(ep.hostname) && !remoteResponsesOk)
    throw new KwError('E_CONFIG', {
      path: 'model.protocol',
      reason: 'responses_remote_blocked',
    });
  // 旧路径封口(§19.26-w4):`loopback_replay` 的装配对非回环端点一律拒(其后各步零执行:审批 / 凭据 / transport / 工厂都未构造)
  // MUTATION-ANCHOR: M-WIRE-REMOTE-NEEDS-GATE(去掉 -> 旧 eval-judge 路径对非回环端点仍可无登记装配并发送)
  if (scope.egress === 'loopback_replay' && !isLoopbackHost(ep.hostname))
    throw new KwError('E_CONFIG', { path: 'model.endpoint_env', reason: 'remote_requires_gate' });
  const now = host.clock.now();
  const gate = createApprovalGate({ approvals: [...(scope.approvals ?? cfg.egress.approvals)] });
  const account = m.account;
  const dest: Destination = { adapter, endpoint, account };
  const categories = [...scope.categories];
  // MUTATION-ANCHOR: M-APPROVAL-BUILD-HTTP
  assertBuildApproval(gate, dest, categories, scope.purposes, now);
  const keyName = m.api_key_env;
  // MUTATION-ANCHOR: M-CRED-MISSING
  const present = host.env[keyName];
  if (present === undefined || present === '')
    throw new KwError('E_ADAPTER_CREDENTIAL', { path: 'model.api_key_env' });
  const transport = (host.httpTransportFactory ?? ((o) => createHttpTransport(o)))({
    allowLoopbackHttp: cfg.project.corpus === 'fixture',
  });
  const dispatch = createDispatchWiring();
  const factory = host.httpAdapterFactories?.[adapter] ?? httpAdapterFactories[adapter];
  const built = factory({
    ...(protocol !== undefined ? { protocol } : {}),
    models,
    ...(scope.answerModel !== undefined ? { answerModel: scope.answerModel } : {}),
    temperature: m.params.temperature,
    verifier: createAuthVerifier(gate),
    vouchers: dispatch.vouchers,
    onBypass: dispatch.onBypass,
    transport,
    // 发送瞬间现取;不缓存、不进日志
    secret: () => host.env[keyName] ?? '',
  });
  return {
    gate,
    dispatch,
    adapter: built,
    dest,
    resolveDestination: () => {
      const cur = endpointFromEnv(cfg, host) ?? '';
      if (pinned !== undefined && cur !== pinned) return { adapter, endpoint: '', account };
      // 临时代码闸的发送侧(§19.11):装配后 env 被改投到另一个**已获批**的非回环端点,也不得发出 responses 请求;
      // 返回空端点 = 不匹配任何审批 -> denied(approval),零外发(与端点变量被删同一语义)
      // MUTATION-ANCHOR: M-RESP-REMOTE-GATE-SEND
      if (
        protocol === 'responses' &&
        !remoteResponsesOk &&
        !isLoopbackHost(splitEndpoint(cur)?.hostname ?? '')
      )
        return { adapter, endpoint: '', account };
      // 旧路径的发送侧同口径:装配后 env 被改投到非回环端点 -> 空端点(denied approval),零外发
      if (scope.egress === 'loopback_replay' && !isLoopbackHost(splitEndpoint(cur)?.hostname ?? ''))
        return { adapter, endpoint: '', account };
      return { adapter, endpoint: cur, account };
    },
    categories,
  };
}

/**
 * claude-cli(恒实验,仅 fixture)的装配:构建前审批 -> 可执行文件 / 凭据 -> 隔离目录 -> 才构造 runner 与适配器。
 * 目的地是固定常量(不读 env);子进程环境由适配器按白名单组装,这里只给 PATH 与凭据来源。
 */
async function constructCli(cfg: ValidatedConfig, host: CliHost): Promise<Approved> {
  const m = cfg.model;
  if (m.api_key_env === undefined || m.models === undefined || m.cli === undefined)
    throw new KwError('E_CONFIG_HALF', { path: 'model' });
  const gate = createApprovalGate({ approvals: [...cfg.egress.approvals] });
  const dest: Destination = { adapter: 'claude-cli', endpoint: CLI_ENDPOINT, account: CLI_ACCOUNT };
  const categories = categoriesOf(cfg);
  assertBuildApproval(gate, dest, categories, PURPOSES, host.clock.now());
  const exe = host.env[m.cli.executable_env];
  if (exe === undefined || exe === '' || !exe.startsWith('/'))
    throw new KwError('E_ADAPTER_UNAVAILABLE', {
      adapter: 'claude-cli',
      reason: 'executable_missing',
    });
  const keyName = m.api_key_env;
  const present = host.env[keyName];
  if (present === undefined || present === '')
    throw new KwError('E_ADAPTER_CREDENTIAL', { path: 'model.api_key_env' });
  // 隔离目录:本次运行专用(叶子名含 nonce),在 `prepare()` 里才由 PathGuard 创建;装配 / 估算不落盘
  const guard = guardOf(cfg, host);
  const run = `${cfg.paths.data_dir}/cli-sandbox/run-${host.proc.newNonce()}`;
  const work = `${run}/work`;
  const home = `${run}/home`;
  let prepared = false;
  const prepare = async (): Promise<void> => {
    if (prepared)
      throw new KwError('E_ADAPTER_UNAVAILABLE', {
        adapter: 'claude-cli',
        reason: 'sandbox_reused',
      });
    prepared = true;
    // 叶子必须是全新的:先受守卫地建好父目录,再对叶子做独占 mkdir(检查与创建是同一个原子操作);
    // 已存在(含预先放进去的东西)一律拒绝,不信任其内容为空
    await guard.createPrivateDir(`${cfg.paths.data_dir}/cli-sandbox`);
    try {
      // MUTATION-ANCHOR: M-CLI-SANDBOX-EXCL
      await host.fs.mkdir(run, 0o700);
    } catch (e) {
      if (e instanceof FsExistsError)
        throw new KwError('E_ADAPTER_UNAVAILABLE', {
          adapter: 'claude-cli',
          reason: 'sandbox_exists',
        });
      throw e;
    }
    await guard.createPrivateDir(work);
    await guard.createPrivateDir(home);
  };
  const runner = (host.processRunnerFactory ?? createProcessRunner)();
  const dispatch = createDispatchWiring();
  const adapter = createClaudeCliAdapter({
    models: m.models,
    verifier: createAuthVerifier(gate),
    vouchers: dispatch.vouchers,
    onBypass: dispatch.onBypass,
    runner,
    executable: exe,
    workDir: work,
    homeDir: home,
    pathEnv: host.env['PATH'] ?? '/usr/bin:/bin',
    expectedVersion: m.cli.version,
    secret: () => host.env[keyName] ?? '',
  });
  return { gate, dispatch, adapter, dest, resolveDestination: () => dest, categories, prepare };
}

/**
 * 构建前一次核对(§6.3 边界 (a))之后才构造适配器:适配器 / 后端不可用、审批缺失或目的地不符 -> 抛错,工厂**未被调用**(T7.11a)。
 */
export async function approveAndConstruct(cfg: ValidatedConfig, host: CliHost): Promise<Approved> {
  assertBackendOpen(cfg.storage.backend);
  if (cfg.model.adapter === 'gateway' || cfg.model.adapter === 'claude-api')
    return constructHttp(cfg, host, cfg.model.adapter);
  if (cfg.model.adapter === 'claude-cli') return constructCli(cfg, host);
  if (cfg.model.adapter !== 'fake')
    throw new KwError('E_ADAPTER_UNAVAILABLE', { adapter: cfg.model.adapter });
  const now = host.clock.now();
  const gate = createApprovalGate({
    approvals: [...cfg.egress.approvals, ...builtinFixtureApprovals(cfg, now)],
  });
  const dest = destinationOf(cfg);
  const categories = categoriesOf(cfg);
  assertBuildApproval(gate, dest, categories, PURPOSES, now);
  const fake = cfg.model.fake;
  if (fake === undefined) throw new KwError('E_FIXTURE_CONDITION', { reason: 'no_fake_script' });
  const script: FakeScript = parseFakeScript(await readFixtureJson(cfg, host.fs, fake.script));
  const judge: SupportJudge | undefined =
    fake.judge_script === undefined
      ? undefined
      : judgeFromScript(parseJudgeScript(await readFixtureJson(cfg, host.fs, fake.judge_script)));
  const make = host.adapterFactory ?? defaultFactory;
  const dispatch = createDispatchWiring();
  const adapter = make({
    cfg,
    // 适配器只拿 verify(运行时隔离,不是类型收窄):拿不到 authorize / check
    verifier: createAuthVerifier(gate),
    vouchers: dispatch.vouchers,
    onBypass: dispatch.onBypass,
    script,
    sleep: (ms, signal) => abortableSleep(host.scheduler, ms, signal),
    ...(judge ? { judge } : {}),
  });
  return { gate, dispatch, adapter, dest, resolveDestination: () => dest, categories };
}

/**
 * `kw eval` 的装配(S5.3b-3b):**只许夹具 + fake / 回放适配器**。任何会构造真传输的适配器(gateway / claude-api / claude-cli)
 * 在读**任何**环境变量、构造**任何**工厂之前拒(`E_REFUSED{eval_adapter_not_fake}`),直到 owner 授权 S5.6——
 * 否则非 real 的 HTTP 配置会让新命令在授权前联网。审批范围 = answer × 已允许类别;本函数不读 env、不碰 api_key_env / endpoint_env。
 */
export async function approveForEval(
  cfg: ValidatedConfig,
  host: CliHost,
): Promise<Approved & { replayScriptSha256: string }> {
  // MUTATION-ANCHOR: M-S53B3B-EVAL-ADAPTER-FAKE-ONLY(放行非 fake 适配器 -> 非 real 的 HTTP 配置也能驱动评测答题,在授权前联网)
  if (cfg.model.adapter !== 'fake' || cfg.project.corpus !== 'fixture')
    throw new KwError('E_REFUSED', { reason: 'eval_adapter_not_fake' });
  assertBackendOpen(cfg.storage.backend);
  const now = host.clock.now();
  const gate = createApprovalGate({
    approvals: [...cfg.egress.approvals, ...evalFixtureApprovals(cfg, now)],
  });
  const dest = destinationOf(cfg);
  const categories = categoriesOf(cfg);
  assertBuildApproval(gate, dest, categories, ['answer'], now);
  const fake = cfg.model.fake;
  if (fake === undefined) throw new KwError('E_FIXTURE_CONDITION', { reason: 'no_fake_script' });
  const script: FakeScript = parseFakeScript(await readFixtureJson(cfg, host.fs, fake.script));
  const make = host.adapterFactory ?? defaultFactory;
  const dispatch = createDispatchWiring();
  const adapter = make({
    cfg,
    verifier: createAuthVerifier(gate),
    vouchers: dispatch.vouchers,
    onBypass: dispatch.onBypass,
    script,
    sleep: (ms, signal) => abortableSleep(host.scheduler, ms, signal),
  });
  // 适配器实际消费的那份脚本(解析后)的摘要:题集锁不绑它,报告里如实记下
  const replayScriptSha256 = sha256Hex(canonicalJson(script));
  return {
    gate,
    dispatch,
    adapter,
    dest,
    resolveDestination: () => dest,
    categories,
    replayScriptSha256,
  };
}

/**
 * `kw eval-judge` 的构建前核对与装配:只允许真适配器(fake / claude-cli 的报告不是证据,直接拒绝);
 * 审批范围 = verify × `synthetic-judge-eval`。凭据 / 审批 / 传输安全的顺序与规则同构建(constructHttp)。
 */
export function approveForJudgeEval(cfg: ValidatedConfig, host: CliHost): Approved {
  assertBackendOpen(cfg.storage.backend);
  if (cfg.model.adapter !== 'gateway' && cfg.model.adapter !== 'claude-api')
    throw new KwError('E_ADAPTER_UNAVAILABLE', { adapter: cfg.model.adapter });
  // 缺端点变量 = 缺 env(契约 §16.6:退出码 3);非空但格式非法仍由 constructHttp 报 E_CONFIG
  const epName = cfg.model.endpoint_env;
  if (epName !== undefined && (host.env[epName] ?? '') === '')
    throw new KwError('E_ADAPTER_UNAVAILABLE', {
      adapter: cfg.model.adapter,
      reason: 'endpoint_env_missing',
    });
  const a = constructHttp(cfg, host, cfg.model.adapter, {
    categories: [JUDGE_EVAL_CATEGORY],
    purposes: ['verify'],
    egress: 'loopback_replay',
  });
  // 整次跑批固定在装配时核准的目的地:报告里的来源标记取自 `a.dest`,发送也必须只发往它
  // (逐次发送前仍按审批与时钟重新核对;env 在跑批中被改投也不会让一次跑批混入两个来源)
  return { ...a, resolveDestination: () => a.dest };
}

const sortedEntries = (o: object | undefined): Array<[string, unknown]> =>
  Object.entries(o ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

/**
 * 真语料 build 的装配(S5.3):**只收闸签发的通过物**(运行时再核品牌),审批范围 = `pass.purposes` × `[锁的类别]`——
 * 不含 `curate`(§19.12 ①)、不取 `categoriesOf(cfg)`;适配器 / 传输只在这里之后才构造。
 * 本块内 CLI 恒停在闸(生产预算端口恒拒、凭据检查恒假),该函数只在测试里经离线通过物可达。
 */
export function approveForRealBuild(
  cfg: ValidatedConfig,
  host: CliHost,
  pass: RealCorpusPass,
): Approved {
  return realBuildApproval(cfg, host, pass, false);
}

/**
 * `kw build` 真路径的受闸装配(CONTRACT §19.26-w9,**唯一**对 build 条件解除 Q3 闸的入口):与 `approveForRealBuild` 同一份装配,差别只有
 * 放行 `protocol: responses` 的非回环端点。放行的前提由调用方(`cmdBuild` 的真路径)保证:通过物已签发、预算已核对、随后必经 attempt 登记
 * (管线 `attemptGuard`)与出站扫描(装配必带)才会有请求;`approveForRealBuild`(旧入口 / 其它调用方)仍拦。
 */
export function approveForRegisteredBuild(
  cfg: ValidatedConfig,
  host: CliHost,
  pass: RealCorpusPass,
): Approved {
  return realBuildApproval(cfg, host, pass, true);
}

/** 受闸装配(build 与 eval)共用:适配器可用,且配置与通过物逐项相同;返回收窄后的适配器名。 */
function gatedAdapterOf(cfg: ValidatedConfig, pass: RealCorpusPass): 'gateway' | 'claude-api' {
  if (cfg.model.adapter !== 'gateway' && cfg.model.adapter !== 'claude-api')
    throw new KwError('E_ADAPTER_UNAVAILABLE', { adapter: cfg.model.adapter });
  // 判定器身份绑定:质量前置核过的身份(adapter / verify 模型 / wire_version)与整份 `model.models`、`protocol` 必须等于
  // 本次装配用的配置,否则拒;适配器只用通过物的快照(`models` / `protocol`),不重读调用方配置
  // MUTATION-ANCHOR: M-S53-JUDGE-IDENTITY-BOUND(去掉 -> 过闸后只改 model.models.verify 等,用没有质量报告的判定器照常装配)
  if (
    cfg.model.adapter !== pass.judge.adapter ||
    cfg.model.models?.verify !== pass.judge.model ||
    httpWireVersion(cfg.model.adapter, cfg.model.protocol) !== pass.judge.wire_version ||
    cfg.model.account !== pass.account ||
    sha256Hex(splitEndpoint(pass.endpoint)?.origin ?? '') !== pass.judge.endpoint_origin_sha256 ||
    cfg.model.protocol !== pass.protocol ||
    JSON.stringify(sortedEntries(cfg.model.models)) !== JSON.stringify(sortedEntries(pass.models))
  )
    throw new KwError('E_REAL_CORPUS_GATE', { reason: 'judge_identity' });
  return cfg.model.adapter;
}

function realBuildApproval(
  cfg: ValidatedConfig,
  host: CliHost,
  pass: RealCorpusPass,
  remoteResponses: boolean,
): Approved {
  if (!isRealCorpusPass(pass) || pass.kind !== 'build')
    throw new KwError('E_REAL_CORPUS_GATE', { reason: 'pass' });
  assertBackendOpen(cfg.storage.backend);
  const adapter = gatedAdapterOf(cfg, pass);
  // MUTATION-ANCHOR: M-S53-REAL-SCOPE-NO-CURATE(改回缺省 PURPOSES / categoriesOf -> 真构建要求 / 授予 curate 用途)
  // 发送授权只认通过物里的审批且只含 pass.purposes 的用途:即使配置里还有 `curate` 审批,逐请求的 check / authorize 也不会放行它
  return constructHttp(cfg, host, adapter, {
    categories: [pass.corpus.lock.category],
    purposes: pass.purposes,
    egress: 'gated',
    // MUTATION-ANCHOR: M-WIRE-BUILD-Q3-SCOPED(approveForRealBuild 也放行 / 受闸入口不放行 -> 旧路径非回环 responses 被放行 / 受闸路径仍被拦,条件解除用例红)
    ...(remoteResponses ? { allowRemoteResponses: true as const } : {}),
    pinnedEndpoint: pass.endpoint,
    models: pass.models,
    protocol: pass.protocol,
    // 审批的类别收窄到锁的类别:逐请求的 check / authorize 对任何其它类别(含可变的 cfg.sources 里被改过的类别)一律拒
    // MUTATION-ANCHOR: M-S53-REAL-CATEGORY-PINNED(去掉类别收窄 -> 同用途、同目的地的其它类别审批仍能签发授权)
    approvals: pass.approvals
      .filter((a) => (pass.purposes as readonly string[]).includes(a.purpose))
      .filter((a) => a.categories.includes(pass.corpus.lock.category))
      .map((a) => ({ ...a, categories: [pass.corpus.lock.category] })),
  });
}

/**
 * `kw eval` 真装配的受闸入口(CONTRACT §25):只收 kind `eval` 的通过物,发送授权**只含 `answer`**(通过物的用途里还有 extract / verify,这里不带),
 * 端点 / 审批 / 模型表 / 协议都取通过物;适配器是评测自己的实例,答题模型名取冻结锁(先核等于配置里的那个)。
 * 对非回环 `responses` 的放行前提与 build 受闸入口相同:通过物已签发、随后必经登记(`attemptGuard`)与出站扫描才会有请求。
 * 唯一调用方是 `cli/real-eval.ts`(依赖闸钉住)。
 */
export function approveForRegisteredEval(
  cfg: ValidatedConfig,
  host: CliHost,
  pass: RealCorpusPass,
): Approved {
  if (!isRealCorpusPass(pass) || pass.kind !== 'eval' || pass.frozen === undefined)
    throw new KwError('E_REAL_CORPUS_GATE', { reason: 'pass' });
  assertBackendOpen(cfg.storage.backend);
  const adapter = gatedAdapterOf(cfg, pass);
  // MUTATION-ANCHOR: M-EVALREAL-ANSWER-MODEL(不核与锁相等 / 改取角色名 -> 用没冻结过的模型答题)
  const answerModel = assertAnswerModelMatchesLock(cfg, pass.frozen.lock.arms.model_id);
  const category = pass.corpus.lock.category;
  return constructHttp(cfg, host, adapter, {
    categories: [category],
    // MUTATION-ANCHOR: M-EVALREAL-ANSWER-ONLY(改用 pass.purposes / 不按用途过滤审批 -> 评测装配也能发 extract / verify)
    purposes: ['answer'],
    egress: 'gated',
    allowRemoteResponses: true,
    answerModel,
    pinnedEndpoint: pass.endpoint,
    models: pass.models,
    protocol: pass.protocol,
    approvals: pass.approvals
      .filter((a) => a.purpose === 'answer' && a.categories.includes(category))
      .map((a) => ({ ...a, categories: [category] })),
  });
}

/**
 * 合成批受闸入口的装配(CONTRACT §19.26-w6):**只收 `verifyBatchBudget` 签发的凭证**(运行时再核品牌),审批范围 = verify × `synthetic-judge-eval`,
 * 端点钉死为入口给出的(闸前读到的)那个;`models` / `protocol` 取装配入口的深冻结快照,装配后改调用方配置不生效。
 * 凭证里的「协议版本 / 判定模型名 / 重试上限」必须等于本次装配用的配置(`synth_identity`,先于任何工厂与凭据读取)。
 * `allowRemoteResponses: true` **只在这里**传入(依赖闸钉住):`kw build` / 旧 eval-judge 路径对非回环 responses 仍被拦(§19.11,条件解除)。
 * 本函数不读 key 以外的任何东西;key 的存在检查在 `constructHttp` 内,且只有生产凭据检查通过后才会走到这里(`cli/synthetic-gate.ts`)。
 */
export function approveForSyntheticBatch(
  cfg: ValidatedConfig,
  host: CliHost,
  approval: BatchBudgetApproval,
  endpoint: string,
): Approved {
  if (!isBatchBudgetApproval(approval))
    throw new KwError('E_REAL_CORPUS_GATE', { reason: 'synth_approval' });
  assertBackendOpen(cfg.storage.backend);
  const adapter = cfg.model.adapter;
  if (adapter !== 'gateway' && adapter !== 'claude-api')
    throw new KwError('E_ADAPTER_UNAVAILABLE', { adapter });
  const models = cfg.model.models;
  if (models === undefined) throw new KwError('E_CONFIG_HALF', { path: 'model.models' });
  const snapshot = deepFreeze(structuredClone({ ...models }));
  const protocol = cfg.model.protocol;
  // 凭证与装配的身份绑定:协议版本 / 判定模型 / 重试上限任一不符 -> 拒(换协议后旧确认不得借旧凭证装配)
  // MUTATION-ANCHOR: M-WIRE-IDENTITY-BOUND(去掉 -> 验证后改协议 / 判定模型 / 重试上限,仍用旧凭证装配并发送)
  if (
    approval.wire_version !== httpWireVersion(adapter, protocol) ||
    approval.model !== snapshot.verify ||
    approval.retry_max_attempts !== cfg.model.retry.max_attempts
  )
    throw new KwError('E_REAL_CORPUS_GATE', { reason: 'synth_identity' });
  // MUTATION-ANCHOR: M-WIRE-REMOTE-RESPONSES-SYNTH-ONLY(把 allowRemoteResponses 挪到别的装配入口 -> kw build / 旧路径的非回环 responses 被放行)
  return constructHttp(cfg, host, adapter, {
    categories: [JUDGE_EVAL_CATEGORY],
    purposes: ['verify'],
    egress: 'gated',
    allowRemoteResponses: true,
    pinnedEndpoint: endpoint,
    models: snapshot,
    ...(protocol !== undefined ? { protocol } : {}),
  });
}

export function timerOf(host: Pick<CliHost, 'scheduler'>): Timer {
  return {
    every(ms, fn) {
      let stopped = false;
      let cancel = (): void => undefined;
      const arm = (): void => {
        cancel = host.scheduler.after(ms, () => {
          if (stopped) return;
          fn();
          arm();
        });
      };
      arm();
      return () => {
        stopped = true;
        cancel();
      };
    },
  };
}

export function storeEnv(host: CliHost): {
  clock: CliHost['clock'];
  host: string;
  pid: number;
  isPidAlive: (pid: number) => boolean;
  sleep: (ms: number) => Promise<void>;
  newNonce: () => string;
} {
  return {
    clock: host.clock,
    host: host.proc.host,
    pid: host.proc.pid,
    isPidAlive: (p) => host.proc.isPidAlive(p),
    sleep: (ms) => host.proc.sleep(ms),
    newNonce: () => host.proc.newNonce(),
  };
}

/**
 * 本机版本读者(构建的上一版、`kw mcp`、`kw eval`):`storage.local.root` 上的 local 布局。远端后端下它是镜像(§20.4),
 * 打开版本前先核来源记录(M-RS-MIRROR-ORIGIN);`src/cli` 里构造本机读者只经这里(依赖闸钉住)。
 */
export function localReaderOf(cfg: ValidatedConfig, host: CliHost): ReleaseReader {
  const env = storeEnv(host);
  const inner = createReleaseReader({
    fs: host.fs,
    root: cfg.storage.local.root,
    clock: host.clock,
    host: env.host,
    pid: env.pid,
    newNonce: env.newNonce,
    timer: timerOf(host),
  });
  const check = mirrorCheckOf(cfg, host, env);
  // MUTATION-ANCHOR: M-WIRE-READER-MIRROR(远端后端也返回裸读者 -> 别的目标 / 从 local 切过来的镜像照常被读)
  return check === null ? inner : createMirrorReader({ ...check, inner });
}

export function guardOf(cfg: ValidatedConfig, host: CliHost): PathGuard {
  return new PathGuard({
    fs: host.fs,
    uid: host.uid,
    toolRepoRoot: host.toolRepoRoot,
    allowInsideGit: cfg.paths.allow_inside_git,
  });
}

export function sourceReaderOf(
  host: CliHost,
  dryRun: boolean,
): ReturnType<typeof createSourceReader> {
  return createSourceReader({ fs: host.fs, clock: host.clock, ...(dryRun ? { dryRun } : {}) });
}

/** 预算闸 + 模型管线(构建与质量评测共用;只在组合根 new 具体实现)。 */
export function wireModel(
  cfg: ValidatedConfig,
  host: CliHost,
  a: Approved,
  buildId: string,
  /** 真语料装配才给:最终出站正文扫描(§19.15);夹具 / fake 路径不给,行为不变。 */
  outbound?: Scanner,
  /** 真语料装配才给:请求里逻辑路径的扫描器(按组件;§19.15)。 */
  outboundPath?: Scanner,
  /** 真语料装配才给:不含熵的原文扫描器(§19.15)。 */
  outboundNoEntropy?: Scanner,
  /** 真语料装配才给:来源标签闸(§19.16)。给了 = 真路径强制来源标签,由装配处决定、不由请求方决定。 */
  provenance?: ProvenanceGate,
  /**
   * 真路径的 attempt 绑定(§19.26-w4;**只增在末位**,既有位置参数不动)。给了 = 装配 `attemptGuard`,每次 `call` 入口与每次重试迭代开头核对;
   * 缺省 = 夹具 / fake / 旧路径(行为不变)。
   */
  real?: RealWire,
): { budget: BudgetGate; model: ModelPipeline } {
  const D = cfg.paths.data_dir;
  const env = storeEnv(host);
  const guard = guardOf(cfg, host);
  const lockEnv = {
    host: env.host,
    pid: env.pid,
    isPidAlive: env.isPidAlive,
    sleep: env.sleep,
    newNonce: env.newNonce,
  };
  const budget = createBudgetGate({
    ledger: createFileLedger({
      fs: host.fs,
      clock: host.clock,
      dir: `${D}/ledger`,
      lock: lockEnv,
      checkLeaf: (p) => guard.checkLeaf(p),
    }),
    clock: host.clock,
    budget: cfg.model.budget,
    timeoutMs: cfg.model.timeout_ms,
    corpus: cfg.project.corpus,
    adapterBound: a.adapter.bound,
    scheduler: host.scheduler,
    // 额度层(§19.26-w6):合成批 / 真路径的额度归属与确认额度;缺省 = 行为不变
    ...(real?.quota !== undefined ? { quota: real.quota } : {}),
  });
  a.dispatch.bind(budget, buildId);
  // 载荷快照里的协议 / 模型身份在装配时固定一次(之后改配置对象不改变已冻结载荷的记录)
  const facts = {
    protocol: cfg.model.protocol ?? '',
    models: { ...cfg.model.models },
    answer: cfg.model.answer_model ?? '',
  };
  const model = createModelPipeline({
    budget,
    approvals: a.gate,
    adapter: a.adapter,
    clock: host.clock,
    scheduler: host.scheduler,
    resolveDestination: a.resolveDestination,
    timeoutMs: cfg.model.timeout_ms,
    maxAttempts: cfg.model.retry.max_attempts,
    ...(outbound !== undefined ? { outbound } : {}),
    ...(outboundPath !== undefined ? { outboundPath } : {}),
    ...(outboundNoEntropy !== undefined ? { outboundNoEntropy } : {}),
    ...(provenance !== undefined ? { provenance } : {}),
    ...(real !== undefined ? { attemptGuard: attemptGuardOf(real) } : {}),
    wireFacts: (p) => ({
      protocol: facts.protocol,
      model: p === 'answer' ? facts.answer : (facts.models?.[p] ?? ''),
    }),
  });
  return { budget, model };
}

/** 装配一次构建的全部依赖(只在组合根 new 具体实现;签发端只交给 Verifier,Merger 只拿 verify)。 */
export function wirePipeline(
  cfg: ValidatedConfig,
  host: CliHost,
  a: Approved,
  buildId: string,
  /** 真语料装配才给:源读取器(封存字节)与最终出站扫描;缺省 = 按路径读取的既有行为。 */
  real?: {
    source: SourceReader;
    outbound: Scanner;
    outboundPath?: Scanner;
    outboundNoEntropy?: Scanner;
    /**
     * 来源标签签发 / 校验(§19.16):抽取与判定带来源发送;缓存命中缺证据即重抽。
     * **必填键**:漏传 = 编译失败,不会静默退回裸请求;`null` 只给专测扫描器的夹具装配,生产入口恒传 `provenanceOf(pass, extractPromptCfgOf(cfg))`(依赖闸钉住)。
     */
    provenance: Provenance | null;
    /**
     * attempt 登记绑定(§19.26-w4):**必填键**,漏传 = 编译失败,不会静默退回无登记的真装配。`null` 只给专测其它闸的夹具装配;
     * `kw build` 真路径恒传登记库签发的能力(§19.26-w9;依赖闸钉住 `src/` 内零处 `attempt: null`)。
     */
    attempt: RealWire | null;
  },
): {
  deps: PipelineDeps;
  budget: BudgetGate;
  cacheStats: () => CacheStats | null;
  /** 结束远端会话(local = 空操作);调用方在构建结束时(含失败)调用。 */
  close: () => void;
} {
  // 真装配必须显式表态 attempt(类型层必填;运行时再核一次,防类型断言 / 动态构造绕过:缺键 = 拒绝装配,不退回无登记)
  // MUTATION-ANCHOR: M-WIRE-ATTEMPT-REAL-REQUIRED(去掉 -> 真装配漏传 attempt 时静默装配成无登记的发送路径)
  if (real !== undefined && (real as { attempt?: unknown }).attempt === undefined)
    throw new KwError('E_CONFIG_HALF', { path: 'real.attempt' });
  const provenance = real?.provenance ?? undefined;
  const D = cfg.paths.data_dir;
  const S = cfg.storage.local.root;
  const env = storeEnv(host);
  const lockEnv = {
    host: env.host,
    pid: env.pid,
    isPidAlive: env.isPidAlive,
    sleep: env.sleep,
    newNonce: env.newNonce,
  };
  const guard = guardOf(cfg, host);
  const { budget, model } = wireModel(
    cfg,
    host,
    a,
    buildId,
    real?.outbound,
    real?.outboundPath,
    real?.outboundNoEntropy,
    provenance?.gate,
    real?.attempt ?? undefined,
  );
  const categoryOf = (file: string): string =>
    cfg.sources.find((s) => s.id === file.split('/')[0])?.category ?? '';
  const extractCfg = extractPromptCfgOf(cfg);
  const extractSystem = extractSystemOf(extractCfg);
  const makeExtractor = (onExact?: OnExactCandidates) =>
    createModelCandidateSource({
      pipeline: model,
      system: extractSystem,
      buildId,
      categoryOf,
      maxOutputTokens: cfg.model.params.max_output_tokens,
      ...(onExact ? { onExact } : {}),
      ...(provenance !== undefined ? { provenance } : {}),
    });
  // 抽取缓存只给真适配器(gateway / claude-api):fake 的脚本步进与账本行数是既有用例的断言面,不被缓存改变(CONTRACT 16.12)
  const realAdapter = cfg.model.adapter === 'gateway' || cfg.model.adapter === 'claude-api';
  const extractModel = cfg.model.models?.extract;
  const extractKeyAt = (chunk: Chunk, endpoint: string): string | null =>
    extractModel === undefined
      ? null
      : buildExtractKey(chunk, {
          adapter: cfg.model.adapter,
          ...(cfg.model.protocol === 'responses' ? { protocol: 'responses' as const } : {}),
          model: extractModel,
          temperature: cfg.model.params.temperature,
          max_output_tokens: cfg.model.params.max_output_tokens,
          endpoint,
          system: extractSystem,
          prompt_version: extractPromptVersionOf(extractCfg),
        });
  const extractor =
    realAdapter && extractModel !== undefined
      ? createCachedExtractor({
          cache: createFsCandidateCache({
            fs: host.fs,
            dir: `${D}/cache/extract`,
            guard,
            newNonce: env.newNonce,
          }),
          // 读侧:目的地每次现取(与发送前审批同口径);不可解析 -> 绕过缓存,交给管线按审批拒绝
          keyOf: (chunk) => extractKeyAt(chunk, a.resolveDestination().endpoint),
          // 写侧:只认这次请求实际签发的目的地(管线结果带出),缺失 -> 不写;响应等待期间 env 改投不会让条目落到别处的键下
          writeKeyOf: (chunk, sentTo) =>
            sentTo === undefined ? null : extractKeyAt(chunk, sentTo.endpoint),
          makeInner: makeExtractor,
          ...(provenance !== undefined
            ? {
                hitHasProvenance: (chunk: Chunk, cands: readonly Candidate[]) =>
                  provenance.hasCandidates(chunk, cands),
              }
            : {}),
        })
      : makeExtractor();
  const judge = createModelSupportJudge({
    pipeline: model,
    buildId,
    categories: a.categories,
    maxOutputTokens: VERIFY_OUTPUT_CAP,
    prompt: judgePromptOf(declaresSubject(cfg.sources)),
    ...(provenance !== undefined ? { provenance } : {}),
  });
  const auth = createAuthenticator();
  const alloc = {
    fs: host.fs,
    stateDir: `${D}/state`,
    lock: { ...lockEnv, clock: host.clock },
    newNonce: env.newNonce,
  };
  // 真路径:`curate` 零出站(§19.12 ①)——整理器是不发任何请求的空序实现(Renderer 回落确定性默认序),不构造模型整理器
  const noCurate: Curator & { denied: DenyLayer[] } = { denied: [], order: async () => [] };
  const curator =
    real !== undefined
      ? noCurate
      : createModelCurator({
          pipeline: model,
          buildId,
          categories: a.categories,
          maxOutputTokens: cfg.model.params.max_output_tokens,
        });
  // 存放后端(KW6 6a4):local = 既有本机分配器与发布者;远端 = 远端分配器、远端发布者与镜像同步钩子(上一版读镜像)
  // MUTATION-ANCHOR: M-WIRE-BUILD-REMOTE(远端配置也装配本机发布者 -> ssh 配置的构建发到本机存放目录)
  const remote = cfg.storage.backend === 'local' ? null : remoteBuildOf(cfg, host, env, budget);
  const deps: PipelineDeps = {
    cfg,
    fs: host.fs,
    clock: host.clock,
    buildId,
    budget,
    source: real?.source ?? sourceReaderOf(host, false),
    generations: remote?.generations ?? createGenerationAllocator(alloc),
    revisions: remote?.revisions ?? createRevisionAllocator(alloc),
    publisher: remote?.publisher ?? createPublisher({ ...env, fs: host.fs, root: S, budget }),
    previous: localReaderOf(cfg, host),
    ...(remote !== null ? { remote: remote.remote } : {}),
    extractor,
    verifier: createEvidenceVerifier({ cfg, judge, auth, scanner: createScanner(cfg.egress.scan) }),
    merger: createMerger({ verify: (r) => auth.verify(r) }),
    curator,
    denials: {
      extract: () => extractor.stats.denied,
      verify: () => judge.denied,
      curate: () => curator.denied,
    },
    lock: lockEnv,
  };
  return {
    deps,
    budget,
    // 偏差报告取 cache_hits:未装缓存(fake / claude-cli)= null
    cacheStats: () => ('cacheStats' in extractor ? (extractor.cacheStats as CacheStats) : null),
    close: () => remote?.close(),
  };
}
