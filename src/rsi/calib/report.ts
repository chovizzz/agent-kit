/**
 * V1.5 块 h:汇总块 e(无效果与全链)、块 f(功效与非劣效)、块 g(标签与缺失)与记录期,产出 `RsiCalibReport`
 * (docs/contracts.md R21-25.4 – 25.8)。纯计算、无 I/O;时钟、输入与规模都由调用方注入。V1.5 校准用,**不接任何判定**;不得被生产闭包引用。
 *
 * 同输入同输出:全部随机性由 `RSI_CALIB_SEED_NAMESPACE` 派生;误生效模拟按分片跑(分片拼起来与一次跑完逐位一致),只为报进度。
 * 缺输入的段落记 `null`(结论引擎据此记 `missing`),绝不用缺省值冒充:`c4Bytes` 取不到时 `simDecide` 恒不生效,
 * 误生效率会虚假地为零,所以此时整段不算。
 */
import {
  RSI_CALIB_MIN_CLUSTER_SESSIONS,
  RSI_CALIB_REPS,
  RSI_CALIB_SEED_NAMESPACE,
  RSI_CALIB_VERSION,
  RSI_PERMUTATIONS,
  RsiCalibReportSchema,
  type RsiCalibReport,
} from '../../contracts/rsi.js';
import { seededRandom } from '../analysis/rng.js';
import { AnalysisInputError } from '../analysis/types.js';
import { runChainCandidate } from './chain-sim.js';
import { eligibleSessions, historyClusters, sampleRows } from './history-clusters.js';
import type { SimHistory } from './history-port.js';
import { assessLabelValidity, type LabelInput } from './label-validity.js';
import { assessMissingness, type C6Line } from './missingness.js';
import {
  NULL_SCENARIOS,
  batchCounts,
  calibSeed,
  clopperPearsonUpper,
  estimateAdoptRate,
  generatedSource,
  nullSpec,
  scenarioKey,
} from './null-sim.js';
import { powerStudy, profileOf, specFor, type PowerStudy } from './power.js';
import type { SimConfig } from './sim-decide.js';
import { SIM_MODEL_BOUNDARIES } from './sim-types.js';
import { APPENDIX_COMPLETE, conclude, deriveCriteria, type CalibDetails } from './verdict.js';

export interface CalibScale {
  reps: number;
  permutations: number;
  /** 查看节奏的接缝(缺省 = 契约常量) */
  lookEvery?: number;
  /** 误生效模拟每个分片的候选数(只影响进度输出) */
  shard: number;
}

export const FULL_SCALE: CalibScale = Object.freeze({
  reps: RSI_CALIB_REPS,
  permutations: RSI_PERMUTATIONS,
  shard: 100,
});
/** 干跑的小规模预览:数值只供预览,结论引擎把依赖规模的项一律记 `missing` */
export const PREVIEW_SCALE: CalibScale = Object.freeze({
  reps: 10,
  permutations: 99,
  lookEvery: 1000,
  shard: 10,
});

export const isFullScale = (s: CalibScale): boolean =>
  s.reps >= RSI_CALIB_REPS && s.permutations >= RSI_PERMUTATIONS && s.lookEvery === undefined;

export interface CalibRecord {
  start_at: string | null;
  utc_days: number;
  observed_sessions: number;
  random_days: number;
  breaker_clean: boolean;
  /** 上面几项的输入是否都读到了 */
  known: boolean;
}

export interface CalibInputs {
  record: CalibRecord;
  history: SimHistory | null;
  c4Bytes: number | null;
  c6Complete: number | null;
  label: LabelInput | null;
  missingness: readonly C6Line[] | null;
}

export interface BuildOptions {
  now: Date;
  scale: CalibScale;
  /** 缺省 {@link APPENDIX_COMPLETE} */
  appendixComplete?: boolean;
  /** 进度(生产接 stderr);只给固定词与计数 */
  progress?(line: string): void;
}

interface FalseAdopt {
  block: NonNullable<RsiCalibReport['false_adopt']>;
  batchOver: number | null;
}

/** 预期对照事件数最高、历史够、不与预置技能重叠的聚类(`powerStudy` 已按此排序) */
const representative = (study: PowerStudy) =>
  study.clusters.find(
    (c) =>
      !c.overlaps_preset && c.status === 'ok' && c.arm_sessions >= RSI_CALIB_MIN_CLUSTER_SESSIONS,
  );

function falseAdopt(
  history: SimHistory,
  study: PowerStudy,
  c4Bytes: number,
  c6Complete: number,
  opts: BuildOptions,
): FalseAdopt | null {
  const top = representative(study);
  if (top === undefined) return null;
  const cluster = historyClusters(history).find((c) => c.cluster === top.cluster);
  if (cluster === undefined) return null;
  const rows = sampleRows(eligibleSessions(history, cluster.signature), cluster.signature);
  const base = specFor(profileOf(rows, top.arm_sessions), 1, c6Complete);
  const { reps, permutations, lookEvery, shard } = opts.scale;
  const config: Partial<SimConfig> = {
    maxPerArm: top.arm_sessions,
    permutations,
    ...(lookEvery === undefined ? {} : { lookEvery }),
  };
  let strict: { adopted: number; cp_upper: number } | null = null;
  const hidden: NonNullable<RsiCalibReport['false_adopt']>['hidden_harm'] = [];
  let batchOver: number | null = null;
  for (const scenario of NULL_SCENARIOS) {
    const key = scenarioKey(scenario);
    const spec = nullSpec(base, scenario.rr);
    const seed = calibSeed(`false-adopt:${key}`, 0);
    const adopted: number[] = [];
    for (let first = 0; first < reps; first += shard) {
      const part = estimateAdoptRate({
        source: generatedSource(spec),
        seed,
        reps: Math.min(shard, reps - first),
        firstRep: first,
        c4Bytes,
        config,
      });
      adopted.push(...part.adopted_reps);
      opts.progress?.(`false_adopt ${key} ${first + part.reps}/${reps}`);
    }
    const batches = batchCounts({ reps, first_rep: 0, adopted_reps: adopted });
    if (batches !== null) batchOver = (batchOver ?? 0) + batches.over;
    const scored = { adopted: adopted.length, cp_upper: clopperPearsonUpper(adopted.length, reps) };
    if (scenario.name === 'strict_null') {
      strict = scored;
      continue;
    }
    // 全链只重走生效的候选(逐候选随机源只由 (seed, 序号) 决定,与上面的判定是同一批)
    let rolledBack = 0;
    for (const rep of adopted)
      if (runChainCandidate({ spec, seed, c4Bytes, config }, rep) === 'stable_rolled_back')
        rolledBack += 1;
    hidden.push({ rr: scenario.rr, ...scored, rolled_back: rolledBack });
    opts.progress?.(`chain ${key} ${adopted.length}/${adopted.length}`);
  }
  if (strict === null) return null;
  return { block: { reps, strict_null: strict, hidden_harm: hidden }, batchOver };
}

/** `AnalysisInputError` = 输入不足以算这一段 → `null`;其它错误照常抛 */
function orMissing<T>(run: () => T): T | null {
  try {
    return run();
  } catch (e) {
    if (e instanceof AnalysisInputError) return null;
    throw e;
  }
}

const clamp = (v: number | null): number | null =>
  v === null ? null : Math.min(1, Math.max(-1, v));

export function buildCalibReport(inputs: CalibInputs, opts: BuildOptions): RsiCalibReport {
  const { scale } = opts;
  const { history, c4Bytes, c6Complete } = inputs;
  const simulable = history !== null && c4Bytes !== null && c6Complete !== null;

  opts.progress?.('label');
  const label =
    inputs.label === null
      ? null
      : orMissing(() =>
          assessLabelValidity(inputs.label as LabelInput, {
            permutations: scale.permutations,
            random: seededRandom(`${RSI_CALIB_SEED_NAMESPACE}:label`),
          }),
        );
  opts.progress?.('missingness');
  const missing =
    inputs.missingness === null
      ? null
      : orMissing(() =>
          assessMissingness(inputs.missingness as readonly C6Line[], {
            permutations: scale.permutations,
            random: seededRandom(`${RSI_CALIB_SEED_NAMESPACE}:missingness`),
          }),
        );

  opts.progress?.('power');
  const study = simulable
    ? powerStudy(history, {
        assumptions: { c4Bytes, c6Complete },
        reps: scale.reps,
        config: {
          permutations: scale.permutations,
          ...(scale.lookEvery === undefined ? {} : { lookEvery: scale.lookEvery }),
        },
      })
    : null;
  const sim =
    study === null || !simulable ? null : falseAdopt(history, study, c4Bytes, c6Complete, opts);

  const details: CalibDetails = {
    record_period: {
      start_at: inputs.record.start_at,
      utc_days: inputs.record.utc_days,
      observed_sessions: inputs.record.observed_sessions,
      random_days: inputs.record.random_days,
      breaker_clean: inputs.record.breaker_clean,
    },
    false_adopt: sim?.block ?? null,
    power: (study?.clusters ?? []).map((c) => {
      // R21-25.4:ok ⇒ 每组会话数达到门槛;达不到的不外推
      const ok = c.status === 'ok' && c.arm_sessions >= RSI_CALIB_MIN_CLUSTER_SESSIONS;
      return {
        cluster: c.cluster,
        overlaps_preset: c.overlaps_preset,
        sessions_per_arm: c.arm_sessions,
        status: ok ? ('ok' as const) : ('insufficient_history' as const),
        mde_rr: ok ? c.mde_rr : null,
        power_at_target_rr: ok ? c.power_at_target_rr : null,
      };
    }),
    noninferiority: study?.noninferiority ?? null,
    label: {
      conclusion: label?.conclusion ?? null,
      negative_control_sig_share: label?.negative_control.sig_share ?? null,
      split_spearman: clamp(label?.split.spearman ?? null),
    },
    missingness: { conclusion: missing?.conclusion ?? null, p: missing?.p ?? null },
  };
  const criteria = deriveCriteria(details, {
    fullScale: isFullScale(scale),
    appendixComplete: opts.appendixComplete ?? APPENDIX_COMPLETE,
    batchOver: sim?.batchOver ?? null,
    recordKnown: inputs.record.known,
  });
  return RsiCalibReportSchema.parse({
    schema_version: 1,
    calib_version: RSI_CALIB_VERSION,
    generated_at: opts.now.toISOString(),
    ...conclude(criteria, details),
    seed_namespace: RSI_CALIB_SEED_NAMESPACE,
    ...details,
    criteria,
    would_adopt: null,
    model_boundary: [...SIM_MODEL_BOUNDARIES],
  });
}
