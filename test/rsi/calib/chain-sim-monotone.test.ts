/**
 * V1.5 块 e:全链 δ 单调性(R21-7.12、R21-8.4)。合成数据、固定种子。
 * 置换 99 次、每个 δ 6 个候选;放宽非劣效界限与 C3 事件门槛让链条走到静态阶段(机制测试,不是判据结论)。
 * 每个用例只算一个候选的一段:δ 只进静态阶段,注入与留出阶段每个候选算一次、三个 δ 共用;另用 δ = 5 的输入重算一遍核对逐位相同。
 */
import { describe, expect, it } from 'vitest';
import {
  runChainPrefix,
  runStaticStage,
  summarizeChain,
  type ChainSummary,
} from '../../../src/rsi/calib/chain-sim.js';
import type { GenSpec } from '../../../src/rsi/calib/generate.js';
import { nullSpec } from '../../../src/rsi/calib/null-sim.js';
import { EFFECTIVE_SPEC, SIM_PERMS } from './sim-fixtures.js';
import { indices, memo } from './sim-shards.js';

const LOOSE = {
  permutations: SIM_PERMS,
  lookEvery: 20,
  minControlEventsC3: 0,
  bounds: { c1_rr: 100, c2_gmr: 100, c3_rr: 100, c6_pp: 100 },
};

/** 只有主判据有效应(让注入阶段能生效),其余无效果 */
const PRIMARY_ONLY: GenSpec = {
  ...nullSpec(EFFECTIVE_SPEC),
  primary: { ...EFFECTIVE_SPEC.primary },
};

const REPS = indices(6);
const DELTAS = [1, 2, 5] as const;

const inputOf = (delta: number) => ({
  spec: PRIMARY_ONLY,
  staticSpec: nullSpec(EFFECTIVE_SPEC, delta),
  seed: 'chain:monotone',
  c4Bytes: 500,
  config: LOOSE,
  monitorConfig: { permutations: SIM_PERMS },
});

const prefixOf = memo((rep) => runChainPrefix(inputOf(1), rep));

const outcomeOf = memo((key) => {
  const rep = Math.floor(key / DELTAS.length);
  const prefix = prefixOf(rep);
  return (
    prefix.done ??
    runStaticStage(inputOf(DELTAS[key % DELTAS.length] as number), rep, prefix.before)
  );
});

const summaryOf = (delta: (typeof DELTAS)[number]): ChainSummary =>
  summarizeChain(REPS.map((rep) => outcomeOf(rep * DELTAS.length + DELTAS.indexOf(delta))));

describe('全链:隐性损害越大,stable 监视期回滚比例不降', () => {
  describe.each(REPS)('候选 %i', (rep) => {
    it('注入与留出阶段可算', () => {
      const prefix = prefixOf(rep);
      if (prefix.done === null) expect(prefix.before.length).toBeGreaterThan(0);
    });

    it('注入与留出阶段不随静态阶段的 δ 变(另一个 δ 重算,逐位相同)', () => {
      expect(runChainPrefix(inputOf(5), rep)).toEqual(prefixOf(rep));
    });

    it.each(DELTAS)('静态监视 δ = %i', (delta) => {
      expect(outcomeOf(rep * DELTAS.length + DELTAS.indexOf(delta))).toBeDefined();
    });
  });

  it('δ = 1 / 2 / 5:回滚比例单调不减,大损害几乎全部回滚', () => {
    const [a, b, c] = [summaryOf(1), summaryOf(2), summaryOf(5)];
    expect(a.stable).toBeGreaterThan(0);
    for (const s of [b, c]) expect([s.adopted, s.stable]).toEqual([a.adopted, a.stable]);
    expect(b.rolled_back).toBeGreaterThanOrEqual(a.rolled_back);
    expect(c.rolled_back).toBeGreaterThanOrEqual(b.rolled_back);
    expect(c.rolled_back, `stable=${c.stable}`).toBe(c.stable);
    // 反向约束:无损害时须有存活者(监视器不是恒回滚)
    expect(a.rolled_back, `stable=${a.stable}`).toBeLessThan(c.rolled_back);
    expect(c.rollback_share).toBeGreaterThanOrEqual(0.5);
  });
});
