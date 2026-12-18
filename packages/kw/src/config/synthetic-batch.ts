/**
 * `egress.synthetic_batch` 配置块的**形状**校验(CONTRACT §19.25,S5.2c-2)。
 * 键集严格 = {`acceptance_record`:{path}, `budget_confirmation`:{path}};与 `corpus` 取值无关。
 * **只验形状**:`path` 为规范绝对路径字面;**不 stat、不打开、不读**这两个文件——它们在估算报告交 owner、owner 定数值并签发之前
 * 必然尚未存在,校验若要求存在就是死锁。存在性与内容校验属 S5.2c-1 的 `verifyBatchBudget`。
 * 缺键 -> `E_CONFIG_HALF`;未知键 / 形状不符 -> `E_CONFIG`(同 `egress.real_corpus` 的口径,共用同一套严格键集函数)。
 */
import { KwError } from '../ports/errors.js';
import { exact, pathOnly } from './real-corpus.js';

export type SyntheticBatchCfg = {
  acceptance_record: { path: string };
  budget_confirmation: { path: string };
};

export function parseSyntheticBatchBlock(
  raw: unknown,
  base = 'egress.synthetic_batch',
): SyntheticBatchCfg {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    throw new KwError('E_CONFIG', { path: base, reason: 'not_a_map' });
  const o = raw as Record<string, unknown>;
  // MUTATION-ANCHOR: M-SYNBATCH-CONFIG-KEYSET(键集放宽:缺键 / 多键不拒 -> 形状用例红)
  exact(o, base, ['acceptance_record', 'budget_confirmation']);
  return {
    acceptance_record: pathOnly(o['acceptance_record'], `${base}.acceptance_record`),
    budget_confirmation: pathOnly(o['budget_confirmation'], `${base}.budget_confirmation`),
  };
}
