import { KwError, isKwError } from '../ports/errors.js';
import { canonicalJson } from '../util/hash.js';
import type { Arm, AnswerQuery, ArmAnswer, Evidence } from './arms.js';
import type { Actual, CurrentState, FailureClass } from './classify.js';
import { isFrozen, scoringVersionOf } from './freeze.js';
import type { Frozen, ScoringVersion } from './freeze.js';
import type { ArmJudge } from './judge.js';
import { ReadMeter } from './meter.js';
import { classifyItem, judgeGates, scoreArm } from './scoring.js';
import type { ArmScore, Gate, ScoredItem } from './scoring.js';
import { classifyItemV2, isNoCurrentRefusal, judgeGatesV2, scoreArmV2 } from './scoring-v2.js';
import type { ArmScoreV2, ScoredItemV2 } from './scoring-v2.js';

export type ArmSide = { arm: Arm; judge: ArmJudge };

export type ArmReport = {
  model_id: string;
  /** 口径 v2 时另带 `v2` 分项。 */
  score: ArmScore | ArmScoreV2;
  results: Array<{
    id: string;
    failure: FailureClass | null;
    chars: number;
    calls: number;
    over_budget: boolean;
    /** 只在口径 v2 的应答题上出现:被测发布物里的现行状态(对照臂不适用)。 */
    current?: CurrentState;
    refused_no_current?: boolean;
  }>;
};

export type EvaluationReport = {
  lock_sha256: string;
  sample_size: number;
  wiki: ArmReport;
  control: ArmReport;
  /** 只对 wiki 臂判门槛;对照臂只作比较。`scoring_version` = 本次用的判分口径。 */
  verdict: { passed: boolean; gates: Gate[]; scoring_version: ScoringVersion };
  /** 只报告、不设门槛(CONTRACT §18.5)。 */
  comparison: { chars_ratio: number | null; correct_rate_delta: number | null };
};

const armsBad = (reason: string): never => {
  throw new KwError('E_EVAL_ARMS', { reason });
};

const isRecord = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);

function checkedEvidence(x: unknown): Evidence | null {
  if (!isRecord(x)) return null;
  const kind = x['kind'];
  if (kind === 'wiki') {
    const items = x['items'];
    if (!Array.isArray(items)) return null;
    const copy: unknown[] = [...items];
    return copy.every(isRecord) ? { kind, items: copy } : null;
  }
  const path = x['path'];
  const quote = x['quote'];
  return kind === 'raw' && typeof path === 'string' && typeof quote === 'string'
    ? { kind, path, quote }
    : null;
}

/**
 * 口径 v2:臂的产出按不可信输入校验并取一次快照。只有显式合法的 `refuse` 才能走到「无现行而拒答」的宽免;
 * 形状不对(含证据)一律中止评测,不折成拒答,也不当作「引用不成立」。
 */
function checkedAnswer(x: unknown, arm: string): ArmAnswer {
  const o = isRecord(x) ? x : {};
  const kind = o['kind'];
  if (kind === 'refuse' || kind === 'conflict') return { kind };
  const value = o['value'];
  // MUTATION-ANCHOR: M-SCORE2-ARM-EVIDENCE
  const evidence = checkedEvidence(o['evidence']);
  if (kind !== 'answer' || typeof value !== 'string' || evidence === null)
    return armsBad(`output:${arm}`);
  return { kind, value, evidence };
}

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
  version: ScoringVersion,
  states: ReadonlyMap<string, CurrentState>,
): Promise<ArmReport> {
  const items: ScoredItemV2[] = [];
  for (const [ix, q] of queries.entries()) {
    const fq = frozen.questions[ix];
    if (fq === undefined || fq.id !== q.id) return armsBad('query_order');
    const meter = new ReadMeter(frozen.lock.arms.budget);
    let ans: ArmAnswer | null = null;
    let over = false;
    try {
      const raw = await side.arm.run(q, meter);
      // MUTATION-ANCHOR: M-SCORE2-ARM-OUTPUT(非法产出被当成拒答 -> 无现行时白白宽免)
      ans = version === 2 ? checkedAnswer(raw, side.arm.name) : raw;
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
        // 口径 v2 不读 factPresent(应答题看 `current`)
        factPresent:
          version === 2 || (fk === undefined ? false : await side.judge.facts.present(fk)),
      };
    // MUTATION-ANCHOR: M-SCORE2-METER-EXHAUSTED(臂吞掉超限异常后返回拒答 -> 被当作无现行拒答宽免)
    // 放在引用核验等异步步骤之后:臂返回时尚未完成的读取可能在此期间才超限。经原型读,实例上遮蔽 `exhausted` 不起作用
    if (version === 2 && ReadMeter.prototype.exhausted.call(meter)) over = true;
    // 计分一律用冻结题集的题号,不读交给过臂的查询对象
    const current = states.get(fq.id);
    items.push({
      ...(current === undefined ? {} : { current }),
      id: fq.id,
      expect: fq.expect,
      actual,
      over_budget: over,
      chars: meter.chars(),
      calls: meter.calls(),
    });
  }
  const row = (it: ScoredItem): ArmReport['results'][number] => ({
    id: it.id,
    failure: version === 2 ? classifyItemV2(it) : classifyItem(it),
    chars: it.chars,
    calls: it.calls,
    over_budget: it.over_budget,
  });
  return {
    model_id: side.arm.model_id,
    score: version === 2 ? scoreArmV2(items) : scoreArm(items),
    results: items.map((it) =>
      version === 2 && it.expect.kind === 'answer'
        ? {
            ...row(it),
            ...(it.current === undefined ? {} : { current: it.current }),
            refused_no_current: isNoCurrentRefusal(it),
          }
        : row(it),
    ),
  };
}

/** 口径 v2:在任何臂运行之前,按冻结的键与作用域从被测发布物算出每道应答题的现行状态。 */
async function currentStates(
  frozen: Frozen,
  judge: ArmJudge,
): Promise<ReadonlyMap<string, CurrentState>> {
  const oracle = judge.facts;
  // MUTATION-ANCHOR: M-CURRENT-ORACLE-REQUIRED
  if (typeof oracle.current !== 'function') return armsBad('current_oracle');
  const out = new Map<string, CurrentState>();
  for (const q of frozen.questions) {
    if (q.expect.kind !== 'answer') continue;
    // verifyFreeze 已保证 v2 应答题带三段键
    const state: unknown = await oracle.current(q.expect.fact_key as string, q.expect.scope);
    // MUTATION-ANCHOR: M-CURRENT-STATE-CHECKED
    if (state !== 'current' && state !== 'conflict' && state !== 'none')
      return armsBad('current_oracle');
    out.set(q.id, state);
  }
  return out;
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
    // MUTATION-ANCHOR: M-SCORE2-QUERY-FROZEN(臂可改查询对象 -> 影响后续题目 / 另一臂看到的内容)
    Object.freeze(
      q.expect.fact_key === undefined
        ? { id: q.id, question: q.question }
        : { id: q.id, question: q.question, fact_key: q.expect.fact_key },
    ),
  );
  const version = scoringVersionOf(frozen.lock.scoring_sha256);
  if (version === null) return armsBad('scoring_version');
  const states =
    version === 2 ? await currentStates(frozen, sides.wiki.judge) : new Map<string, CurrentState>();
  const wiki = await runArm(frozen, sides.wiki, queries, version, states);
  // 对照臂读原文,没有「发布物缺现行行」一说:不给它状态,拒答一律照判
  // MUTATION-ANCHOR: M-CURRENT-CONTROL-NONE
  const control = await runArm(frozen, sides.control, queries, version, new Map());
  const { thresholds, sample_size } = frozen.lock;
  // MUTATION-ANCHOR: M-RUN-SAMPLE-COMPLETE
  const verdict = {
    ...(version === 2
      ? judgeGatesV2(thresholds, wiki.score as ArmScoreV2, sample_size)
      : judgeGates(thresholds, wiki.score, sample_size)),
    scoring_version: version,
  };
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
