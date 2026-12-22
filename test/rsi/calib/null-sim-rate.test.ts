/**
 * V1.5 块 e:误生效率(R21-7.12、R21-25.6)。合成数据、固定种子。
 * 100 个候选分成 20 片(分片与整跑逐位一致,见 null-sim.test.ts)。置换 99 次、检查点每 120 个会话一个(接缝,只为省时):
 * 数据共 240 个会话,正向查看仍是最多两次(首次过门槛、到上限),与判据的查看次数相同。
 * 二项上界口径:单侧 95% Clopper–Pearson。100 个候选里误生效 k ≤ 1 时上界 ≤ 0.047,k = 2 时 0.062,所以「上界 ≤ 5%」等价于 k ≤ 1。
 * 变异锚点:null_sim_labels_effect_as_null。
 */
import { describe, expect, it } from 'vitest';
import { RSI_CALIB_FALSE_ADOPT_MAX } from '../../../src/contracts/rsi.js';
import {
  calibSeed,
  clopperPearsonUpper,
  estimateAdoptRate,
  generatedSource,
  nullSpec,
} from '../../../src/rsi/calib/null-sim.js';
import { EFFECTIVE_SPEC, SIM_PERMS } from './sim-fixtures.js';
import { indices, memo } from './sim-shards.js';

const SHARDS = 20;
const SIZE = 5;

const shard = memo((i) =>
  estimateAdoptRate({
    source: generatedSource(nullSpec(EFFECTIVE_SPEC)),
    seed: calibSeed('strict_null:1', 0),
    reps: SIZE,
    firstRep: i * SIZE,
    c4Bytes: 500,
    config: { permutations: SIM_PERMS, lookEvery: 120 },
  }),
);

describe('严格无效果(基底带强效应,经 nullSpec 抹掉)', () => {
  it.each(indices(SHARDS))('分片 %i', (i) => {
    const r = shard(i);
    expect([r.reps, r.first_rep]).toEqual([SIZE, i * SIZE]);
    expect([r.rate, r.cp_upper]).toEqual([r.adopted / SIZE, clopperPearsonUpper(r.adopted, SIZE)]);
  });

  it('100 个候选的单侧 95% 上界 ≤ 5%', () => {
    const all = indices(SHARDS).map(shard);
    const reps = all.reduce((a, r) => a + r.reps, 0);
    const adopted = all.reduce((a, r) => a + r.adopted, 0);
    expect(reps).toBe(100);
    expect(clopperPearsonUpper(adopted, reps), `adopted=${adopted}`).toBeLessThanOrEqual(
      RSI_CALIB_FALSE_ADOPT_MAX,
    );
  });
});
