import type { FactRecord } from '../render/types.js';
import { normalizeKey } from '../util/norm.js';
import { citationHolds } from './answerer.js';
import type { SnapshotBytes } from './answerer.js';
import type { Evidence } from './arms.js';
import type { CurrentState } from './classify.js';

/** 判分侧端口 1:独立重解析引用(不信臂的自报)。 */
export interface CitationChecker {
  supports(ev: Evidence, value: string): Promise<boolean>;
}
/** 判分侧端口 2:独立判定「该键的事实是否在被测 wiki 里」。 */
export interface FactOracle {
  present(fact_key: string): Promise<boolean>;
  /** 口径 v2:键与作用域的现行状态;v2 的 wiki 臂判分必须带它(缺 -> 拒绝评测)。 */
  current?(fact_key: string, scope?: string): Promise<CurrentState>;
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
  let records: Promise<FactRecord[]> | undefined;
  return {
    async current(fact_key, scope) {
      const parts = fact_key.split('/');
      // 键形状不对 -> 无从核对,按「有现行」判(拒答不宽免)
      if (parts.length !== 3) return 'current';
      const [type, key, attr] = parts as [string, string, string];
      records ??= release.readAllFacts().then((all) => Object.values(all));
      const want = `k:${normalizeKey(key)}`;
      const hit = (await records).filter(
        (f) =>
          f.entity.type === type &&
          f.entity.key === want &&
          f.attribute === attr &&
          // MUTATION-ANCHOR: M-CURRENT-SCOPE(忽略冻结作用域 / 不写作用域时只看首个)
          (scope === undefined || f.scope === scope),
      );
      // MUTATION-ANCHOR: M-CURRENT-ROW(退化成「键存在即有现行」)
      if (hit.some((f) => f.rows.some((r) => r.status === 'current'))) return 'current';
      // MUTATION-ANCHOR: M-CURRENT-CONFLICT(冲突事实的拒答被当作「无现行」宽免)
      if (hit.some((f) => f.outcome === 'conflict' || f.rows.some((r) => r.status === 'conflict')))
        return 'conflict';
      // MUTATION-ANCHOR: M-CURRENT-INCONSISTENT
      return hit.some((f) => f.outcome === 'current') ? 'current' : 'none';
    },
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
