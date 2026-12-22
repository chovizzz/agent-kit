/**
 * V1.5 块 h:校准报告的文本形(docs/contracts.md R21-25.4、R21-25.5)。纯函数;只用报告里的枚举、数值、短哈希与时间,外加固定说明句。
 */
import { RSI_MAX_CANARY_DAYS, type RsiCalibReport } from '../../contracts/rsi.js';

/** 固定的模型边界说明(JSON 的 `model_boundary` 是封闭枚举,这些细节只在文本里给) */
export const CALIB_TEXT_NOTES: readonly string[] = Object.freeze([
  '每组会话数不足 120 时,模拟的信息时间分母偏大、变差边界偏松,功效会被低估(偏保守)',
  '无效果模拟只用预期对照事件数最高的一个常见聚类的画像',
  '缺失不可忽略时的最坏情形复核未实现,按不通过计',
  '熔断历史只看状态里的当前熔断与解除痕迹、暂停标记与审计,不设时间窗,解除过一次即记为不干净',
  `功效模拟只用最近 ${2 * RSI_MAX_CANARY_DAYS} 天的历史`,
]);

const num = (v: number | null): string => (v === null ? '-' : String(Number(v.toFixed(6))));

export function renderCalibText(r: RsiCalibReport): string[] {
  const p = r.record_period;
  const lines = [
    `calibration: status=${r.status} verdict=${r.verdict}`,
    `generated_at=${r.generated_at} calib_version=${r.calib_version} seed_namespace=${r.seed_namespace}`,
    `record_period: start_at=${p.start_at ?? '-'} utc_days=${p.utc_days} observed_sessions=${p.observed_sessions} random_days=${p.random_days} breaker_clean=${String(p.breaker_clean)}`,
    ...r.criteria.map(
      (c) => `criterion ${c.id}: ${c.status} value=${num(c.value)} threshold=${num(c.threshold)}`,
    ),
  ];
  const f = r.false_adopt;
  if (f !== null) {
    lines.push(
      `false_adopt: reps=${f.reps} strict_null adopted=${f.strict_null.adopted} cp_upper=${num(f.strict_null.cp_upper)}`,
      ...f.hidden_harm.map(
        (h) =>
          `false_adopt hidden_harm rr=${h.rr}: adopted=${h.adopted} rolled_back=${h.rolled_back} cp_upper=${num(h.cp_upper)}`,
      ),
    );
  }
  if (
    f !== null &&
    f.hidden_harm.every((h) => h.adopted === 0) &&
    r.criteria.some((c) => c.id === 'false_adopt_batch_rollback' && c.status === 'pass')
  )
    lines.push('false_adopt_batch_rollback: 0 个误生效,回滚比例无定义(空真)');
  lines.push(
    ...r.power.map(
      (c) =>
        `power ${c.cluster}: status=${c.status} overlaps_preset=${String(c.overlaps_preset)} sessions_per_arm=${c.sessions_per_arm} mde_rr=${num(c.mde_rr)} power_at_target_rr=${num(c.power_at_target_rr)}`,
    ),
  );
  if (r.noninferiority !== null) {
    for (const k of ['c1', 'c2', 'c3'] as const) {
      const n = r.noninferiority[k];
      lines.push(
        `noninferiority ${k}: target_bound=${n.target_bound} power_at_rr_one=${num(n.power_at_rr_one)} calibrated_bound=${num(n.calibrated_bound)} usable=${String(n.usable)}`,
      );
    }
  }
  lines.push(
    `label: conclusion=${r.label.conclusion ?? '-'} negative_control_sig_share=${num(r.label.negative_control_sig_share)} split_spearman=${num(r.label.split_spearman)}`,
    `missingness: conclusion=${r.missingness.conclusion ?? '-'} p=${num(r.missingness.p)}`,
    `would_adopt=${r.would_adopt === null ? '-' : r.would_adopt}`,
    `model_boundary=${r.model_boundary.join(',')}`,
    ...CALIB_TEXT_NOTES.map((n) => `note: ${n}`),
  );
  return lines;
}
