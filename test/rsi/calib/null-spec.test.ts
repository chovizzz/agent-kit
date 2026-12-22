/**
 * V1.5 块 e:`nullSpec` 的纯函数断言(不跑模拟,毫秒级)。
 * 变异锚点:null_sim_labels_effect_as_null。
 */
import { describe, expect, it } from 'vitest';
import type { GenSpec } from '../../../src/rsi/calib/generate.js';
import { nullSpec } from '../../../src/rsi/calib/null-sim.js';

/** 每个指标都带强效应,且各指标的发生率、离散度互不相同(串字段可见) */
const STRONG: GenSpec = {
  strata: [
    { agent: 'claude', project: 'p1', n_treat: 7, n_control: 9 },
    { agent: 'pi', project: 'p2', n_treat: 11, n_control: 13 },
  ],
  primary: { control_rate: 1.1, rate_ratio: 0.3, dispersion: 0.1 },
  c1: { control_rate: 1.2, rate_ratio: 0.4, dispersion: 0.2 },
  c3: { control_rate: 1.3, rate_ratio: 0.5, dispersion: 0.3 },
  retry_chain: { control_rate: 1.4, rate_ratio: 0.6, dispersion: 0.4 },
  tool_calls: { control_rate: 1.5, rate_ratio: 0.7, dispersion: 0.5 },
  c6: { control_complete: 0.8, treat_complete: 0.95 },
};

/** 期望值逐字段写出:率比按参数,其余与基底相同 */
const expected = (harmRr: number): GenSpec => ({
  strata: STRONG.strata,
  primary: { control_rate: 1.1, rate_ratio: 1, dispersion: 0.1 },
  c1: { control_rate: 1.2, rate_ratio: harmRr, dispersion: 0.2 },
  c3: { control_rate: 1.3, rate_ratio: harmRr, dispersion: 0.3 },
  retry_chain: { control_rate: 1.4, rate_ratio: 1, dispersion: 0.4 },
  tool_calls: { control_rate: 1.5, rate_ratio: 1, dispersion: 0.5 },
  c6: { control_complete: 0.8, treat_complete: 0.8 },
});

describe('nullSpec', () => {
  it('缺省:五个指标的率比全为 1,C6 两组完整率相等,其余字段不变', () => {
    expect(nullSpec(STRONG)).toStrictEqual(expected(1));
  });

  it('harmRr 只加在 C1、C3 上', () => {
    expect(nullSpec(STRONG, 3)).toStrictEqual(expected(3));
  });
});
