/**
 * `SignalClassifier` 的生产适配器(D3d Seg C;W0-40 第 9 条)。信号 → `project_key` → 统一分类器(`rsi/attribution.ts`,经注入的 `classifyKey`)的 P / X / U:
 *  - `P` → `{ excluded: false, attribution: 'collecting' }`;
 *  - `X`(命中排除,R20-4.4)→ `{ excluded: true, attribution: 'other' }`;
 *  - `U`(索引缺失 / 盐不符 / 根已变,R20-4.3)→ `{ excluded: false, attribution: 'unknown' }`(G0 `g0_attribution_unknown`)。
 * 不缓存、不吞错:`classifyKey` 读失败原样抛(`facts-provider` 的 `guarded` 映射为 `null` → 闸 `internal`;`RsiLockError` 原样传播);分类器返回 P / X / U 以外的值 → 抛(不当作任何一类)。
 */
import type { Signal } from '../../../contracts/signal.js';
import type { SignalClassifier } from './facts-ports.js';

export type KeyClassOf = (projectKey: string) => Promise<'P' | 'X' | 'U'>;

export class ClassifierReadError extends Error {
  readonly code = 'RSI_CLASSIFIER_READ';
  constructor(what: string) {
    super(`classifier: ${what}`);
  }
}

export function makeSignalClassifier(d: { classifyKey: KeyClassOf }): SignalClassifier {
  return {
    async classify(signal: Signal) {
      const c = await d.classifyKey(signal.project_key);
      switch (c) {
        case 'P':
          return { excluded: false, attribution: 'collecting' };
        case 'X':
          return { excluded: true, attribution: 'other' };
        case 'U':
          return { excluded: false, attribution: 'unknown' };
        default:
          throw new ClassifierReadError('bad_class');
      }
    },
  };
}
