/**
 * eval 估算闸 `assertRealEvalEstimateGate`(CONTRACT §19.22,S5.2b-2):`kw eval --estimate` 对 `corpus: real` 的前置。
 * = build 估算闸(`assertRealEstimateGate`:G1 两项纯配置检查 + `verifyRealCorpus` G2–G5 / G7 + 配置与语料锁的 G8 位置)
 * + 题集锁 v2 的**锁自身**核对 + 题集投影 + build 估算报告的受控只读核对。
 * 入参里没有 grant / 验收 / 预算 / 质量报告 / 控制脚本 / 凭据 / 端点的路径、摘要或端口:本函数类型层与运行时都拿不到它们;
 * 读取的外部文件恰好 4 个(eval 锁、锁摘要文件、题集、build 报告),另加配置与语料锁(沿用 build 估算闸)。
 * 题集经 `projectQuestionsForEstimate`:只留题数与最长问题字符数。
 * 返回品牌 `RealEvalEstimatePass`。
 */
import type { ValidatedConfig } from '../config/types.js';
import { verifyEvalLockForEstimate } from '../eval/freeze.js';
import type { FreezeLockV2 } from '../eval/freeze.js';
import { projectQuestionsForEstimate } from '../eval/estimate-input.js';
import type { QuestionProjection } from '../eval/estimate-input.js';
import { PathGuard } from '../paths/guard.js';
import { KwError } from '../ports/errors.js';
import type { FsPort } from '../ports/fs.js';
import { FsNotFoundError } from '../ports/fs.js';
import { decodeStrict } from '../util/hash.js';
import { verifyBuildReport } from './build-report-check.js';
import { assertRealEstimateGate } from './estimate-gate.js';
import type { RealEstimateGateInput, RealEstimatePass } from './estimate-gate.js';
import { estimateReportName } from './estimate-report.js';
import { readControlledOutsideRoot } from './locations.js';
import type { ControlRead } from './locations.js';
import type { BuildPlan } from './run-plan.js';

export type RealEvalEstimateGateInput = RealEstimateGateInput & {
  evalLock: string;
  evalLockDigest: string;
  questions: string;
  /** `--build-plan-sha256`(调用方已核形状;本函数仍核它与报告文件名 / 内容的一致)。 */
  buildPlanSha256: string;
};

declare const EVAL_EST_PASS: unique symbol;
export type RealEvalEstimatePass = {
  readonly [EVAL_EST_PASS]: true;
  readonly base: RealEstimatePass;
  readonly lock: Readonly<FreezeLockV2>;
  readonly lockSha256: string;
  readonly projection: QuestionProjection;
  readonly buildPlan: BuildPlan;
  readonly buildPlanSha256: string;
};
const issued = new WeakSet<object>();
export const isRealEvalEstimatePass = (x: unknown): x is RealEvalEstimatePass =>
  typeof x === 'object' && x !== null && issued.has(x);

const HEX64 = /^[0-9a-f]{64}$/;
const gate = (reason: string, part?: string): KwError =>
  new KwError('E_REAL_CORPUS_GATE', part === undefined ? { reason } : { reason, part });
const refuse = (reason: string): KwError => new KwError('E_REFUSED', { reason });
const REPORT_MAX = 1024 * 1024;
/** 题集锁三个输入的读取上限(与完整闸的 G8 同值)。 */
const EVAL_INPUT_MAX = 1024 * 1024;

function bytesOf(r: ControlRead | undefined, part: string): Uint8Array {
  if (r === undefined || !r.ok) throw gate('eval_input', `${part}_${r?.why ?? 'missing'}`);
  return r.bytes;
}

export async function assertRealEvalEstimateGate(
  i: RealEvalEstimateGateInput,
): Promise<RealEvalEstimatePass> {
  // 入口(第一个 await 之前)一次性快照
  const fs: FsPort = i.fs;
  const uid = i.uid;
  const toolRepoRoot = i.toolRepoRoot;
  const paths = { lock: i.evalLock, digest: i.evalLockDigest, questions: i.questions };
  const planSha = i.buildPlanSha256;
  // MUTATION-ANCHOR: M-EVALEST-BUILD-PLAN-REQUIRED(缺 / 形状错的 build 计划摘要仍放行 -> 不核 build 报告也能估算)
  if (typeof planSha !== 'string' || !HEX64.test(planSha)) throw refuse('build_plan_required');
  // 先过 build 估算闸:G1 / 语料 / G7 / 配置与语料锁的位置(其 role 碰撞检查先于任何读取)
  const base = await assertRealEstimateGate(i);
  const cfg: ValidatedConfig = base.cfg;
  const rc = cfg.egress.real_corpus;
  if (rc === undefined) throw new KwError('E_CORPUS_REAL_UNAVAILABLE');
  // 四个输入路径不得字面等于「估算永不读取」的四个受控记录(否则会被当题集 / 锁打开);只比字面,不探测那些文件
  // MUTATION-ANCHOR: M-EVALEST-INPUT-NOT-PROTECTED(去掉 -> 估算的输入路径指向 grant / 验收 / 预算 / 质量报告时被打开读取)
  const protectedPaths = [
    rc.owner_grant.path,
    rc.acceptance_record.path,
    rc.budget_confirmation.path,
    rc.judge_quality_report.path,
  ];
  for (const [role, p] of Object.entries(paths))
    if (protectedPaths.includes(p)) throw gate('control_in_root', `eval_${role}`);

  // ---- 题集锁三件:G8 受控读取(位置在语料根之外 + 打开后复核) ----
  const reads = await readControlledOutsideRoot(fs, base.corpus.source.root, [
    { role: 'eval_lock', path: paths.lock, maxBytes: EVAL_INPUT_MAX },
    { role: 'eval_lock_digest', path: paths.digest, maxBytes: EVAL_INPUT_MAX },
    { role: 'questions', path: paths.questions, maxBytes: EVAL_INPUT_MAX },
  ]);
  const lockBytes = bytesOf(reads.get('eval_lock'), 'lock');
  const digestBytes = bytesOf(reads.get('eval_lock_digest'), 'lock_digest');
  const questionsBytes = bytesOf(reads.get('questions'), 'questions');
  let digestFile: string;
  try {
    digestFile = decodeStrict(digestBytes);
  } catch {
    throw gate('eval_input', 'lock_digest_content');
  }
  const v = verifyEvalLockForEstimate({
    lockBytes,
    lockDigestFile: digestFile,
    corpusLockSha256: base.corpus.lockSha256,
  });
  const projection = projectQuestionsForEstimate(questionsBytes, v.lock);

  // ---- build 估算报告:位置守卫 + 受控只读 + 纯核对 ----
  const buildPlan = await readBuildReport(
    fs,
    uid,
    toolRepoRoot,
    cfg,
    base.corpus.source.root,
    planSha,
    base.corpus.lockSha256,
  );
  const pass = Object.freeze({
    base,
    lock: v.lock,
    lockSha256: v.lock_sha256,
    projection,
    buildPlan,
    buildPlanSha256: planSha,
  }) as unknown as RealEvalEstimatePass;
  issued.add(pass);
  return pass;
}

async function readBuildReport(
  fs: FsPort,
  uid: number,
  toolRepoRoot: string,
  cfg: ValidatedConfig,
  corpusRoot: string,
  planSha: string,
  corpusLockSha256: string,
): Promise<BuildPlan> {
  const guard = new PathGuard({
    fs,
    uid,
    toolRepoRoot,
    allowInsideGit: cfg.paths.allow_inside_git,
  });
  const dir = await guard.checkOutput(`${cfg.paths.data_dir}/eval`);
  const target = `${dir}/${estimateReportName('build', planSha)}`;
  try {
    await fs.lstat(target);
  } catch (e) {
    if (e instanceof FsNotFoundError) throw refuse('build_report_missing');
    throw e;
  }
  // 与写入同款的叶子检查(常规文件 / 属主 / 权限不宽于 0600),再受控读取(位置在语料根外 + 打开后复核)
  await guard.checkLeaf(target);
  const reads = await readControlledOutsideRoot(fs, corpusRoot, [
    { role: 'build_report', path: target, maxBytes: REPORT_MAX },
  ]);
  const r = reads.get('build_report');
  if (r === undefined) throw refuse('build_plan_mismatch');
  if (!r.ok) throw refuse(r.why === 'missing' ? 'build_report_missing' : 'build_plan_mismatch');
  return verifyBuildReport({ bytes: r.bytes, planSha256: planSha, corpusLockSha256 });
}
