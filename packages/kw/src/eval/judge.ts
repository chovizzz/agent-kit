import type { FactRecord } from '../render/types.js';
import { normalizeKey } from '../util/norm.js';
import { citationHolds } from './answerer.js';
import type { SnapshotBytes } from './answerer.js';
import type { Evidence } from './arms.js';

/** 判分侧端口 1:独立重解析引用(不信臂的自报)。 */
export interface CitationChecker {
  supports(ev: Evidence, value: string): Promise<boolean>;
}
/** 判分侧端口 2:独立判定「该键的事实是否在被测 wiki 里」。 */
export interface FactOracle {
  present(fact_key: string): Promise<boolean>;
}
export type ArmJudge = { citations: CitationChecker; facts: FactOracle };

/** wiki 引用:证据区间对冻结快照字节重解析,区间内须含声明值;无证据 = 不成立;任一条不成立即不成立。 */
export function wikiCitations(bytes: SnapshotBytes): CitationChecker {
  return {
    async supports(ev, value) {
      // MUTATION-ANCHOR: M-SCORE-CITE-INDEPENDENT
      if (ev.kind !== 'wiki' || ev.items.length === 0) return false;
      for (const item of ev.items) if (!(await citationHolds(item, value, bytes))) return false;
      return true;
    },
  };
}

/** 原文引用:引文必须逐字出现在冻结语料的该文件里,且引文含声明值。 */
export function rawCitations(corpus: ReadonlyMap<string, string>): CitationChecker {
  return {
    async supports(ev, value) {
      if (ev.kind !== 'raw' || value === '') return false;
      const text = corpus.get(ev.path);
      return text !== undefined && ev.quote.includes(value) && text.includes(ev.quote);
    },
  };
}

/** 被测 wiki 的事实在场判定:一次 `readAllFacts()`(摘要核对后)得到键集,按 `<type>/<显示键>/<attr>` 查。 */
export function releaseFactOracle(release: {
  readAllFacts(): Promise<Record<string, FactRecord>>;
}): FactOracle {
  let keys: Promise<Set<string>> | undefined;
  return {
    async present(fact_key) {
      const parts = fact_key.split('/');
      if (parts.length !== 3) return false;
      keys ??= release
        .readAllFacts()
        .then(
          (all) =>
            new Set(
              Object.values(all).map((f) => `${f.entity.type}|${f.entity.key}|${f.attribute}`),
            ),
        );
      // MUTATION-ANCHOR: M-SCORE-FACT-ORACLE
      return (await keys).has(
        `${parts[0] as string}|k:${normalizeKey(parts[1] as string)}|${parts[2] as string}`,
      );
    },
  };
}

/** 对照臂读的是原文,没有「wiki 丢事实」的概念:恒在场(拒答则按 kind_mismatch 判)。 */
export const alwaysPresent: FactOracle = { present: () => Promise.resolve(true) };
