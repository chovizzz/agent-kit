/**
 * V1.5 块 e:检出率(同一个 estimateAdoptRate;R21-7.12、R21-25.6)。合成数据、固定种子。
 * 置换 99 次、检查点每 80 个会话一个(接缝,只为省时;判据常量全取契约值)。20 个候选各一个用例,分片与整跑逐位一致(见 null-sim.test.ts)。
 * 检出率下界 = 1 − upper(reps − adopted, reps),20 个候选里 ≥ 15 个生效时下界 ≥ 0.54。
 * 变异锚点:null_sim_always_reject。
 */
import { describe, expect, it } from 'vitest';
import {
  clopperPearsonUpper,
  estimateAdoptRate,
  generatedSource,
} from '../../../src/rsi/calib/null-sim.js';
import { EFFECTIVE_SPEC, SIM_PERMS } from './sim-fixtures.js';
import { indices, memo } from './sim-shards.js';

describe('真效应有功效(模拟器不是恒不生效)', () => {
  const one = memo((i) =>
    estimateAdoptRate({
      source: generatedSource(EFFECTIVE_SPEC),
      seed: 'null-sim:power',
      reps: 1,
      firstRep: i,
      c4Bytes: 500,
      config: { permutations: SIM_PERMS, lookEvery: 80 },
    }),
  );

  it.each(indices(20))('候选 %i', (i) => {
    const r = one(i);
    expect(r.adopted_reps).toEqual(r.adopted === 1 ? [i] : []);
    expect([r.rate, r.cp_upper]).toEqual([r.adopted, clopperPearsonUpper(r.adopted, 1)]);
  });

  it('20 个候选的检出率单侧下界 ≥ 50%', () => {
    const adopted = indices(20).reduce((a, i) => a + one(i).adopted, 0);
    const lower = 1 - clopperPearsonUpper(20 - adopted, 20);
    expect(lower, `adopted=${adopted}`).toBeGreaterThanOrEqual(0.5);
  });
});
