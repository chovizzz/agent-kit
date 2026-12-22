/**
 * V1.5 块 h 的测试夹具:合成的报告明细(每一项都刚好达标)。不读 HOME、不读真实信号。
 */
import {
  RSI_CALIB_CRITERIA,
  RSI_CALIB_HIDDEN_HARM_GRID,
  RSI_CALIB_REPS,
  RSI_CALIB_SEED_NAMESPACE,
  RSI_CALIB_VERSION,
  type RsiCalibReport,
} from '../../../src/contracts/rsi.js';
import { clopperPearsonUpper } from '../../../src/rsi/calib/null-sim.js';
import {
  conclude,
  deriveCriteria,
  type CalibDetails,
  type VerdictContext,
} from '../../../src/rsi/calib/verdict.js';

export const PASSING_CTX: VerdictContext = {
  fullScale: true,
  appendixComplete: true,
  batchOver: 0,
  recordKnown: true,
};

export function passingDetails(): CalibDetails {
  const cell = (adopted: number) => ({
    adopted,
    cp_upper: clopperPearsonUpper(adopted, RSI_CALIB_REPS),
  });
  const ni = (bound: number) => ({
    target_bound: bound,
    power_at_rr_one: 0.9,
    calibrated_bound: bound,
    usable: true,
  });
  return {
    record_period: {
      start_at: '2026-11-01T00:00:00Z',
      utc_days: 31,
      observed_sessions: 160,
      random_days: 12,
      breaker_clean: true,
    },
    false_adopt: {
      reps: RSI_CALIB_REPS,
      strict_null: cell(40),
      hidden_harm: RSI_CALIB_HIDDEN_HARM_GRID.map((rr) => ({ rr, ...cell(20), rolled_back: 12 })),
    },
    power: [
      {
        cluster: 'abcdef012345',
        overlaps_preset: false,
        sessions_per_arm: 120,
        status: 'ok',
        mde_rr: 0.7,
        power_at_target_rr: 0.85,
      },
    ],
    noninferiority: { c1: ni(1.15), c2: ni(1.15), c3: ni(1.25) },
    label: { conclusion: 'usable', negative_control_sig_share: 0.05, split_spearman: 0.8 },
    missingness: { conclusion: 'negligible', p: 0.4 },
  };
}

export function reportOf(d: CalibDetails, ctx: VerdictContext = PASSING_CTX): RsiCalibReport {
  const criteria = deriveCriteria(d, ctx);
  return {
    schema_version: 1,
    calib_version: RSI_CALIB_VERSION,
    generated_at: '2026-12-01T00:00:00.000Z',
    ...conclude(criteria, d),
    seed_namespace: RSI_CALIB_SEED_NAMESPACE,
    ...d,
    criteria,
    would_adopt: null,
    model_boundary: [],
  };
}

/** 一份「硬写成可考虑开启」的报告:明细怎样都把 8 项写成 pass(读取侧与结论引擎必须识破) */
export function forgedOpen(d: CalibDetails): RsiCalibReport {
  return {
    ...reportOf(passingDetails()),
    ...d,
    status: 'complete',
    verdict: 'consider_open_pending_owner',
    criteria: RSI_CALIB_CRITERIA.map((id) => ({ id, status: 'pass', value: 1, threshold: 1 })),
  };
}
