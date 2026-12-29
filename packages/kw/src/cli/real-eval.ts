/**
 * `kw eval` 的真语料装配(CONTRACT §25)。**生产入口不可达**:`cli/main.ts` 的 real 分支仍传 `realEvalUnreachable`,`cli/real-gate.ts` 对 eval
 * 仍走恒拒额度端口;本文件在 `src/` 内零导入者(依赖闸钉住)。换线是单独一次提交。
 *
 * 固定顺序(任一步失败 = 零登记、零预留、零请求):
 *   通过物 -> 判分口径 v2 -> 批准绑定的发布版 id -> 存放后端 -> 配置身份 -> 报告路径 -> 被测发布版(信任锚摘要 = 批准的摘要)-> 封存快照 -> 来源口径 -> 计划重算 -> 登记根 / 工具提交 ->
 *   适配器装配(审批只含 `answer`,端点钉死)-> 答题账本(同 run_id / 别的身份即拒)-> 认领 run_id -> 登记 -> 每笔(登记守卫 -> 来源 -> 扫描 -> 审批 -> 预留 -> 请求 -> 结算)->
 *   对账与同模型证明 -> 报告 -> 终态登记。
 * 两臂要的原文与判分引用的字节只来自**被测发布版对应的封存快照**(经摘要核对读一次),不读工作树、不读语料根。
 */
import { createAnswerGate } from '../budget/answer-gate.js';
import { createFileAnswerLedger, proveSameModel } from '../budget/answer-ledger.js';
import type { AnswerLedgerPort } from '../budget/answer-ledger.js';
import { prepareAnswerLedgerDir } from '../budget/answer-ledger-path.js';
import { identSha256 } from '../budget/answer-row.js';
import type { AnswerIdent } from '../budget/answer-row.js';
import {
  createAnswerBudgetShim,
  createCallObserver,
  reconcileObservations,
} from '../budget/answer-shim.js';
import { createFileLedger } from '../budget/ledger.js';
import type { ValidatedConfig } from '../config/types.js';
import { ANSWER_PROMPT_VERSION } from '../eval/answer-prompt.js';
import { createModelControlArm, createModelWikiArm } from '../eval/arms-model.js';
import { deepFreeze, scoringVersionOf } from '../eval/freeze.js';
import type { Frozen } from '../eval/freeze.js';
import { runEvaluation } from '../eval/harness.js';
import { alwaysPresent, rawCitations, releaseFactOracle, wikiCitations } from '../eval/judge.js';
import { mkdirs } from '../fs/util.js';
import { createAnswerSender } from '../model/answer-send.js';
import { extractPromptCfgOf } from '../model/extract.js';
import { createModelPipeline } from '../model/pipeline.js';
import { openRebuildSnapshot } from '../pipeline/pipeline.js';
import { KwError } from '../ports/errors.js';
import { FsExistsError } from '../ports/fs.js';
import type { DenyLayer } from '../ports/model.js';
import type { SealedSnapshot } from '../ports/snapshot.js';
import type { Anchor, ReleaseHandle } from '../publish/types.js';
import {
  approvedReleaseOf,
  assertApprovedReleaseId,
  assertApprovedReleaseSha,
} from '../realcorpus/budget.js';
import { isRealCorpusPass } from '../realcorpus/gate.js';
import type { RealCorpusPass } from '../realcorpus/gate.js';
import { registryRootPinned } from '../realcorpus/records.js';
import { canonicalJson, decodeStrict } from '../util/hash.js';
import {
  attemptGuardOf,
  buildRegistryOf,
  evalStartInputOf,
  invalidRegistryFlagOf,
  toolCommitShaOf,
} from './attempt-wire.js';
import type { RealWire } from './attempt-wire.js';
import { assertBackendOpen, assertRealCorpusOpen } from './backends.js';
import { approveForRegisteredEval, guardOf, localReaderOf, storeEnv } from './compose.js';
import type { Approved } from './compose.js';
import { sealedCurrencyGuardOf } from './currency-approval.js';
import { evalSettledOf, runEvalAttempt } from './eval-attempt.js';
import type { EvalSettled } from './eval-attempt.js';
import { assertReportPath, commitReport } from './eval-run.js';
import type { EvalArgs } from './eval-run.js';
import type { CliHost } from './host.js';
import {
  evalProvenanceOf,
  outboundNoEntropyScannerOf,
  outboundPathScannerOf,
  outboundScannerOf,
  sealedFsOf,
} from './real-build.js';
import { assertEvalPlanApproved } from './real-eval-budget.js';

export { realEvalPortsOf } from './real-eval-budget.js';

/** 真评测的运行输入:登记旗标(形状已由入口核过)、被测发布版、登记根核验器。 */
export type RealEvalRun = {
  readonly flags: { readonly run_id: string; readonly registry_root: string };
  /** 被测发布版 id:必须显式给出,不取「当前」。 */
  readonly release_id: string;
  readonly verifyRoot: (root: string) => Promise<void>;
  readonly signal?: AbortSignal;
};

const gateFail = (reason: string): KwError => new KwError('E_REAL_CORPUS_GATE', { reason });
type Arm = 'wiki' | 'control';

/** 配置与通过物的绑定(适配器 / 协议 / 模型 / 账户 / 端点另由 `approveForRegisteredEval` 核)。 */
function assertEvalIdentity(
  cfg: ValidatedConfig,
  a: Pick<EvalArgs, 'evalMaxTokens'>,
  pass: RealCorpusPass,
): void {
  const only = cfg.sources[0];
  // MUTATION-ANCHOR: M-EVALREAL-IDENTITY(不核 -> 过闸后换来源 / 换确认额度仍装配)
  if (
    cfg.project.corpus !== 'real' ||
    cfg.sources.length !== 1 ||
    only === undefined ||
    canonicalJson(only) !== canonicalJson(pass.corpus.source) ||
    pass.budget.kind !== 'eval' ||
    pass.budget.cap_tokens !== a.evalMaxTokens
  )
    throw gateFail('eval_identity');
}

type Tested = { readonly anchor: Anchor; readonly snapshot_id: string };
/** 被测发布版:句柄报的 id、信任锚与快照 id 必须齐全且互相对应。 */
function testedOf(h: ReleaseHandle, release_id: string): Tested {
  const anchor = h.anchor;
  const snapshot_id = h.snapshot_id;
  // MUTATION-ANCHOR: M-EVALREAL-RELEASE-BOUND(不核 -> 句柄换成别的版本 / 发布版与快照对不上仍被评测)
  if (
    h.release_id !== release_id ||
    anchor === undefined ||
    anchor.release_id !== release_id ||
    snapshot_id === undefined ||
    !release_id.startsWith(`${snapshot_id}.r`)
  )
    throw gateFail('release');
  return { anchor, snapshot_id };
}

/** 评测语料:键为锁内相对路径的文本(对照臂),与键为 `<源 id>/<路径>` 的字节(判分引用)。 */
type SealedCorpus = {
  readonly text: ReadonlyMap<string, string>;
  readonly bytes: ReadonlyMap<string, Uint8Array>;
};

/** 封存快照必须属于被测发布版、恰为这一个来源,且文件集合与已验证的语料锁精确相等;全部字节经摘要核对读一次。 */
async function sealedCorpusOf(
  snap: SealedSnapshot,
  h: ReleaseHandle,
  t: Tested,
  cfg: ValidatedConfig,
  pass: RealCorpusPass,
): Promise<SealedCorpus> {
  const m = snap.manifest;
  const src = pass.corpus.source;
  const only = m.sources[0];
  const want = new Map(
    pass.corpus.lock.files.map((f): [string, string] => [`${src.id}/${f.path}`, f.sha256]),
  );
  // MUTATION-ANCHOR: M-EVALREAL-SNAPSHOT-EXACT(不核 -> 发布版由另一份语料构建,却拿本次锁的题集去评)
  const exact =
    m.corpus === 'real' &&
    m.project === cfg.project.name &&
    m.generation === t.anchor.generation &&
    m.created_at === h.snapshot_created_at &&
    m.sources.length === 1 &&
    only?.id === src.id &&
    only.category === src.category &&
    m.rejected.length === 0 &&
    m.skipped.length === 0 &&
    m.files.length === want.size &&
    m.files.every((f) => want.get(f.path) === f.frozen_sha256);
  if (!exact) throw gateFail('snapshot_mismatch');
  const text = new Map<string, string>();
  const bytes = new Map<string, Uint8Array>();
  for (const path of want.keys()) {
    // MUTATION-ANCHOR: M-EVALREAL-SEALED-TEXT(改取通过物 / 语料根的字节 -> 原文不再来自被测发布版的快照)
    const b = await snap.readVerified(path);
    bytes.set(path, b);
    text.set(path.slice(src.id.length + 1), decodeStrict(b));
  }
  return { text, bytes };
}

/** 登记之前核答题账本:同一 run_id 已有预留(登记库换了根也认得出)或账本属于别的调用身份 -> 拒。 */
async function assertLedgerUsable(
  ledger: AnswerLedgerPort,
  run_id: string,
  ident: string,
): Promise<void> {
  const rows = await ledger.withLock((tx) =>
    Promise.resolve([...tx.replay().res.values()].map((r) => r.reserve)),
  );
  // MUTATION-ANCHOR: M-EVALREAL-LEDGER-RUN-REUSED(去掉 -> 换一个登记根就能用旧 run_id 重跑,预留键与上次相撞)
  if (rows.some((r) => r.run_id === run_id))
    throw new KwError('E_REGISTRY', { reason: 'run_id_reused' });
  if (rows.some((r) => r.ident_sha256 !== ident))
    throw new KwError('E_LEDGER_CONFLICT', { reason: 'ident_mismatch' });
}

/**
 * 原子认领 run_id(登记之前,按 数据目录 × 额度身份):账本核对与第一笔预留之间没有锁,两次调用可能都通过核对并在不同登记根各自登记。
 * 认领只增不删:之后登记失败,这个 run_id 也不能再用(换一个即可)。
 */
async function claimRunId(host: CliHost, cfg: ValidatedConfig, key: string): Promise<void> {
  const dir = `${cfg.paths.data_dir}/eval/answer-runs`;
  await guardOf(cfg, host).createPrivateDir(dir);
  try {
    // MUTATION-ANCHOR: M-EVALREAL-RUN-CLAIM(不认领 / 已存在当成功 -> 交错的两次调用都登记,后到的从未撞键的题起照样发请求)
    await host.fs.mkdir(`${dir}/${key}`, 0o700);
  } catch (e) {
    if (e instanceof FsExistsError) throw new KwError('E_REGISTRY', { reason: 'run_id_reused' });
    throw e;
  }
  // MUTATION-ANCHOR: M-EVALREAL-CLAIM-SYNC(去掉 -> 登记之后、首笔预留之前掉电,认领消失,换登记根可重用同一 run_id)
  await host.fs.fsyncDir(dir);
  await host.fs.fsyncDir(dir.slice(0, dir.lastIndexOf('/')));
}

type Summary = {
  readonly settled: EvalSettled;
  readonly run_charged: number;
  readonly failures: number;
  readonly cleaned: boolean;
};

/** 真评测一次 attempt:返回退出码(通过 0;不通过 5)。 */
export async function cmdEvalReal(
  hostIn: CliHost,
  cfgIn: ValidatedConfig,
  argsIn: EvalArgs,
  pass: RealCorpusPass,
  runIn: RealEvalRun,
  emit: (fields: Record<string, unknown>) => void,
): Promise<number> {
  // MUTATION-ANCHOR: M-EVALREAL-PASS-BRAND(去掉 -> 自造的通过物 / build 的通过物也能装配评测)
  if (!isRealCorpusPass(pass) || pass.kind !== 'eval' || pass.frozen === undefined)
    throw gateFail('pass');
  const frozen: Frozen = pass.frozen;
  const scoring = scoringVersionOf(frozen.lock.scoring_sha256);
  // MUTATION-ANCHOR: M-EVALREAL-SCORING-V2(放行口径 v1 -> 真语料题集按旧口径判分)
  if (scoring !== 2) throw new KwError('E_EVAL_FREEZE', { reason: 'scoring_version' });
  // 首个 await 之前取一次副本:之后调用方改写配置 / 旗标不生效;题集四文件只用通过物里的冻结物,不按 args 的路径重读
  const cfg: ValidatedConfig = deepFreeze(structuredClone(cfgIn));
  const out = argsIn.out;
  const evalMaxTokens = argsIn.evalMaxTokens;
  const { run_id, registry_root } = runIn.flags;
  const { release_id, verifyRoot, signal } = runIn;
  const badFlag = invalidRegistryFlagOf(run_id, registry_root);
  if (badFlag !== null)
    throw new KwError('E_REFUSED', { reason: 'eval_args_invalid', flag: badFlag });
  // MUTATION-ANCHOR: M-EVALREAL-RELEASE-EXPLICIT(不核 -> 缺 id 时读取端改取「当前」版本)
  if (typeof release_id !== 'string' || release_id === '') throw gateFail('release');
  // 批准绑定的发布版(§26 第 1 条):id 在打开之前比(打开会写租约),摘要在打开之后、读快照与登记之前比
  const approvedRelease = approvedReleaseOf(pass.budget);
  assertApprovedReleaseId(approvedRelease, release_id);
  if (cfg.storage.backend !== 'local') {
    assertBackendOpen(cfg.storage.backend);
    assertRealCorpusOpen(cfg.storage.backend);
  }
  assertEvalIdentity(cfg, { evalMaxTokens }, pass);
  // 全部文件 I/O 经封存覆盖层:语料根之下只读且由已验证的副本回答,写不进语料根
  const host: CliHost = { ...hostIn, fs: sealedFsOf(hostIn.fs, pass) };
  const guard = guardOf(cfg, host);
  const D = cfg.paths.data_dir;
  const roots = [pass.corpus.source.root];
  await assertReportPath(host, guard, out, roots, [D, cfg.storage.local.root, registry_root]);

  const release = await localReaderOf(cfg, host).open({ release_id });
  try {
    const tested = testedOf(release, release_id);
    assertApprovedReleaseSha(approvedRelease, tested.anchor.release_sha256);
    const snap = await openRebuildSnapshot(cfg, host.fs, tested.snapshot_id);
    const corpus = await sealedCorpusOf(snap, release, tested, cfg, pass);
    // MUTATION-ANCHOR: M-EVALREAL-CURRENCY(不核 / 改核当前配置 -> 被测发布版的 stated 口径不受验收记录约束)
    sealedCurrencyGuardOf(pass)(snap.manifest);
    await assertEvalPlanApproved({ fs: host.fs, clock: host.clock }, cfg, pass);
    if (!registryRootPinned(pass.registry_root_sha256, registry_root, 'optional'))
      throw gateFail('registry_root');
    const tool_commit_sha = toolCommitShaOf(host.env);
    const approved = approveForRegisteredEval(cfg, host, pass);

    const ident: AnswerIdent = {
      adapter: approved.dest.adapter,
      model: frozen.lock.arms.model_id,
      wire_version: pass.judge.wire_version,
      endpoint_origin_sha256: pass.judge.endpoint_origin_sha256,
    };
    const { main, answer } = await ledgersOf(cfg, host, pass, roots);
    await assertLedgerUsable(answer, run_id, identSha256(ident));
    await claimRunId(host, cfg, `${pass.budget.quota_id}.${run_id}`);

    const s = await runEvalAttempt<Summary>({
      registry: buildRegistryOf({ fs: host.fs, uid: host.uid, root: registry_root, verifyRoot }),
      start: evalStartInputOf({
        run_id,
        model: ident.model,
        adapter: ident.adapter,
        protocol: pass.protocol ?? 'default',
        wire_version: ident.wire_version,
        endpoint_origin_sha256: ident.endpoint_origin_sha256,
        answer_prompt_version: ANSWER_PROMPT_VERSION,
        started_at: host.clock.now().toISOString(),
        quota_id: pass.budget.quota_id,
        plan_sha256: pass.budget.plan_sha256,
        confirmation_sha256: pass.budget.confirmation_sha256,
        corpus_commit_sha: pass.grant.commit_sha,
        corpus_lock_sha256: pass.corpus.lockSha256,
        eval_lock_sha256: frozen.lock_sha256,
        release_sha256: tested.anchor.release_sha256,
        tool_commit_sha,
      }),
      now: () => host.clock.now(),
      warn: (line) => host.stderr(line),
      ...(signal !== undefined ? { signal } : {}),
      wire: (attempt) => {
        const gate = createAnswerGate({
          main,
          answer,
          clock: host.clock,
          budget: cfg.model.budget,
          evalMaxTokens: pass.budget.cap_tokens,
          ident,
          timeoutMs: cfg.model.timeout_ms,
          // MUTATION-ANCHOR: M-EVALREAL-CAP-QUOTA(缺省按 run 计 -> 同一份确认额度每个 run 各得一份)
          capScope: 'quota',
          maxConcurrency: cfg.model.budget.max_concurrency,
        });
        const denied: DenyLayer[] = [];
        // 报告里的用量与登记的是同一次读取;没读到(运行抛错)才在收尾时再读一次
        let charged: number | undefined;
        return {
          run: async () => {
            const failures: Array<{ arm: string; id: string; why: string }> = [];
            const { senderOf, observer } = answeringOf({
              cfg,
              host,
              pass,
              approved,
              gate,
              corpus: corpus.text,
              wire: { attempt, run_id },
              denied,
              signal,
            });
            const hooks = {
              onFailure: (f: { arm: string; id: string; why: string }) => void failures.push(f),
            };
            const { model_id, budget } = frozen.lock.arms;
            const evaluation = await runEvaluation(frozen, {
              wiki: {
                arm: createModelWikiArm({
                  model_id,
                  budget,
                  view: release,
                  sender: senderOf('wiki'),
                  hooks,
                }),
                judge: {
                  citations: wikiCitations((f) => Promise.resolve(corpus.bytes.get(f) ?? null)),
                  facts: releaseFactOracle(release),
                },
              },
              control: {
                arm: createModelControlArm({
                  model_id,
                  budget,
                  corpus: corpus.text,
                  sender: senderOf('control'),
                  hooks,
                }),
                judge: { citations: rawCitations(corpus.text), facts: alwaysPresent },
              },
            });
            const st = await answer.withLock((tx) => Promise.resolve(tx.replay()));
            reconcileObservations(
              [...st.res.values()].map((r) => r.reserve),
              run_id,
              observer,
            );
            const proof = proveSameModel(st, {
              run_id,
              expected_ident_sha256: identSha256(ident),
              observed: observer.observation(),
            });
            const usage = await gate.usage(run_id);
            charged = usage.run_charged;
            // 中止的截止点:报告开始提交之前。之后到达的信号不改终态与退出码(请求已全部结束,报告与登记保持同一结论)
            const settled = evalSettledOf({
              aborted: signal?.aborted === true,
              denied,
              verdict: evaluation.verdict,
              identity_proof: proof.identity_proof,
            });
            const cleaned = await commitReport(host, out, {
              kw_eval_report: 1,
              run_id,
              lock_sha256: frozen.lock_sha256,
              prompt_version: ANSWER_PROMPT_VERSION,
              scope: 'single_attempt_not_k3',
              identity_source: 'real',
              release_id,
              release_sha256: tested.anchor.release_sha256,
              snapshot_id: tested.snapshot_id,
              scoring_version: scoring,
              plan_sha256: pass.budget.plan_sha256,
              quota_id: pass.budget.quota_id,
              terminal: settled.terminal,
              identity_proof: proof.identity_proof,
              ledger_rows: proof.rows,
              verdict: {
                ...evaluation.verdict,
                passed: settled.outcome.passed,
                identity_blocked: proof.identity_proof !== 'ok',
              },
              sample_size: evaluation.sample_size,
              wiki: evaluation.wiki,
              control: evaluation.control,
              comparison: evaluation.comparison,
              model_failures: failures,
              usage: {
                run_charged: usage.run_charged,
                day_charged_combined: usage.day_charged_combined,
                run_max: usage.run_max,
                daily_max: usage.daily_max,
              },
            });
            return {
              settled,
              run_charged: usage.run_charged,
              failures: failures.length,
              cleaned,
            };
          },
          denied: () => denied,
          charged: async () => charged ?? (await gate.usage(run_id)).run_charged,
        };
      },
    });
    const { passed, identity_proof } = s.settled.outcome;
    emit({
      report_file: out,
      run_id,
      release_id,
      snapshot_id: tested.snapshot_id,
      scoring_version: scoring,
      terminal: s.settled.terminal,
      passed,
      identity_proof,
      identity_source: 'real',
      run_charged: s.run_charged,
      model_failures: s.failures,
      ...(s.cleaned ? {} : { tmp_cleanup: 'failed' }),
    });
    return passed ? 0 : 5;
  } finally {
    await release.close();
  }
}

/** 两本账本:主账本只读重放(合并核当日额度),答题账本按确认推出的额度身份分文件。目录在此建好(登记之前)。 */
async function ledgersOf(
  cfg: ValidatedConfig,
  host: CliHost,
  pass: RealCorpusPass,
  corpusRoots: readonly string[],
): Promise<{ main: ReturnType<typeof createFileLedger>; answer: AnswerLedgerPort }> {
  const D = cfg.paths.data_dir;
  const guard = guardOf(cfg, host);
  const e = storeEnv(host);
  const lock = {
    host: e.host,
    pid: e.pid,
    isPidAlive: e.isPidAlive,
    sleep: e.sleep,
    newNonce: e.newNonce,
  };
  const checkLeaf = (p: string): Promise<void> => guard.checkLeaf(p);
  await guard.createPrivateDir(D);
  await mkdirs(host.fs, `${D}/ledger`);
  await guard.createPrivateDir(`${D}/eval`);
  const dir = await prepareAnswerLedgerDir({ guard, fs: host.fs, dataDir: D, corpusRoots });
  const io = { fs: host.fs, clock: host.clock, lock, checkLeaf };
  return {
    main: createFileLedger({ ...io, dir: `${D}/ledger` }),
    answer: createFileAnswerLedger({ ...io, dir, quotaId: pass.budget.quota_id }),
  };
}

/** 两臂的发送端口:每笔先核登记与中止信号,再过来源标签、出站扫描、审批与答题额度。 */
function answeringOf(d: {
  cfg: ValidatedConfig;
  host: CliHost;
  pass: RealCorpusPass;
  approved: Approved;
  gate: ReturnType<typeof createAnswerGate>;
  corpus: ReadonlyMap<string, string>;
  wire: RealWire;
  /** 被拒过的层(装配方据它定终态)。 */
  denied: DenyLayer[];
  signal: AbortSignal | undefined;
}): {
  senderOf: (arm: Arm) => ReturnType<typeof createAnswerSender>;
  observer: ReturnType<typeof createCallObserver>;
} {
  const { cfg, host, pass, approved, gate } = d;
  const runId = d.wire.run_id;
  const claimVoucher: typeof gate.claimVoucher = (v, x) =>
    // 登记守卫在预留之前核信号;预留可能等锁,所以发送前最后一步(认领凭证)再核一次。不认领 = 不发送,该笔按预留全额结算
    // MUTATION-ANCHOR: M-EVALREAL-ABORT-CLAIM(去掉 -> 等待预留期间中止,请求仍发出)
    d.signal?.aborted === true ? 'mismatch' : gate.claimVoucher(v, x);
  approved.dispatch.bind({ claimVoucher, reportBypass: () => undefined }, runId);
  const provenance = evalProvenanceOf(pass, extractPromptCfgOf(cfg));
  const observer = createCallObserver();
  const registered = attemptGuardOf(d.wire);
  // 余额不足(402)之后两臂都不再发:后面的题在预留之前被拒(`denied{attempt}`);402 出现在最后一笔也记一次,终态恒为 failed
  let balanceOut = false;
  const facts = {
    protocol: cfg.model.protocol ?? '',
    model: pass.frozen?.lock.arms.model_id ?? '',
  };
  const senderOf = (arm: Arm): ReturnType<typeof createAnswerSender> => {
    const inner = createModelPipeline({
      // MUTATION-ANCHOR: M-EVALREAL-ATTEMPT-GUARD(不带登记守卫 / 不看中止信号 -> 中止后仍继续发送)
      attemptGuard: () => {
        if (d.signal?.aborted === true) throw new KwError('E_REGISTRY', { reason: 'attempt' });
        // MUTATION-ANCHOR: M-EVALREAL-BALANCE-STOP(去掉 -> 余额不足后剩下的题照样逐题发请求)
        if (balanceOut) throw new KwError('E_REGISTRY', { reason: 'attempt' });
        registered();
      },
      // 答题以外的用途没有预算端口可用:一律拒
      budget: {
        reserve: () => Promise.resolve({ kind: 'denied' as const, layer: 'ledger' as const }),
        settle: () => Promise.reject(new KwError('E_INTERNAL', { reason: 'eval_main_budget' })),
      },
      answerBudget: createAnswerBudgetShim({ gate, arm, observer }),
      approvals: approved.gate,
      adapter: approved.adapter,
      clock: host.clock,
      scheduler: host.scheduler,
      resolveDestination: approved.resolveDestination,
      timeoutMs: cfg.model.timeout_ms,
      maxAttempts: cfg.model.retry.max_attempts,
      // MUTATION-ANCHOR: M-EVALREAL-OUTBOUND(不带扫描器 -> 答题请求不经最终出站扫描)
      outbound: outboundScannerOf(pass),
      outboundPath: outboundPathScannerOf(pass),
      outboundNoEntropy: outboundNoEntropyScannerOf(pass),
      provenance: provenance.gate,
      wireFacts: () => facts,
    });
    const pipeline: typeof inner = {
      call: async (req, ctx) => {
        const r = await inner.call(req, ctx);
        if (r.kind === 'denied') d.denied.push(r.layer);
        if (r.kind === 'protocol_error' && r.code === 'http_402') {
          balanceOut = true;
          // MUTATION-ANCHOR: M-EVALREAL-BALANCE-TERMINAL(去掉 -> 402 落在最后一笔时登记成 completed,可能判过)
          d.denied.push('attempt');
        }
        return r;
      },
    };
    return createAnswerSender({
      arm,
      pipeline,
      provenance,
      runId,
      categories: approved.categories,
      maxOutputTokens: cfg.model.params.max_output_tokens,
      observer,
      ...(arm === 'control' ? { corpus: d.corpus } : {}),
    });
  };
  return { senderOf, observer };
}
