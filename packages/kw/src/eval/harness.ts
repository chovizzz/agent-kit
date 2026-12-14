import { KwError, isKwError } from '../ports/errors.js';
import { canonicalJson } from '../util/hash.js';
import type { Arm, AnswerQuery, ArmAnswer } from './arms.js';
import type { Actual, FailureClass } from './classify.js';
import { isFrozen } from './freeze.js';
import type { Frozen } from './freeze.js';
import type { ArmJudge } from './judge.js';
import { ReadMeter } from './meter.js';
import { classifyItem, judgeGates, scoreArm } from './scoring.js';
import type { ArmScore, Gate, ScoredItem } from './scoring.js';

export type ArmSide = { arm: Arm; judge: ArmJudge };

export type ArmReport = {
  model_id: string;
  score: ArmScore;
  results: Array<{
    id: string;
    failure: FailureClass | null;
    chars: number;
    calls: number;
    over_budget: boolean;
  }>;
};

export type EvaluationReport = {
  lock_sha256: string;
  sample_size: number;
  wiki: ArmReport;
  control: ArmReport;
  /** 只对 wiki 臂判门槛;对照臂只作比较。 */
  verdict: { passed: boolean; gates: Gate[] };
  /** 只报告、不设门槛(CONTRACT §18.7)。 */
  comparison: { chars_ratio: number | null; correct_rate_delta: number | null };
};

const armsBad = (reason: string): never => {
  throw new KwError('E_EVAL_ARMS', { reason });
};

/** 同模型同预算:两臂的出厂声明都必须与冻结锁规范串相等。 */
function checkFair(frozen: Frozen, arms: readonly Arm[]): void {
  const want = canonicalJson(frozen.lock.arms.budget);
  for (const a of arms) {
    // MUTATION-ANCHOR: M-ARMS-SAME-MODEL
    if (a.model_id !== frozen.lock.arms.model_id) armsBad(`model:${a.name}`);
    // MUTATION-ANCHOR: M-ARMS-SAME-BUDGET
    if (canonicalJson(a.budget) !== want) armsBad(`budget:${a.name}`);
  }
}

async function runArm(
  frozen: Frozen,
  side: ArmSide,
  queries: readonly AnswerQuery[],
): Promise<ArmReport> {
  const items: ScoredItem[] = [];
  for (const [ix, q] of queries.entries()) {
    const fq = frozen.questions[ix];
    if (fq === undefined || fq.id !== q.id) return armsBad('query_order');
    const meter = new ReadMeter(frozen.lock.arms.budget);
    let ans: ArmAnswer | null = null;
    let over = false;
    try {
      ans = await side.arm.run(q, meter);
    } catch (e) {
      if (!isKwError(e, 'E_EVAL_BUDGET')) throw e; // 其他错误向外传播:不缩小分母
      over = true;
    }
    const fk = fq.expect.fact_key;
    let actual: Actual;
    if (ans === null) actual = { kind: 'refuse', factPresent: true };
    else if (ans.kind === 'answer')
      actual = {
        kind: 'answer',
        value: ans.value,
        citationOk: await side.judge.citations.supports(ans.evidence, ans.value),
        factPresent: true,
      };
    else if (ans.kind === 'conflict') actual = { kind: 'conflict', factPresent: true };
    else
      actual = {
        kind: 'refuse',
        factPresent: fk === undefined ? false : await side.judge.facts.present(fk),
      };
    items.push({
      id: q.id,
      expect: fq.expect,
      actual,
      over_budget: over,
      chars: meter.chars(),
      calls: meter.calls(),
    });
  }
  return {
    model_id: side.arm.model_id,
    score: scoreArm(items),
    results: items.map((it) => ({
      id: it.id,
      failure: classifyItem(it),
      chars: it.chars,
      calls: it.calls,
      over_budget: it.over_budget,
    })),
  };
}

/**
 * KW4 评测入口(CONTRACT §18.4):只收 `verifyFreeze` 产出的冻结物;先核两臂公平,再逐题各臂各新建一个按冻结预算
 * 构造的 meter;答题侧只收到 `{id, question, fact_key}`;引用与事实在场由判分侧独立给出;门槛只判 wiki 臂。
 */
export async function runEvaluation(
  frozen: Frozen,
  sides: { wiki: ArmSide; control: ArmSide },
): Promise<EvaluationReport> {
  if (!isFrozen(frozen)) return armsBad('not_frozen');
  checkFair(frozen, [sides.wiki.arm, sides.control.arm]);
  // MUTATION-ANCHOR: M-ARMS-NO-EXPECT
  const queries: AnswerQuery[] = frozen.questions.map((q) =>
    q.expect.fact_key === undefined
      ? { id: q.id, question: q.question }
      : { id: q.id, question: q.question, fact_key: q.expect.fact_key },
  );
  const wiki = await runArm(frozen, sides.wiki, queries);
  const control = await runArm(frozen, sides.control, queries);
  // MUTATION-ANCHOR: M-RUN-SAMPLE-COMPLETE
  const verdict = judgeGates(frozen.lock.thresholds, wiki.score, frozen.lock.sample_size);
  return {
    lock_sha256: frozen.lock_sha256,
    sample_size: frozen.lock.sample_size,
    wiki,
    control,
    verdict,
    comparison: {
      chars_ratio: control.score.chars === 0 ? null : wiki.score.chars / control.score.chars,
      correct_rate_delta:
        wiki.score.correct_rate === null || control.score.correct_rate === null
          ? null
          : wiki.score.correct_rate - control.score.correct_rate,
    },
  };
}
