/**
 * 合成批计划的**唯一**构造点(CONTRACT §19.25 / §19.24a):`kw eval-judge --estimate`(落盘估算)与 `verifyBatchBudget`(G9 位置的重算)
 * 都从冻结对集经本模块算出 `QualityPlan` / `SmokePlan`——同源是核心不变量(估算报告里的摘要与重算摘要同函数产出,M-BATCHQUOTA-PLAN-SAME-SOURCE)。
 * 纯函数、零 IO:对集由调用方读好传入;输入上界来自不经适配器的 `wireInputUpperBound`;不读任何环境变量。
 */
import { httpWireVersion } from '../adapters/codecs.js';
import { roleModelNames, wireInputUpperBound } from '../adapters/wire-bound.js';
import type { ValidatedConfig } from '../config/types.js';
import { pairRequestOf, pairsDeclareSubject } from '../eval/judge-pairs.js';
import type { JudgePair } from '../eval/judge-pairs.js';
import { judgePromptOf, judgeUser, VERIFY_OUTPUT_CAP } from '../model/judge.js';
import { KwError } from '../ports/errors.js';
import { qualityPlanOf, smokePlanOf } from '../realcorpus/synthetic-plan.js';
import type { QualityPlan, SmokePlan } from '../realcorpus/synthetic-plan.js';

export type SyntheticModelCfg = Pick<
  ValidatedConfig['model'],
  'adapter' | 'protocol' | 'models' | 'retry'
>;

/** 协议版本、判定模型(请求体里编码的模型名,只取 verify)与运行期模型名表(三个角色名,与适配器同源):适配器 / 模型表不合格 -> `E_CONFIG`(先于任何读取)。 */
export function syntheticWireOf(model: SyntheticModelCfg): {
  wire: string;
  verifyModel: string;
  boundModels: string[];
  retryMax: number;
} {
  const adapterId = model.adapter;
  if (adapterId !== 'gateway' && adapterId !== 'claude-api')
    throw new KwError('E_CONFIG', { path: 'model.adapter', reason: 'wire_version' });
  const models = model.models;
  if (models === undefined)
    throw new KwError('E_CONFIG', { path: 'model.models', reason: 'missing' });
  return {
    wire: httpWireVersion(adapterId, model.protocol),
    verifyModel: models.verify,
    boundModels: roleModelNames(models),
    retryMax: model.retry.max_attempts,
  };
}

/** 计划与预检共用的入参(必带 `boundModels`:类型层强制调用方给,来自 `syntheticWireOf`)。 */
export type SyntheticPlanInput = {
  wire: string;
  verifyModel: string;
  /** 运行期模型名表(必带;类型层强制调用方给,来自 `syntheticWireOf`):输入上界取表内最长名,不低于运行期每笔预留。 */
  boundModels: readonly string[];
  retryMax: number;
  pairs_sha256: string;
  pairs: readonly JudgePair[];
};

/** 每一对的输入上界:与真发送同一请求构造(`judgeUser` + `judgePromptOf`)、同一上界公式;模型名表 = 运行期三个角色名(extract / curate 名更长时,只取 verify 会让估算低于真实预留)。 */
function inputBoundsOf(i: Pick<SyntheticPlanInput, 'wire' | 'boundModels' | 'pairs'>): number[] {
  const { system } = judgePromptOf(pairsDeclareSubject(i.pairs));
  return i.pairs.map((p) =>
    // MUTATION-ANCHOR: M-WIRE-BOUND-ROLES(改回只取 verify 名 -> 长 extract / curate 名用例上界偏小红)
    wireInputUpperBound(i.wire, i.boundModels, {
      system,
      user: judgeUser(pairRequestOf(p)),
    }),
  );
}

/**
 * 单笔调用的最大预留(= 最大输入上界 + 输出上限):合成批配置预检用它核 `call_max_tokens`(CONTRACT §19.26-w6)。
 * 与 `syntheticPlansOf` 共用同一份 `inputBoundsOf`,预检数值与计划里的上界不可能各算一套。
 */
export function maxCallBoundOf(
  i: Pick<SyntheticPlanInput, 'wire' | 'boundModels' | 'pairs'>,
): number {
  return Math.max(...inputBoundsOf(i)) + VERIFY_OUTPUT_CAP;
}

export function syntheticPlansOf(i: SyntheticPlanInput): {
  quality: QualityPlan;
  smoke: SmokePlan;
} {
  const bounds = inputBoundsOf(i);
  const common = {
    pairs_sha256: i.pairs_sha256,
    wire_version: i.wire,
    judge_prompt_version: judgePromptOf(pairsDeclareSubject(i.pairs)).version,
    model: i.verifyModel,
    output_cap: VERIFY_OUTPUT_CAP,
    retry_max_attempts: i.retryMax,
  };
  const quality = qualityPlanOf({
    ...common,
    calls: i.pairs.length,
    input_tokens: bounds.reduce((a, b) => a + b, 0),
  });
  // 冒烟只发 1 次调用,发哪一对不由计划决定 -> 输入上界取全对集的最大值(不低于任何一对的实际上界)
  const smoke = smokePlanOf({ ...common, calls: 1, input_tokens: Math.max(...bounds) });
  return { quality, smoke };
}
