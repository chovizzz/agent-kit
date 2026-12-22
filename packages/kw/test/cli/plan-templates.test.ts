import { describe, expect, it } from 'vitest';
import { buildPlanFromEstimate } from '../../src/cli/real-estimate.js';
import type { ValidatedConfig } from '../../src/config/types.js';
import { extractPromptCfgOf, extractSystemOf } from '../../src/model/extract.js';
import { JUDGE_SYSTEM } from '../../src/model/judge.js';
import { sha256Hex } from '../../src/util/hash.js';
import { BASE_YAML, cfgEnv, patch } from '../helpers/cfg-env.js';

const LOCK = 'a'.repeat(64);
/** 估算数值固定:两份计划只在配置(实体表)上不同 */
const EST = {
  calls: { extract: 3, verify: 5 },
  extract_tokens: 1000,
  verify_tokens: 2000,
} as unknown as Parameters<typeof buildPlanFromEstimate>[4];

async function cfgWith(yaml: string): Promise<ValidatedConfig> {
  const c = await cfgEnv().validate(yaml);
  // 计划要求模型表;基准配置是 fake 适配器,这里只补模型名(不影响提示词)
  return {
    ...c,
    model: { ...c.model, models: { extract: 'm-x', verify: 'm-v', curate: 'm-c' } },
  } as ValidatedConfig;
}

describe('运行计划绑定按配置生成的提示词(templates_sha256)', () => {
  it('计划里的模板摘要恰等于同一配置生成的抽取提示词与核对提示词的 sha256', async () => {
    const c = await cfgWith(BASE_YAML);
    const plan = buildPlanFromEstimate(c, LOCK, 'gateway', 'w1', EST);
    expect(plan.templates_sha256.extract).toBe(sha256Hex(extractSystemOf(extractPromptCfgOf(c))));
    expect(plan.templates_sha256.verify).toBe(sha256Hex(JUDGE_SYSTEM));
  });
  it('只改实体表(估算数值相同)-> 抽取模板摘要随之改变,签过的计划不能沿用', async () => {
    const a = await cfgWith(BASE_YAML);
    const b = await cfgWith(
      patch('attributes: [status, owner]', 'attributes: [status, owner, due]'),
    );
    const pa = buildPlanFromEstimate(a, LOCK, 'gateway', 'w1', EST);
    const pb = buildPlanFromEstimate(b, LOCK, 'gateway', 'w1', EST);
    expect(pa.templates_sha256.extract).not.toBe(pb.templates_sha256.extract);
    expect(pa.templates_sha256.verify).toBe(pb.templates_sha256.verify);
  });
  it('只改 statement_type 白名单(估算数值相同)-> 抽取模板摘要随之改变', async () => {
    const a = await cfgWith(BASE_YAML);
    const b = await cfgWith(
      patch(
        'egress:\n  allow_categories: [docs]',
        'egress:\n  allow_categories: [docs]\n  statement_types: [status, decision]',
      ),
    );
    expect(b.egress.statement_types).toEqual(['status', 'decision']);
    expect(a.egress.statement_types).not.toEqual(b.egress.statement_types);
    const pa = buildPlanFromEstimate(a, LOCK, 'gateway', 'w1', EST);
    const pb = buildPlanFromEstimate(b, LOCK, 'gateway', 'w1', EST);
    expect(pa.templates_sha256.extract).not.toBe(pb.templates_sha256.extract);
    expect(pa.templates_sha256.verify).toBe(pb.templates_sha256.verify);
  });
});
