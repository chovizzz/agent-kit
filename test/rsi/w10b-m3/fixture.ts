/**
 * W10b M3 夹具:`makeGrowthReaders` 的全绿事实源(逐项可覆盖)。假件遵守同一份契约:读失败 = 抛错或拒绝,绝不返回放行的默认值。
 * 不调用被测的判定;期望值由测试自己写。
 */
import { RSI_ASSEMBLY_CAPS } from '../../../src/contracts/rsi-phase-caps.js';
import type { GrowthReaderSources } from '../../../src/rsi/personal/growth/readers.js';
import { newRoundFacts } from '../../../src/rsi/personal/growth/round-facts.js';

export const ALL_CAPS: ReadonlySet<string> = new Set<string>(RSI_ASSEMBLY_CAPS);

export function greenSources(over: Partial<GrowthReaderSources> = {}): GrowthReaderSources {
  return {
    phase: 2,
    wired: ALL_CAPS,
    roundFacts: newRoundFacts(),
    l0Due: true,
    s0Clean: true,
    config: async () => ({ trusted: true, autoEnabled: true, confirmed: true }),
    state: async () => ({ valid: true, paused: false, flags: false }),
    repo: async () => ({ ok: true }),
    barrier: async () => ({ ok: true }),
    purgeJournalPresent: async () => false,
    judge: { slot: null, readRecord: async () => null },
    extra: { check: async () => ({ ok: true }) },
    externalVeto: async () => ({ vetoed: false }),
    locks: async () => undefined,
    ...over,
  };
}
