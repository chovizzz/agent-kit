/**
 * V1.5 块 d:会话级重抽样器(docs/contracts.md R21-7.11)。V1.5 校准用,**不接任何判定**;不得被生产闭包引用。
 *
 * 在每个 (agent, 项目, 组) 的会话池内**有放回**抽样,位置不变:第 i 个会话抽自与原第 i 个会话同层同组的池。所以每层两组人数、
 * 以及会话的时间顺序里各层各组的位置都与原样本一致;会话整条抽取(各指标取值一起走,保持指标间的相关)。随机源经 {@link AnalysisRandom} 注入。
 */
import { checkedUnit, type AnalysisRandom } from '../analysis/rng.js';
import type { SimSession } from './sim-types.js';

const keyOf = (s: SimSession): string =>
  // MUTATION-ANCHOR: sim_resample_arm_ignored
  JSON.stringify([s.agent, s.project, s.arm]);

export function resampleSessions(
  sessions: readonly SimSession[],
  random: AnalysisRandom,
  label = 'resample',
): SimSession[] {
  const pools = new Map<string, SimSession[]>();
  for (const s of sessions) {
    const k = keyOf(s);
    const pool = pools.get(k);
    if (pool === undefined) pools.set(k, [s]);
    else pool.push(s);
  }
  const stream = random.stream(label);
  return sessions.map((s) => {
    const pool = pools.get(keyOf(s)) as SimSession[];
    const j = Math.min(pool.length - 1, Math.floor(checkedUnit(stream) * pool.length));
    return { ...(pool[j] as SimSession) };
  });
}
