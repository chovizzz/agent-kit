import type { DenyLayer, ModelPipeline } from '../ports/model.js';
import type { Curator, FactSummary } from '../render/types.js';
import { canonicalJson, sha256Hex } from '../util/hash.js';

export const CURATE_SYSTEM = [
  'kw curate v1. Order the facts for reading. Return JSON only: {"order":["<fact_id>",...]}.',
  'Only fact ids from the input may appear; page text is produced by code, not by you.',
].join('\n');

/** 整理器 user 部分(估算与真实调用共用)。 */
export const curateUser = (facts: readonly FactSummary[]): string => canonicalJson(facts);

export type ModelCuratorDeps = {
  pipeline: ModelPipeline;
  buildId: string;
  categories: string[];
  maxOutputTokens: number;
};

/**
 * 经 ModelPipeline 的整理器(§10.1):只返回 fact_id[];任何失败 / 畸形 = 空序(Renderer 回落到确定性默认序)。
 * 预算 / 审批拒绝记入 denied(发布前由 BudgetGate.verdict 以 denied_phase 否决)。
 */
export function createModelCurator(d: ModelCuratorDeps): Curator & { denied: DenyLayer[] } {
  const denied: DenyLayer[] = [];
  return {
    denied,
    async order(facts): Promise<string[]> {
      if (facts.length === 0) return [];
      const user = curateUser(facts);
      const r = await d.pipeline.call(
        {
          purpose: 'curate',
          system: CURATE_SYSTEM,
          user,
          max_output_tokens: d.maxOutputTokens,
          call_id: `c-${sha256Hex(user).slice(0, 24)}`,
        },
        { buildId: d.buildId, categories: d.categories },
      );
      if (r.kind === 'denied') {
        denied.push(r.layer);
        return [];
      }
      const text = r.kind === 'ok' ? r.text : r.kind === 'usage_unknown' ? r.text : undefined;
      if (text === undefined) return [];
      try {
        const j = JSON.parse(text) as { order?: unknown };
        if (!Array.isArray(j.order) || !j.order.every((x) => typeof x === 'string')) return [];
        return j.order as string[];
      } catch {
        return [];
      }
    },
  };
}
