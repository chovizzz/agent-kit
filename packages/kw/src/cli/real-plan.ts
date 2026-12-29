/**
 * 真语料运行计划重算(CONTRACT §19.24b,S5.2c-1b):`PlanRecomputer` 的 cli 侧实现。
 * 完整闸 G9 位置、本地核对通过之后,从**已验证**的 `VerifiedCorpus`(与 eval 的 `Frozen`)重算 `build` / `eval` 计划;**不读确认文件里的任何数值**。
 *
 * 同源是核心不变量:build 计划走 `estimateBuildOf` + `buildPlanFromEstimate`,eval 计划走 `evalPlanFromEstimate` + `projectionOf`
 * ——与 `kw build|eval --estimate` 落盘报告是**同一组函数**,不存在第二套估算;所以 owner 按报告里的 `plan_sha256` 写下的确认,在语料 / 配置 / 冻结物
 * 不变时恰好等于这里的重算摘要,任何一项变化都会改变摘要(`plan_changed`)。
 * 读取能力:只有入口包成的只读文件系统(写类方法与非 `read` 的 `open` 在触底层之前抛)与时钟;语料字节来自已验证的那一份(封存读取器),不按路径重读盘;
 * 不读账本(今日已计不进计划)、不读 key / 端点、不构造传输 / 适配器、不发网络。生产接线(§19.26-wb):`cli/real-gate.ts`(只给 build);另一个导入者 `cli/real-eval-budget.ts` 属真评测装配(§25),从命令入口不可达。
 */
import { isFrozen } from '../eval/freeze.js';
import { projectionOf } from '../eval/estimate-input.js';
import { fsPortOfReadOnly, readOnlyFsOf } from '../fs/read-only.js';
import { KwError } from '../ports/errors.js';
import type { Clock, FsPort } from '../ports/fs.js';
import type { PlanRecomputer } from '../realcorpus/budget.js';
import { budgetFail } from '../realcorpus/records.js';
import { planDigest } from '../realcorpus/run-plan.js';
import { evalPlanFromEstimate } from './real-eval-estimate.js';
import { buildPlanFromEstimate, estimateBuildOf } from './real-estimate.js';
import { sealedReaderOfCorpus } from './real-estimate-reader.js';

export function createRealPlanRecomputer(io: { fs: FsPort; clock: Clock }): PlanRecomputer {
  // 入口取一次:只读包装(即便调用方的 fs 带写方法,重算路径也只有读方法)
  const fs = fsPortOfReadOnly(readOnlyFsOf(io.fs));
  const clock = io.clock;
  return async (ctx) => {
    const kind = ctx.kind;
    const cfg = ctx.cfg;
    const corpus = ctx.corpus;
    const frozen = ctx.frozen;
    if (kind !== 'build' && kind !== 'eval') throw budgetFail('kind');
    // MUTATION-ANCHOR: M-QUOTA-PLAN-SAME-SOURCE(重算改用另一套估算函数 / 另一份读取 -> 与 --estimate 报告同源的属性红)
    const { est, adapterId, wire } = await estimateBuildOf({
      cfg,
      fs,
      clock,
      source: sealedReaderOfCorpus({ fs, clock }, corpus, cfg.egress.scan),
      // 计划不含今日已计;不读账本
      charged: () => Promise.resolve(0),
    });
    const build = buildPlanFromEstimate(cfg, corpus.lockSha256, adapterId, wire, est);
    if (kind === 'build') return { digest: planDigest(build), value: build };
    // eval:缺冻结物 -> 没有可重算的题集 / 锁,拒(不退化成只算 build 计划)
    if (frozen === undefined || !isFrozen(frozen)) throw budgetFail('plan_unwired');
    const projection = projectionOf(frozen.questions);
    if (projection.count !== frozen.lock.sample_size)
      throw new KwError('E_EVAL_FREEZE', { reason: 'sample_size_mismatch' });
    const { plan } = evalPlanFromEstimate({
      cfg,
      lock: frozen.lock,
      lockSha256: frozen.lock_sha256,
      projection,
      // eval 计划绑定**本次重算**的 build 计划摘要(不是确认文件或报告里的值)
      buildPlanSha256: planDigest(build),
    });
    return { digest: planDigest(plan), value: plan };
  };
}
