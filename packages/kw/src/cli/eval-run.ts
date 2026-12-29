/**
 * `kw eval`(CONTRACT §19.16 续三,S5.3b-3b)。组合根层:读输入、装配两臂 / 管线 / 答题账本、跑评测、写报告。
 *
 * **只许夹具 + fake / 回放适配器**:
 * - 非 real:任何会构造真传输的适配器在读任何 env、构造任何工厂之前拒(`E_REFUSED{eval_adapter_not_fake}`);本模块**不读任何环境变量**
 *   (配置路径只来自 `--config` 旗标,不回退 `KW_CONFIG`);
 * - real:`assembleRealEval` 过完整闸后**恒停**在 `E_REAL_BUDGET_UNCONFIRMED{port_not_wired}`(生产额度端口恒拒、凭据检查恒假),
 *   闸后回调 `realEvalUnreachable` 不构造任何东西、只抛错——real 路径没有任何可达的发送。
 * 判分在本地(`eval/scoring.ts`):本命令**不新增**发往端点的判分调用(`eval_judge` 桶恒空)。
 * 本命令单次运行只产出**一个 attempt 的报告**,不声称完成 k=3 登记(S5.2b)。
 */
import { createAnswerGate } from '../budget/answer-gate.js';
import { createFileAnswerLedger, proveSameModel } from '../budget/answer-ledger.js';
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
import { ANSWER_PROMPT_VERSION, ANSWER_TEMPLATES } from '../eval/answer-prompt.js';
import { assertAnswerModelMatchesLock, requireAnswerModel } from '../eval/answer-model.js';
import { createModelControlArm, createModelWikiArm } from '../eval/arms-model.js';
import { verifyFreeze } from '../eval/freeze.js';
import { runEvaluation } from '../eval/harness.js';
import { alwaysPresent, rawCitations, releaseFactOracle, wikiCitations } from '../eval/judge.js';
import { mkdirs, readSmallFile, writeNewFile } from '../fs/util.js';
import { extractPromptCfgOf, extractSystemOf } from '../model/extract.js';
import { JUDGE_SYSTEM } from '../model/judge.js';
import { createAnswerSender } from '../model/answer-send.js';
import { createModelPipeline } from '../model/pipeline.js';
import { createProvenance } from '../model/provenance.js';
import { overlaps } from '../paths/guard.js';
import type { PathGuard } from '../paths/guard.js';
import { KwError } from '../ports/errors.js';
import { FsExistsError, FsNotFoundError } from '../ports/fs.js';
import type { RealCorpusPass } from '../realcorpus/gate.js';
import { enumerateSource, openAuthorized } from '../source/whitelist.js';
import type { WlSource } from '../source/whitelist.js';
import { canonicalJson, sha256Hex, utf8 } from '../util/hash.js';
import type { Command } from './args.js';
import { approveForEval, guardOf, localReaderOf, storeEnv } from './compose.js';
import type { CliHost } from './host.js';

export type EvalArgs = {
  questions: string;
  evalLock: string;
  evalLockSha256: string;
  controlScript: string;
  out: string;
  evalMaxTokens: number;
};

const refuse = (reason: string, extra: Record<string, string> = {}): KwError =>
  new KwError('E_REFUSED', { reason, ...extra });

/** 必带旗标:缺 -> `E_REFUSED{eval_args_missing, flag}`(`kw eval` 与 `kw eval --estimate` 共用)。 */
export function evalFlagNeed(flag: string, v: string | undefined): string {
  if (v === undefined) throw refuse('eval_args_missing', { flag });
  return v;
}
/** 路径旗标:必须是绝对规范路径(无空段 / `.` / `..` / 结尾 `/`)。 */
export function evalFlagPath(flag: string, v: string | undefined): string {
  const p = evalFlagNeed(flag, v);
  if (
    !p.startsWith('/') ||
    p.endsWith('/') ||
    p
      .split('/')
      .slice(1)
      .some((s) => s === '' || s === '.' || s === '..')
  )
    throw new KwError('E_CONFIG', { path: flag, reason: 'path_not_canonical' });
  return p;
}

/**
 * 旗标校验(在读配置、读任何 env 之前):缺任何一个 -> `E_REFUSED{eval_args_missing, flag}`;路径必须是绝对规范路径;
 * `--eval-max-tokens` 必须是正安全整数。`--config` 也必须显式给(不回退到环境变量)。
 */
export function evalArgsOf(
  c: Extract<Command, { cmd: 'eval' }>,
  config: string | undefined,
): EvalArgs {
  const need = evalFlagNeed;
  const path = evalFlagPath;
  path('--config', config); // 缺 -> eval_args_missing;相对路径等 -> path_not_canonical(不回退 KW_CONFIG)
  const questions = path('--questions', c.questions);
  const evalLock = path('--eval-lock', c.evalLock);
  const evalLockSha256 = path('--eval-lock-sha256', c.evalLockSha256);
  const controlScript = path('--control-script', c.controlScript);
  const out = path('--out', c.out);
  const rawMax = need('--eval-max-tokens', c.evalMaxTokens);
  const evalMaxTokens = /^[1-9][0-9]{0,15}$/.test(rawMax) ? Number(rawMax) : 0;
  if (!Number.isSafeInteger(evalMaxTokens) || evalMaxTokens < 1)
    throw new KwError('E_CONFIG', { path: '--eval-max-tokens', reason: 'bad_value' });
  return { questions, evalLock, evalLockSha256, controlScript, out, evalMaxTokens };
}

/** real 分支过闸后的回调:生产接线下不可达;万一被调用也只抛错(不构造适配器 / 传输 / 管线,不读任何东西)。 */
// MUTATION-ANCHOR: M-S53B3B-EVAL-REAL-GATED(real eval 的闸后回调改为真装配 / 绕过闸直接装配 -> real 路径可达发送)
export function realEvalUnreachable(pass: RealCorpusPass): never {
  void pass;
  throw new KwError('E_INTERNAL', { reason: 'real_eval_unreachable' });
}

const IN_MAX = 1024 * 1024;
async function readInput(host: CliHost, path: string, flag: string): Promise<Uint8Array> {
  let b: Uint8Array | null;
  try {
    b = await readSmallFile(host.fs, path, IN_MAX);
  } catch {
    throw refuse('eval_input_unreadable', { flag });
  }
  if (b === null) throw refuse('eval_input_missing', { flag });
  return b;
}

type Corpus = {
  /** 锁的语料表键(相对夹具根)-> 文本。 */
  text: Map<string, string>;
  /** wiki 证据里的文件名(`<源 id>/<相对路径>`)-> 原始字节。 */
  bytes: Map<string, Uint8Array>;
};

/** 按构建同一套白名单枚举 / 打开授权源(逐文件一次读取),得到冻结语料文本与证据字节。 */
async function readCorpus(host: CliHost, cfg: ValidatedConfig): Promise<Corpus> {
  const text = new Map<string, string>();
  const bytes = new Map<string, Uint8Array>();
  const base = `${host.fixtureRoot}/`;
  const dec = new TextDecoder('utf-8', { fatal: true });
  for (const s of cfg.sources) {
    if (!s.allowed) continue;
    const wl: WlSource = {
      id: s.id,
      category: s.category,
      root: s.root,
      rootIdentity: s.rootIdentity,
      include: s.include,
      exclude: s.exclude,
      max_file_bytes: s.max_file_bytes,
    };
    const { candidates } = await enumerateSource(host.fs, wl);
    for (const rel of candidates) {
      const r = await openAuthorized(host.fs, wl, rel);
      const abs = `${s.root}/${rel.join('/')}`;
      if (r.kind !== 'ok' || !abs.startsWith(base))
        throw new KwError('E_EVAL_FREEZE', { reason: 'corpus_mismatch' });
      let t: string;
      try {
        t = dec.decode(r.bytes);
      } catch {
        throw new KwError('E_EVAL_FREEZE', { reason: 'corpus_mismatch' });
      }
      text.set(abs.slice(base.length), t);
      bytes.set(`${s.id}/${rel.join('/')}`, r.bytes);
    }
  }
  return { text, bytes };
}

/** 目标路径上有任何对象(不跟随链接)-> true;只有「不存在」算 false,其余错误原样抛。 */
async function existsAt(host: CliHost, p: string): Promise<boolean> {
  try {
    await host.fs.lstat(p);
    return true;
  } catch (e) {
    if (e instanceof FsNotFoundError) return false;
    throw e;
  }
}

/**
 * 报告路径的位置检查(夹具与真装配共用),先于任何写动作:与语料根重叠 / 工具仓库内 / git 树内 -> 拒;不得与本工具自己的状态目录
 * (数据目录 / 存储根,真装配另有登记根)重叠——最终提交会覆盖账本或发布物(字面与解析后各比一次);目标已存在也拒。
 */
export async function assertReportPath(
  host: CliHost,
  guard: PathGuard,
  out: string,
  corpusRoots: readonly string[],
  ownRoots: readonly string[],
): Promise<void> {
  const outReal = await guard.checkOutput(out);
  for (const root of corpusRoots)
    if (overlaps(out, root) || overlaps(outReal, await guard.resolveTarget(root)))
      throw new KwError('E_PATH_OVERLAP', { what: 'eval_report' });
  for (const own of ownRoots)
    if (overlaps(out, own) || overlaps(outReal, await guard.resolveTarget(own)))
      throw new KwError('E_PATH_OVERLAP', { what: 'eval_report_state' });

  // 目标已存在(文件 / 目录 / 链接)一律拒:最终改名会替换它,而它可能就是刚读过的配置 / 题集 / 锁 / 脚本(含大小写或链接别名)
  // MUTATION-ANCHOR: M-S53B3B-OUT-NO-CLOBBER(去掉 -> 报告覆盖评测输入或旧报告)
  if (await existsAt(host, out)) throw refuse('eval_out_exists');
}

/** 原子提交报告;返回临时文件是否已清掉(清理失败不影响提交结果)。 */
export async function commitReport(host: CliHost, out: string, report: object): Promise<boolean> {
  const tmp = `${out}.tmp-${host.proc.newNonce()}`;
  await writeNewFile(host.fs, tmp, utf8(canonicalJson(report) + '\n'));
  // 原子「不替换」提交:开头的存在检查只为早拒,运行期间才出现的目标(另一次并发运行)也不能被覆盖
  // MUTATION-ANCHOR: M-S53B3B-OUT-COMMIT-EXCL(改回 rename -> 后完成的运行静默替换先完成的报告)
  // 提交与清理分开:清理失败既不盖掉提交的错误,也不把已经发布的报告说成失败(只在输出里如实标出残留)
  const cleanup = (): Promise<boolean> =>
    host.fs.unlink(tmp).then(
      () => true,
      () => false,
    );
  try {
    await host.fs.link(tmp, out);
  } catch (e) {
    await cleanup();
    throw e instanceof FsExistsError ? refuse('eval_out_exists') : e;
  }
  return cleanup();
}

const FAKE_WIRE_VERSION = 'fake-replay-1';
const FAKE_ENDPOINT = 'none:';

/** `kw eval`(夹具 + fake / 回放):返回退出码(报告里 verdict 通过 0;不通过 5)。 */
export async function cmdEvalFake(
  host: CliHost,
  cfg: ValidatedConfig,
  a: EvalArgs,
  emit: (fields: Record<string, unknown>) => void,
): Promise<number> {
  // 第一步:适配器允许名单(`approveForEval` 内也有同一道拒绝)——先于读文件、读 env、构造工厂
  if (cfg.model.adapter !== 'fake' || cfg.project.corpus !== 'fixture')
    throw refuse('eval_adapter_not_fake');
  const answerModel = requireAnswerModel(cfg);
  const dec = new TextDecoder('utf-8', { fatal: true });
  const decode = (b: Uint8Array, flag: string): string => {
    try {
      return dec.decode(b);
    } catch {
      throw refuse('eval_input_unreadable', { flag });
    }
  };
  const lockBytes = await readInput(host, a.evalLock, '--eval-lock');
  const lockDigestFile = decode(
    await readInput(host, a.evalLockSha256, '--eval-lock-sha256'),
    '--eval-lock-sha256',
  );
  const questionsBytes = await readInput(host, a.questions, '--questions');
  const controlScriptBytes = await readInput(host, a.controlScript, '--control-script');
  const corpus = await readCorpus(host, cfg);
  const frozen = verifyFreeze({
    lockBytes,
    lockDigestFile,
    questionsBytes,
    corpus: corpus.text,
    controlScriptBytes,
  });
  assertAnswerModelMatchesLock(cfg, frozen.lock.arms.model_id);

  const approved = await approveForEval(cfg, host);
  const D = cfg.paths.data_dir;
  const guard = guardOf(cfg, host);
  const sysEnv = storeEnv(host);
  const lockEnv = {
    host: sysEnv.host,
    pid: sysEnv.pid,
    isPidAlive: sysEnv.isPidAlive,
    sleep: sysEnv.sleep,
    newNonce: sysEnv.newNonce,
  };
  await assertReportPath(
    host,
    guard,
    a.out,
    cfg.sources.map((x) => x.root),
    [cfg.paths.data_dir, cfg.storage.local.root],
  );

  await guard.createPrivateDir(D);
  await guard.createPrivateDir(cfg.storage.local.root);
  await mkdirs(host.fs, `${D}/ledger`);
  await guard.createPrivateDir(`${D}/eval`);
  const ledgerDir = await prepareAnswerLedgerDir({
    guard,
    fs: host.fs,
    dataDir: D,
    corpusRoots: cfg.sources.map((s) => s.root),
  });
  const stamp = host.clock.now().toISOString().replace(/\D/g, '').slice(0, 14);
  const runId = `e${stamp}-${host.proc.newNonce()}`;
  const ident: AnswerIdent = {
    adapter: 'fake',
    model: answerModel,
    wire_version: FAKE_WIRE_VERSION,
    endpoint_origin_sha256: sha256Hex(FAKE_ENDPOINT),
  };
  // 夹具额度身份 = 项目 + 模型身份(**不含**题集锁:重新冻结题集不得换出一本空账、让当日已用额度消失)。
  // 没有真 plan / grant;real 的额度身份属 S5.2c
  // MUTATION-ANCHOR: M-S53B3B-QUOTA-NOT-LOCK(按锁摘要派生 -> 换一份锁即重置当日答题额度)
  const quotaId = sha256Hex(`kw-eval-fixture\n${cfg.project.name}\n${identSha256(ident)}`);
  const mainLedger = createFileLedger({
    fs: host.fs,
    clock: host.clock,
    dir: `${D}/ledger`,
    lock: lockEnv,
    checkLeaf: (p) => guard.checkLeaf(p),
  });
  const answerLedger = createFileAnswerLedger({
    fs: host.fs,
    clock: host.clock,
    dir: ledgerDir,
    quotaId,
    lock: lockEnv,
    checkLeaf: (p) => guard.checkLeaf(p),
  });
  const gate = createAnswerGate({
    main: mainLedger,
    answer: answerLedger,
    clock: host.clock,
    budget: cfg.model.budget,
    evalMaxTokens: a.evalMaxTokens,
    ident,
    timeoutMs: cfg.model.timeout_ms,
  });
  // 适配器侧认领凭证的端口接到答题闸(旁路计数由闸自己记,这里的上报是空操作)
  approved.dispatch.bind({ claimVoucher: gate.claimVoucher, reportBypass: () => undefined }, runId);

  const provenance = createProvenance({
    grantSha256: sha256Hex('kw-eval-fixture-grant'),
    corpusSha256: frozen.lock_sha256,
    files: new Map(frozen.lock.corpus.map((e) => [e.path, e.sha256])),
    templates: {
      extract_system: extractSystemOf(extractPromptCfgOf(cfg)),
      verify_system: JUDGE_SYSTEM,
    },
    answer: {
      templates: ANSWER_TEMPLATES,
      questions: new Map(frozen.questions.map((q) => [q.id, q.question])),
    },
  });
  const observer = createCallObserver();
  const noMain = {
    reserve: () => Promise.resolve({ kind: 'denied' as const, layer: 'ledger' as const }),
    settle: () => Promise.reject(new KwError('E_INTERNAL', { reason: 'eval_main_budget' })),
  };
  const pipelineOf = (arm: 'wiki' | 'control') =>
    createModelPipeline({
      budget: noMain,
      answerBudget: createAnswerBudgetShim({ gate, arm, observer }),
      approvals: approved.gate,
      adapter: approved.adapter,
      clock: host.clock,
      scheduler: host.scheduler,
      resolveDestination: approved.resolveDestination,
      timeoutMs: cfg.model.timeout_ms,
      maxAttempts: cfg.model.retry.max_attempts,
      provenance: provenance.gate,
      wireFacts: () => ({ protocol: FAKE_WIRE_VERSION, model: answerModel }),
    });
  const senderOf = (arm: 'wiki' | 'control', withCorpus: boolean) =>
    createAnswerSender({
      arm,
      pipeline: pipelineOf(arm),
      provenance,
      runId,
      categories: approved.categories,
      maxOutputTokens: cfg.model.params.max_output_tokens,
      observer,
      ...(withCorpus ? { corpus: corpus.text } : {}),
    });

  // 远端后端下读的是镜像,打开版本前核来源记录(§20.4)
  const reader = localReaderOf(cfg, host);
  const release = await reader.open();
  const failures: Array<{ arm: string; id: string; why: string }> = [];
  const hooks = {
    onFailure: (f: { arm: string; id: string; why: string }) => void failures.push(f),
  };
  const { model_id, budget } = frozen.lock.arms;
  const snapshotBytes = (file: string): Promise<Uint8Array | null> =>
    Promise.resolve(corpus.bytes.get(file) ?? null);
  let evaluation;
  try {
    evaluation = await runEvaluation(frozen, {
      wiki: {
        arm: createModelWikiArm({
          model_id,
          budget,
          view: release,
          sender: senderOf('wiki', false),
          hooks,
        }),
        judge: { citations: wikiCitations(snapshotBytes), facts: releaseFactOracle(release) },
      },
      control: {
        arm: createModelControlArm({
          model_id,
          budget,
          corpus: corpus.text,
          sender: senderOf('control', true),
          hooks,
        }),
        judge: { citations: rawCitations(corpus.text), facts: alwaysPresent },
      },
    });
  } finally {
    await release.close();
  }

  // 同模型证明:读账本行(不读臂的自报)+ 独立观测;期望身份由冻结锁推导(与闸持有的 ident 是两条来源)
  const st = await answerLedger.withLock((tx) => Promise.resolve(tx.replay()));
  reconcileObservations(
    [...st.res.values()].map((r) => r.reserve),
    runId,
    observer,
  );
  const proof = proveSameModel(st, {
    run_id: runId,
    expected_ident_sha256: identSha256({
      adapter: 'fake',
      model: frozen.lock.arms.model_id,
      wire_version: FAKE_WIRE_VERSION,
      endpoint_origin_sha256: sha256Hex(FAKE_ENDPOINT),
    }),
    observed: observer.observation(),
  });
  const usage = await gate.usage(runId);
  const passed = evaluation.verdict.passed && proof.identity_proof === 'ok';
  const report = {
    kw_eval_report: 1,
    run_id: runId,
    lock_sha256: frozen.lock_sha256,
    prompt_version: ANSWER_PROMPT_VERSION,
    scope: 'single_attempt_not_k3',
    identity_source: 'fake',
    replay_script_sha256: approved.replayScriptSha256,
    identity_proof: proof.identity_proof,
    ledger_rows: proof.rows,
    verdict: { ...evaluation.verdict, passed, identity_blocked: proof.identity_proof !== 'ok' },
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
  };
  const cleaned = await commitReport(host, a.out, report);
  emit({
    report_file: a.out,
    run_id: runId,
    passed,
    identity_proof: proof.identity_proof,
    identity_source: 'fake',
    run_charged: usage.run_charged,
    model_failures: failures.length,
    ...(cleaned ? {} : { tmp_cleanup: 'failed' }),
  });
  return passed ? 0 : 5;
}
