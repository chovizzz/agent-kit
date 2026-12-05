/**
 * `FactsProvider` 的生产组合工厂(D3c;W0-35〔占位号〕第 1 条;设计稿 v4 §2.1 / §4.2):在窄只读端口(`FactsReaders`,生产适配器见同目录 `head-atom-reader.ts` /
 * `taint-inputs-reader.ts` 与 `store/effects-ledger-reader.ts`)之上,每次调用**按操作级能力快照**决定是否给 `blacklisted` 近似匹配:
 *  - 能力 `ready`(`NearFpCapabilitySource.snapshot()` 恰取一次):`near = {hasher, threshold}`,近似指纹项按阈值匹配;
 *  - 其余(`unwired` / `key_unavailable` / `algo_unfrozen`)或快照读失败:`near = undefined` → **只做精确匹配**(`fp_hmac` / `content_sha256` / `candidate_id`);
 *    `near_fp = []` 的旧项在任何情况下都只精确匹配(`facts-pure.ts` 的 `blacklistedOf`;「近似保护只对 `ready` 之后产生的否决生效」)。
 *    近似匹配缺席不放行增影响:`nearFpCapability() != 'ready'` 时增影响 op 本身被 guard 拒绝(D2),此处只是不假装有近似保护。
 * `RsiLockError` 原样传播。`holdFacts()`:`budget_high_legacy` / `cost_high_legacy` 恒 `unavailable`(V1 事实源未查到,v4 §1 #7 已定),并把「部分触发器」经可选日志端口记一笔
 * (`triggers_partial`;日志失败不影响返回,**不放行也不拒绝**增影响——只是少一道熔断)。
 * 本文件**生产未接线**(装配进 `StepDeps`、置能力键 `facts_provider_complete` 归 D3d)。
 */
import { RsiLockError } from '../../lock-error.js';
import { assertNearThreshold, NEAR_ALGO, type NearHasher } from '../fp/near-algo.js';
import type { NearFpCapabilitySource } from '../fp/near-capability.js';
import { makeFactsProvider } from './facts-provider.js';
import { holdFactsLegacy } from './facts-pure.js';
import type { FactsProviderD1a, FactsReaders } from './facts-ports.js';

export interface ProductionFactsDeps {
  readers: FactsReaders;
  fingerprint(canonicalBody: string): string;
  now(): Date;
  /** 近似匹配的装配:缺省 = 永远只精确匹配 */
  near?: {
    capability: NearFpCapabilitySource;
    /** 与 `producer` 同一把 `fp.key` 构造 */
    hasher: NearHasher;
    /** 缺省 `NEAR_ALGO.threshold`(草案值;冻结归 D3-nf) */
    threshold?: number;
  };
  /** `holdFacts()` 每次调用记一笔 `triggers_partial`;抛错被吞(日志不得影响判定) */
  onTriggersPartial?: (codes: readonly ['budget_high_legacy', 'cost_high_legacy']) => void;
}

export function makeProductionFactsProvider(d: ProductionFactsDeps): FactsProviderD1a {
  // 阈值在构造时校验(同 `makeFactsProvider`):畸形配置不能被每次调用的读失败 `null` 吞掉
  if (d.near !== undefined) assertNearThreshold(d.near.threshold ?? NEAR_ALGO.threshold);
  const nearOf = async (): Promise<{ hasher: NearHasher; threshold: number } | undefined> => {
    if (d.near === undefined) return undefined;
    let ready: boolean;
    try {
      ready = (await d.near.capability.snapshot()).state === 'ready';
    } catch (e) {
      if (e instanceof RsiLockError) throw e;
      return undefined;
    }
    return ready
      ? { hasher: d.near.hasher, threshold: d.near.threshold ?? NEAR_ALGO.threshold }
      : undefined;
  };
  const inner = async (): Promise<FactsProviderD1a> => {
    const near = await nearOf();
    return makeFactsProvider({
      readers: d.readers,
      fingerprint: d.fingerprint,
      now: d.now,
      ...(near !== undefined ? { near } : {}),
    });
  };
  return {
    gateFacts: async (rec, wc) => (await inner()).gateFacts(rec, wc),
    promoteFacts: async (rec, wc) => (await inner()).promoteFacts(rec, wc),
    holdFacts() {
      try {
        d.onTriggersPartial?.(['budget_high_legacy', 'cost_high_legacy']);
      } catch {
        // 日志失败不影响判定
      }
      return holdFactsLegacy();
    },
  };
}
