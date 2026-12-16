import type { ValidatedConfig } from '../config/types.js';
import { KwError } from '../ports/errors.js';

/**
 * `model.models.answer`(CONTRACT §19.16 续):评测答题用的模型名,**可选键**(只增;旧配置不含它也照常可读)。
 * 缺省**不推断**:评测配置缺它 -> `E_CONFIG_HALF`(不回退到 `verify`,否则答题模型随判定器模型悄悄变化)。
 */
export function requireAnswerModel(cfg: Pick<ValidatedConfig, 'model'>): string {
  const m = cfg.model.answer_model;
  if (m === undefined) throw new KwError('E_CONFIG_HALF', { missing: 'model.models.answer' });
  return m;
}

/**
 * 答题模型必须等于冻结评测锁里的 `arms.model_id`(两臂同模型的出厂声明,§18.4):不等 -> `E_EVAL_ARMS{reason:'model', part:'lock'}`。
 * 相等才是后续「账本行身份与锁推导值相等」(`proveSameModel`)的前提。
 */
export function assertAnswerModelMatchesLock(
  cfg: Pick<ValidatedConfig, 'model'>,
  lockModelId: string,
): string {
  const m = requireAnswerModel(cfg);
  // MUTATION-ANCHOR: M-S53B3-ANSWER-MODEL-LOCK(不核与锁的相等 -> 配置里的答题模型可以与冻结锁声明的两臂模型不同)
  if (m !== lockModelId) throw new KwError('E_EVAL_ARMS', { reason: 'model', part: 'lock' });
  return m;
}
