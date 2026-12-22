import { extractSystemOf } from '../../src/model/extract.js';
import type { ExtractPromptCfg } from '../../src/model/extract.js';

/** 合成配置视图:一个实体类型 + 五种 statement_type;只给测试里「需要一份抽取系统提示词」的地方用。 */
export const FIXTURE_PROMPT_CFG: ExtractPromptCfg = {
  entity_types: {
    service: {
      label: 'Service',
      key: { pattern: '^[a-z][a-z0-9-]*$', normalize: 'none' },
      attributes: ['opens', 'owner'],
    },
  },
  statement_types: ['status', 'decision', 'reason', 'pitfall', 'location'],
};

export const EXTRACT_SYSTEM = extractSystemOf(FIXTURE_PROMPT_CFG);
