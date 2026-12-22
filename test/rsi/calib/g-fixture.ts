/** V1.5 块 g 测试夹具:全部合成、由种子生成;不读任何真实信号 / HOME。 */
import { mulberry32 } from '../../../src/rsi/analysis/rng.js';
import type { Arm } from '../../../src/rsi/analysis/types.js';
import type { C6Line } from '../../../src/rsi/calib/missingness.js';
import type { LabelSession } from '../../../src/rsi/calib/label-validity.js';

export const rngOf = (seed: number): (() => number) => {
  const s = mulberry32(seed);
  return () => s.unit();
};

/** 每臂 nPerArm 行;缺失概率按 arm 给;缺失行没有项目;agent 交替;UTC 日 0..13 */
export function genLines(seed: number, nPerArm: number, missByArm: Record<Arm, number>): C6Line[] {
  const r = rngOf(seed);
  const lines: C6Line[] = [];
  for (const arm of ['treat', 'control'] as const) {
    for (let i = 0; i < nPerArm; i++) {
      const complete = r() >= missByArm[arm];
      lines.push({
        agent: i % 2 === 0 ? 'claude' : 'pi',
        project: complete ? `p${Math.floor(r() * 3)}` : null,
        arm,
        day: Math.floor(r() * 14),
        complete,
      });
    }
  }
  return lines;
}

/** 单侧精确二项上界:最小 c 使 P(X > c) ≤ eps */
export function binomUpper(n: number, p: number, eps: number): number {
  const logC = (k: number): number => {
    let s = 0;
    for (let i = 1; i <= k; i++) s += Math.log((n - k + i) / i);
    return s;
  };
  let tail = 1;
  for (let c = 0; c <= n; c++) {
    tail -= Math.exp(logC(c) + c * Math.log(p) + (n - c) * Math.log(1 - p));
    if (tail <= eps) return c;
  }
  return n;
}

const bern = (r: () => number, p: number): number => (r() < p ? 1 : 0);
/** 近似泊松的小计数:两次伯努利之和,均值 = rate */
const count = (r: () => number, rate: number): number => bern(r, rate / 2) + bern(r, rate / 2);

export interface GenLabelOptions {
  n: number;
  targetRates: readonly number[];
  /** 处理组目标聚类事件率的倍数(1 = 无效果) */
  targetTreatMult: number;
  negatives: number;
  negRate: number;
  /** 阴性聚类处理组倍数(1 = 无效果;非 1 = 故意污染) */
  negTreatMult: number;
}

export function genLabelSessions(seed: number, o: GenLabelOptions): LabelSession[] {
  const r = rngOf(seed);
  const out: LabelSession[] = [];
  for (let i = 0; i < o.n; i++) {
    const arm: Arm = i % 2 === 0 ? 'treat' : 'control';
    const counts: Record<string, number> = {};
    o.targetRates.forEach((rate, k) => {
      counts[`T${k}`] = count(r, rate * (arm === 'treat' ? o.targetTreatMult : 1));
    });
    for (let k = 0; k < o.negatives; k++)
      counts[`N${k}`] = count(r, o.negRate * (arm === 'treat' ? o.negTreatMult : 1));
    out.push({ agent: i % 4 < 2 ? 'claude' : 'pi', project: `p${i % 8 < 4 ? 0 : 1}`, arm, counts });
  }
  return out;
}

export const targetIds = (n: number): string[] => Array.from({ length: n }, (_, k) => `T${k}`);
export const negIds = (n: number): string[] => Array.from({ length: n }, (_, k) => `N${k}`);
