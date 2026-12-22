/**
 * V1.5 块 h:校准结论引擎(docs/contracts.md R21-25.4、R21-25.7、R21-25.8)。纯函数、无 I/O;V1.5 校准用,**不接任何放行判定**(读侧只做交叉核对)。
 *
 *  - {@link deriveCriteria}:8 项判据只由**明细块**与常量算出;缺输入 / 证据规模不足 = `missing`,不达标 = `fail`。
 *  - {@link conclude}:任一项不是 `pass` ⇒ `decide_stays_closed`;有 `missing` 或任一明细块缺 ⇒ `incomplete`。
 *  - {@link crossCheck}:读取侧再核。schema 不交叉核对 `criteria` 与明细(R21-25.4),所以读到的报告要用同一份规则从明细重算:
 *    存着 `pass` 而明细不支持、或写了 `consider_open_pending_owner` 而重算有任一项不是 `pass` = 违规。
 *
 * 口径(契约未定处,一律取偏严):
 *  - 误生效率:严格无效果与隐性损害网格每一格的单侧上界都须达标;上界取「报告值」与「由 adopted / reps 重算值」里较大者。
 *  - 批次 / 回滚:网格每一格的生效数不超过 `max / size` 比例(有分批计数时另须没有超限批次);回滚比例 = 有误生效的各格 `rolled_back / adopted`
 *    的等权平均,零误生效的格不参与。所有格都零误生效:`false_adopt_rate` 通过 → 本项 `pass`(空真,`value` 记 `null`);否则 `missing`。
 *    模拟次数与网格不齐一律 `missing`。
 *  - 缺失:`negligible`(p ≥ 阈值)与 `not_applicable`(没有缺失行)通过;`non_negligible` 不通过(最坏情形敏感性下的复核未实现)。
 */
import {
  RSI_CALIB_BOUND_CAPS,
  RSI_CALIB_CRITERIA,
  RSI_CALIB_FALSE_ADOPT_BATCH,
  RSI_CALIB_FALSE_ADOPT_MAX,
  RSI_CALIB_HIDDEN_HARM_GRID,
  RSI_CALIB_MCAR_P_MIN,
  RSI_CALIB_MIN_CLUSTER_SESSIONS,
  RSI_CALIB_MIN_OBSERVED_SESSIONS,
  RSI_CALIB_MIN_POWERED_CLUSTERS,
  RSI_CALIB_MIN_RANDOM_DAYS,
  RSI_CALIB_NEG_CONTROL_MAX_SIG,
  RSI_CALIB_POWER_TARGET,
  RSI_CALIB_RECORD_DAYS,
  RSI_CALIB_REPS,
  RSI_CALIB_ROLLBACK_SHARE_MIN,
  RSI_CALIB_SPLIT_SPEARMAN_MIN,
  RSI_PROTECT_BOUNDS,
  type RsiCalibReport,
} from '../../contracts/rsi.js';
import { clopperPearsonUpper } from './null-sim.js';

/** 附录 `§21.7a` 的①②③④是否齐全(R21-7.13)。②(校准值)未写入,所以恒为假;只随写入②的契约订正一起改 */
export const APPENDIX_COMPLETE = false;

export type CalibCriterion = RsiCalibReport['criteria'][number];
type CriterionId = CalibCriterion['id'];

export type CalibDetails = Pick<
  RsiCalibReport,
  'record_period' | 'false_adopt' | 'power' | 'noninferiority' | 'label' | 'missingness'
>;

export interface VerdictContext {
  /** 重复次数与置换次数是否达到契约规模;否则凡依赖模拟 / 置换的项一律 `missing` */
  fullScale: boolean;
  appendixComplete: boolean;
  /** 超过批次上限的批次数;报告里不存它,读取侧给 `null`(只核总比例这个必要条件) */
  batchOver: number | null;
  /** 记录期的输入是否都读到了 */
  recordKnown: boolean;
}

const out = (
  id: CriterionId,
  status: CalibCriterion['status'],
  value: number | null,
  threshold: number | null,
): CalibCriterion => ({ id, status, value: status === 'missing' ? null : value, threshold });

const passIf = (ok: boolean): 'pass' | 'fail' => (ok ? 'pass' : 'fail');

/** 模拟明细可用:规模够、网格每格恰一个 */
function usableFalseAdopt(
  d: CalibDetails,
  ctx: VerdictContext,
): NonNullable<CalibDetails['false_adopt']> | null {
  const f = d.false_adopt;
  if (!ctx.fullScale || f === null || f.reps < RSI_CALIB_REPS) return null;
  if (f.hidden_harm.length !== RSI_CALIB_HIDDEN_HARM_GRID.length) return null;
  if (!RSI_CALIB_HIDDEN_HARM_GRID.every((rr) => f.hidden_harm.some((h) => h.rr === rr)))
    return null;
  return f;
}

function falseAdoptRate(d: CalibDetails, ctx: VerdictContext): CalibCriterion {
  const threshold = RSI_CALIB_FALSE_ADOPT_MAX;
  const f = usableFalseAdopt(d, ctx);
  if (f === null) return out('false_adopt_rate', 'missing', null, threshold);
  const worst = Math.max(
    ...[f.strict_null, ...f.hidden_harm].map((s) =>
      Math.max(s.cp_upper, clopperPearsonUpper(Math.min(s.adopted, f.reps), f.reps)),
    ),
  );
  // MUTATION-ANCHOR: verdict_ignores_cp_upper
  return out('false_adopt_rate', passIf(worst <= threshold), worst, threshold);
}

function batchRollback(d: CalibDetails, ctx: VerdictContext): CalibCriterion {
  const id = 'false_adopt_batch_rollback';
  const threshold = RSI_CALIB_ROLLBACK_SHARE_MIN;
  const f = usableFalseAdopt(d, ctx);
  if (f === null) return out(id, 'missing', null, threshold);
  const { size, max } = RSI_CALIB_FALSE_ADOPT_BATCH;
  const tooMany =
    (ctx.batchOver !== null && ctx.batchOver > 0) ||
    f.hidden_harm.some((h) => h.adopted * size > max * f.reps);
  if (tooMany) return out(id, 'fail', null, threshold);
  const adopting = f.hidden_harm.filter((h) => h.adopted > 0);
  if (adopting.length === 0) {
    // MUTATION-ANCHOR: verdict_vacuous_ignores_rate
    const vacuous = falseAdoptRate(d, ctx).status === 'pass';
    return out(id, vacuous ? 'pass' : 'missing', null, threshold);
  }
  const share = adopting.reduce((a, h) => a + h.rolled_back / h.adopted, 0) / adopting.length;
  return out(id, passIf(share >= threshold), share, threshold);
}

function mde(d: CalibDetails, ctx: VerdictContext): CalibCriterion {
  const threshold = RSI_CALIB_MIN_POWERED_CLUSTERS;
  const ok = d.power.filter(
    (c) => c.status === 'ok' && c.sessions_per_arm >= RSI_CALIB_MIN_CLUSTER_SESSIONS,
  );
  if (!ctx.fullScale || ok.length === 0 || d.label.conclusion === null)
    return out('mde', 'missing', null, threshold);
  // MUTATION-ANCHOR: verdict_ignores_power_target
  const powered = ok.filter(
    (c) => !c.overlaps_preset && (c.power_at_target_rr ?? 0) >= RSI_CALIB_POWER_TARGET,
  ).length;
  // R21-25.7 ⑤:标签可用才允许把聚类计入本项
  const counted = d.label.conclusion === 'usable' ? powered : 0;
  return out('mde', passIf(counted >= threshold), counted, threshold);
}

function noninferiority(d: CalibDetails, ctx: VerdictContext): CalibCriterion {
  const threshold = RSI_CALIB_POWER_TARGET;
  const n = d.noninferiority;
  if (!ctx.fullScale || n === null)
    return out('noninferiority_reachable', 'missing', null, threshold);
  const rows = [
    [n.c1, RSI_PROTECT_BOUNDS.c1_rr, RSI_CALIB_BOUND_CAPS.c1_rr],
    [n.c2, RSI_PROTECT_BOUNDS.c2_gmr, RSI_CALIB_BOUND_CAPS.c2_gmr],
    [n.c3, RSI_PROTECT_BOUNDS.c3_rr, RSI_CALIB_BOUND_CAPS.c3_rr],
  ] as const;
  const ok = rows.every(
    ([m, target, cap]) =>
      m.usable &&
      m.target_bound === target &&
      m.calibrated_bound !== null &&
      m.calibrated_bound <= cap &&
      // 校准值就是目标界限时,目标界限上的功效必须达标
      (m.calibrated_bound > target || m.power_at_rr_one >= RSI_CALIB_POWER_TARGET),
  );
  const worst = Math.min(...rows.map(([m]) => m.power_at_rr_one));
  return out('noninferiority_reachable', passIf(ok), worst, threshold);
}

function labelValidity(d: CalibDetails, ctx: VerdictContext): CalibCriterion {
  const threshold = RSI_CALIB_NEG_CONTROL_MAX_SIG;
  const l = d.label;
  if (!ctx.fullScale || l.conclusion === null || l.conclusion === 'inconclusive')
    return out('label_validity', 'missing', null, threshold);
  const ok =
    l.conclusion === 'usable' &&
    l.negative_control_sig_share !== null &&
    l.negative_control_sig_share <= threshold &&
    l.split_spearman !== null &&
    l.split_spearman >= RSI_CALIB_SPLIT_SPEARMAN_MIN;
  return out('label_validity', passIf(ok), l.negative_control_sig_share, threshold);
}

function missingness(d: CalibDetails, ctx: VerdictContext): CalibCriterion {
  const threshold = RSI_CALIB_MCAR_P_MIN;
  const m = d.missingness;
  if (!ctx.fullScale || m.conclusion === null || m.conclusion === 'inconclusive')
    return out('missingness', 'missing', null, threshold);
  const ok =
    m.conclusion === 'not_applicable' ||
    (m.conclusion === 'negligible' && m.p !== null && m.p >= threshold);
  return out('missingness', passIf(ok), m.p, threshold);
}

function recordPeriod(d: CalibDetails, ctx: VerdictContext): CalibCriterion {
  const threshold = RSI_CALIB_RECORD_DAYS;
  const r = d.record_period;
  if (!ctx.recordKnown || r.start_at === null)
    return out('record_period', 'missing', null, threshold);
  const ok =
    r.utc_days >= RSI_CALIB_RECORD_DAYS &&
    r.observed_sessions >= RSI_CALIB_MIN_OBSERVED_SESSIONS &&
    r.random_days >= RSI_CALIB_MIN_RANDOM_DAYS &&
    // MUTATION-ANCHOR: verdict_ignores_breaker_clean
    r.breaker_clean;
  return out('record_period', passIf(ok), r.utc_days, threshold);
}

/** 8 项判据,顺序 = `RSI_CALIB_CRITERIA` */
export function deriveCriteria(d: CalibDetails, ctx: VerdictContext): CalibCriterion[] {
  const by: Record<CriterionId, () => CalibCriterion> = {
    false_adopt_rate: () => falseAdoptRate(d, ctx),
    false_adopt_batch_rollback: () => batchRollback(d, ctx),
    mde: () => mde(d, ctx),
    noninferiority_reachable: () => noninferiority(d, ctx),
    label_validity: () => labelValidity(d, ctx),
    missingness: () => missingness(d, ctx),
    record_period: () => recordPeriod(d, ctx),
    appendix_complete: () => out('appendix_complete', passIf(ctx.appendixComplete), null, null),
  };
  return RSI_CALIB_CRITERIA.map((id) => by[id]());
}

export function conclude(
  criteria: readonly CalibCriterion[],
  d: CalibDetails,
): Pick<RsiCalibReport, 'status' | 'verdict'> {
  // MUTATION-ANCHOR: verdict_missing_input_passes
  const complete =
    criteria.every((c) => c.status !== 'missing') &&
    d.false_adopt !== null &&
    d.noninferiority !== null &&
    d.label.conclusion !== null &&
    d.missingness.conclusion !== null;
  // MUTATION-ANCHOR: verdict_any_to_all
  const allPass =
    criteria.length === RSI_CALIB_CRITERIA.length && criteria.every((c) => c.status === 'pass');
  return {
    status: complete ? 'complete' : 'incomplete',
    verdict:
      complete && allPass && d.record_period.start_at !== null
        ? 'consider_open_pending_owner'
        : 'decide_stays_closed',
  };
}

/** 读取侧再核:返回违规项(空 = 一致)。`report` 须已过 `RsiCalibReportSchema` */
export function crossCheck(
  report: RsiCalibReport,
  opts: { appendixComplete?: boolean } = {},
): string[] {
  const derived = deriveCriteria(report, {
    fullScale: true,
    appendixComplete: opts.appendixComplete ?? APPENDIX_COMPLETE,
    batchOver: null,
    recordKnown: true,
  });
  const violations: string[] = [];
  for (const stored of report.criteria) {
    const again = derived.find((c) => c.id === stored.id);
    if (stored.status === 'pass' && again?.status !== 'pass') violations.push(stored.id);
  }
  if (
    report.verdict === 'consider_open_pending_owner' &&
    conclude(derived, report).verdict !== 'consider_open_pending_owner'
  )
    violations.push('verdict');
  return violations;
}
