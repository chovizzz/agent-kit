/**
 * `GateContextReader.budget` 的只读收集器(D3d Seg C;W0-40 第 9 条;R21-5.3 / G5):
 *  - `renderLevelOk` = 三个渲染目标各恰好一条、且 `level === 'ok'`(`near` / `over` / 缺目标 / 多目标 → 抛或假,见下);
 *  - `profile` = `[rsi.auto] profile`(来源注入;配置非 `ok` → 抛);
 *  - `targets` = 固定顺序 claude / pi / codex,`total` / `unit` 由 `QUOTA_TARGET_BUDGET` 派生(不信来源),`used` = 常驻自动原子(`residents()`:权威记录里占用渲染预算的候选的原子)
 *    按分类累加同单位的占用,`add` = 本候选渲染后新增(claude 数行、其它数字节),**同一个 {@link footprintOf} 量两者**,口径一致;
 *  - `pairedRetirement` = 恒 `false`:V1 没有「配对退役」的机制(退役由 V2 之后的生命周期给),≥ 80% 时 G5 一律拒(只更严,不放行)。
 * 空家目录(没有常驻自动原子)`used` 全 0 —— 这是算出来的 0,不是常量。
 * 渲染形(**拿不准,登记**):契约没写单个原子的渲染行 / 字节;取 `title` + `do` + `why` + `verify` 各自成段的保守上界(每段 LF 结尾):行 = 各段行数之和,字节 = 各段 UTF-8 字节 + 换行。
 * 任一来源读失败 / 形状不对 → 抛(`GateUnavailableError` 由闸在 `validatedQuotaTargets` 再把关一次);不吞 `RsiLockError`。
 */
import type { CandidateDraft, GateBudget, GateQuotaTarget, QuotaClass } from '../gate-types.js';
import { QUOTA_REQUIRED_TARGETS, QUOTA_TARGET_BUDGET, quotaOf } from '../gates.js';
import { countBytes, countLines } from '../../../budget/targets.js';

export type RenderLevel = 'ok' | 'near' | 'over';
export interface ResidentAuto {
  category: QuotaClass;
  title: string;
  do: string;
  why: string;
  verify: string;
}
export interface BudgetSources {
  profile(): Promise<GateBudget['profile']>;
  /** 各渲染目标当前的预算档位(来自 `computeBudget` 的目标报告) */
  renderLevels(): Promise<readonly { target: string; level: RenderLevel }[]>;
  residents(): Promise<readonly ResidentAuto[]>;
}

export class BudgetCollectError extends Error {
  readonly code = 'RSI_BUDGET_COLLECT';
  constructor(what: string) {
    super(`budget: ${what}`);
  }
}

interface Footprintable {
  title: string;
  do: string;
  why: string;
  verify: string;
}
const segs = (a: Footprintable): string[] => [a.title, a.do, a.why, a.verify];
/** 渲染形的占用:`lines` 各段行数之和,`bytes` 各段字节 + 每段一个换行 */
export function footprintOf(a: Footprintable): { lines: number; bytes: number } {
  let lines = 0;
  let bytes = 0;
  for (const s of segs(a)) {
    lines += countLines(s.endsWith('\n') ? s : `${s}\n`);
    bytes += countBytes(s) + (s.endsWith('\n') ? 0 : 1);
  }
  return { lines, bytes };
}

/** 常驻自动原子占自动配额的百分比(状态视图用,不参与判定):三个渲染目标各算一遍取最高的,一位小数,截到 100;配额口径同 G5({@link quotaOf}) */
export function quotaUsedPct(
  residents: readonly ResidentAuto[],
  profile: GateBudget['profile'],
): number {
  const ratios = QUOTA_REQUIRED_TARGETS.map((t) => {
    const { unit, total } = QUOTA_TARGET_BUDGET[t];
    const used = residents.reduce((n, r) => n + footprintOf(r)[unit], 0);
    return used / quotaOf(total, profile);
  });
  return Math.min(100, Math.round(Math.max(...ratios) * 1000) / 10);
}

export function makeBudgetCollector(
  s: BudgetSources,
): (draft: CandidateDraft) => Promise<GateBudget> {
  return async (draft) => {
    const profile = await s.profile();
    if (profile !== 'lite' && profile !== 'medium' && profile !== 'heavy') {
      throw new BudgetCollectError('profile');
    }
    const levels = await s.renderLevels();
    const lv = new Map<string, RenderLevel>();
    for (const l of levels) {
      if (lv.has(l.target)) throw new BudgetCollectError('duplicate_target');
      lv.set(l.target, l.level);
    }
    for (const t of QUOTA_REQUIRED_TARGETS)
      if (!lv.has(t)) throw new BudgetCollectError(`missing:${t}`);
    if (lv.size !== QUOTA_REQUIRED_TARGETS.length) throw new BudgetCollectError('extra_target');
    const renderLevelOk = QUOTA_REQUIRED_TARGETS.every((t) => lv.get(t) === 'ok');
    const residents = await s.residents();
    const a = draft.atom;
    const add = footprintOf({
      title: a.fm.title,
      do: a.body.do,
      why: a.body.why,
      verify: a.body.verify,
    });
    const targets: GateQuotaTarget[] = QUOTA_REQUIRED_TARGETS.map((t) => {
      const fixed = QUOTA_TARGET_BUDGET[t];
      const used: Record<QuotaClass, number> = { rule: 0, pitfall: 0, skill: 0 };
      for (const r of residents) {
        if (r.category !== 'rule' && r.category !== 'pitfall' && r.category !== 'skill') {
          throw new BudgetCollectError('resident_category');
        }
        const f = footprintOf(r);
        used[r.category] += fixed.unit === 'lines' ? f.lines : f.bytes;
      }
      const n = fixed.unit === 'lines' ? add.lines : add.bytes;
      return t === 'claude'
        ? { target: 'claude', unit: 'lines', total: fixed.total, used, add: n }
        : { target: t, unit: 'bytes', total: fixed.total, used, add: n };
    });
    return { renderLevelOk, profile, targets, pairedRetirement: false };
  };
}
