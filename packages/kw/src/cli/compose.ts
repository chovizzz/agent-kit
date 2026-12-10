/**
 * 组合根(§14.2):唯一允许 new 具体实现、创建签发端、读环境的层。
 * 夹具 + fake 的内置审批只在这里产生,且要求 `corpus: fixture` 与 `adapter: fake` 同时成立。
 */
import { FakeModelAdapter, parseFakeScript } from '../adapters/fake.js';
import type { FakeScript } from '../adapters/fake.js';
import { assertBuildApproval, createApprovalGate } from '../approval/gate.js';
import { createBudgetGate } from '../budget/gate.js';
import type { BudgetGate } from '../budget/gate.js';
import { createFileLedger } from '../budget/ledger.js';
import type { Approval, ValidatedConfig } from '../config/types.js';
import { openUnderRoot } from '../config/validate.js';
import { createEvidenceVerifier } from '../evidence/verifier.js';
import { createAuthenticator } from '../evidence/auth.js';
import { judgeFromScript, parseJudgeScript } from '../evidence/judge.js';
import { createMerger } from '../merge/merger.js';
import { createModelCurator } from '../model/curate.js';
import { createModelCandidateSource } from '../model/extract.js';
import { createModelSupportJudge, VERIFY_OUTPUT_CAP } from '../model/judge.js';
import { createModelPipeline } from '../model/pipeline.js';
import { createGenerationAllocator } from '../alloc/generation.js';
import { createRevisionAllocator } from '../alloc/revision.js';
import { PathGuard } from '../paths/guard.js';
import { createPublisher } from '../publish/publisher.js';
import { createReleaseReader } from '../publish/reader.js';
import type { Timer } from '../publish/types.js';
import { KwError } from '../ports/errors.js';
import type { FsPort } from '../ports/fs.js';
import type { ApprovalGate, Destination, ModelAdapter, ModelPurpose } from '../ports/model.js';
import type { SupportJudge } from '../ports/types.js';
import type { PipelineDeps } from '../pipeline/pipeline.js';
import { createScanner } from '../scan/scanner.js';
import { createSourceReader } from '../source/reader.js';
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

export type Approved = {
  gate: ApprovalGate;
  adapter: ModelAdapter;
  dest: Destination;
  categories: string[];
};

/**
 * 构建前一次核对(§6.3 边界 (a))之后才构造适配器:适配器 / 后端不可用、审批缺失或目的地不符 -> 抛错,工厂**未被调用**(T7.11a)。
 */
export async function approveAndConstruct(cfg: ValidatedConfig, host: CliHost): Promise<Approved> {
  if (cfg.model.adapter !== 'fake')
    throw new KwError('E_ADAPTER_UNAVAILABLE', { adapter: cfg.model.adapter });
  if (cfg.storage.backend !== 'local')
    throw new KwError('E_BACKEND_UNAVAILABLE', { backend: cfg.storage.backend });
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
  const adapter = make({
    cfg,
    verifier: gate,
    script,
    sleep: (ms, signal) => abortableSleep(host.scheduler, ms, signal),
    ...(judge ? { judge } : {}),
  });
  return { gate, adapter, dest, categories };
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

/** 装配一次构建的全部依赖(只在组合根 new 具体实现;签发端只交给 Verifier,Merger 只拿 verify)。 */
export function wirePipeline(
  cfg: ValidatedConfig,
  host: CliHost,
  a: Approved,
  buildId: string,
): { deps: PipelineDeps; budget: BudgetGate } {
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
  });
  const model = createModelPipeline({
    budget,
    approvals: a.gate,
    adapter: a.adapter,
    clock: host.clock,
    scheduler: host.scheduler,
    resolveDestination: () => a.dest,
    timeoutMs: cfg.model.timeout_ms,
    maxAttempts: cfg.model.retry.max_attempts,
  });
  const categoryOf = (file: string): string =>
    cfg.sources.find((s) => s.id === file.split('/')[0])?.category ?? '';
  const extractor = createModelCandidateSource({
    pipeline: model,
    buildId,
    categoryOf,
    maxOutputTokens: cfg.model.params.max_output_tokens,
  });
  const judge = createModelSupportJudge({
    pipeline: model,
    buildId,
    categories: a.categories,
    maxOutputTokens: VERIFY_OUTPUT_CAP,
  });
  const auth = createAuthenticator();
  const alloc = {
    fs: host.fs,
    stateDir: `${D}/state`,
    lock: { ...lockEnv, clock: host.clock },
    newNonce: env.newNonce,
  };
  const curator = createModelCurator({
    pipeline: model,
    buildId,
    categories: a.categories,
    maxOutputTokens: cfg.model.params.max_output_tokens,
  });
  const deps: PipelineDeps = {
    cfg,
    fs: host.fs,
    clock: host.clock,
    buildId,
    budget,
    source: sourceReaderOf(host, false),
    generations: createGenerationAllocator(alloc),
    revisions: createRevisionAllocator(alloc),
    publisher: createPublisher({ ...env, fs: host.fs, root: S, budget }),
    previous: createReleaseReader({
      fs: host.fs,
      root: S,
      clock: host.clock,
      host: env.host,
      pid: env.pid,
      newNonce: env.newNonce,
      timer: timerOf(host),
    }),
    extractor,
    verifier: createEvidenceVerifier({ cfg, judge, auth, scanner: createScanner(cfg.egress.scan) }),
    merger: createMerger(auth),
    curator,
    denials: {
      extract: () => extractor.stats.denied,
      verify: () => judge.denied,
      curate: () => curator.denied,
    },
    lock: lockEnv,
  };
  return { deps, budget };
}
