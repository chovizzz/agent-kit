/**
 * V1.5 块 e:检出率与否决(同一个 estimateAdoptRate;R21-7.12、R21-25.6)。合成数据、固定种子。
 * 置换 99 次(接缝,只为省时;判据常量全取契约值)。大的场景按候选分片,分片与整跑逐位一致(见 null-sim.test.ts)。
 * 检出率下界 = 1 − upper(reps − adopted, reps),20 个候选里 ≥ 15 个生效时下界 ≥ 0.54。
 * 变异锚点:null_sim_always_reject、null_sim_labels_effect_as_null。
 */
import { describe, expect, it } from 'vitest';
import { seededRandom } from '../../../src/rsi/analysis/rng.js';
import { generateSessions, type GenSpec } from '../../../src/rsi/calib/generate.js';
import {
  clopperPearsonUpper,
  estimateAdoptRate,
  generatedSource,
  nullSpec,
  resampledSource,
  type SimSessionSource,
} from '../../../src/rsi/calib/null-sim.js';
import { EFFECTIVE_SPEC, SIM_PERMS } from './sim-fixtures.js';
import { indices, memo } from './sim-shards.js';

const CFG = { permutations: SIM_PERMS, lookEvery: 40 };

const rate = (source: SimSessionSource, seed: string, reps: number, firstRep: number) =>
  estimateAdoptRate({ source, seed, reps, firstRep, c4Bytes: 500, config: CFG });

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

describe('对照组与处理组是同一份数据', () => {
  const mirrored: SimSessionSource = (random) =>
    generateSessions(nullSpec(EFFECTIVE_SPEC), random, 'gen')
      .filter((s) => s.arm === 'control')
      .flatMap((s) => [s, { ...s, arm: 'treat' as const }]);

  it.each(indices(5))('不生效(分片 %i,每片 2 个候选)', (i) => {
    expect(rate(mirrored, 'null-sim:mirrored', 2, 2 * i).adopted).toBe(0);
  });
});

describe('变差检验确实在否决:C1 / C3 隐性损害 3 倍', () => {
  const shard = memo((i) =>
    rate(generatedSource(nullSpec(EFFECTIVE_SPEC, 3)), 'null-sim:harm', 2, 2 * i),
  );

  it.each(indices(5))('不生效(分片 %i,每片 2 个候选)', (i) => {
    expect(shard(i).adopted).toBe(0);
  });

  it('10 个候选里多数按 harm 结束', () => {
    expect(indices(5).reduce((a, i) => a + shard(i).harmed, 0)).toBeGreaterThanOrEqual(8);
  });
});

describe('其它否决路径', () => {
  it('C4 越限:全部 harm,不生效', () => {
    const r = estimateAdoptRate({
      source: generatedSource(EFFECTIVE_SPEC),
      seed: 'null-sim:c4',
      reps: 3,
      c4Bytes: 1_000_000,
      config: CFG,
    });
    expect([r.adopted, r.harmed]).toEqual([0, 3]);
  });

  it('缺失模型接口:主判据全缺 → 不生效', () => {
    const r = estimateAdoptRate({
      source: generatedSource(EFFECTIVE_SPEC),
      seed: 'null-sim:missing',
      reps: 3,
      c4Bytes: 500,
      config: CFG,
      missingness: (sessions) => sessions.map((s) => ({ ...s, primary: null })),
    });
    expect(r.adopted).toBe(0);
  });
});

describe('稀疏层(每个项目每组 1 个会话,并入「其它」层)无效果', () => {
  const sparse: GenSpec = {
    ...nullSpec(EFFECTIVE_SPEC),
    strata: Array.from({ length: 120 }, (_, i) => ({
      agent: 'claude' as const,
      project: `q${i}`,
      n_treat: 1,
      n_control: 1,
    })),
  };
  const base = generateSessions(sparse, seededRandom('null-sim:sparse-base'), 'gen');

  describe.each([
    ['生成来源', generatedSource(sparse)],
    ['重抽样来源', resampledSource(base)],
  ])('%s', (_name, source) => {
    it.each(indices(4))('候选 %i 不生效', (i) => {
      expect(rate(source, 'null-sim:sparse', 1, i).adopted).toBe(0);
    });
  });
});
