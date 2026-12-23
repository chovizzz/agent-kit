import { Automaton, Budget, DEFAULT_DFA_CACHE_BYTES, type CacheStats } from './automaton.js';
import { createRuleSet, type LeakRuleTable, type RuleSet } from './rules.js';
import type { PatternSpec } from './variants.js';

const PLACEHOLDER = '[LeakMatcher]';

/** 一次扫描流:逐块喂字节,跨块状态由流持有;`offset` 是整条流内的字节位置。 */
export interface MatchStream {
  feed(chunk: Uint8Array): void;
  end(): void;
}

export type HitSink = (ruleId: string, offset: number) => void;

/**
 * 词匹配 + 通用规则的合并匹配器。
 * 两个自动机:`exact` 区分大小写;`fold` 的输入按 ASCII 折叠为小写(模式已是小写)。
 * 在原始字节上做,不先解码;状态在流里,所以任意切块的结果相同。
 */
export class LeakMatcher {
  readonly #exact: Automaton;
  readonly #fold: Automaton;
  readonly #rules: RuleSet;
  readonly #budget: Budget;

  /**
   * `specs` 可以是惰性序列:边生成边编译,不先把所有变体物化。两个预算分开:`cap` 是编译出的 NFA 节点总数上限(两台自动机合计),
   * 编译过程中随时拦住;`dfaCacheBytes` 是扫描期 DFA 状态缓存的字节上限(超了清空重建,不拒扫)。
   */
  constructor(
    specs: Iterable<PatternSpec>,
    cap: number,
    ruleTable?: LeakRuleTable,
    dfaCacheBytes: number = DEFAULT_DFA_CACHE_BYTES,
  ) {
    this.#budget = new Budget(cap);
    const half = Math.floor(dfaCacheBytes / 2); // 两台各取一半预算;单台允许保留一个超预算状态
    this.#exact = new Automaton(this.#budget, half);
    this.#fold = new Automaton(this.#budget, half);
    for (const s of specs) (s.fold ? this.#fold : this.#exact).add(s.rule_id, s.expr);
    this.#exact.seal();
    this.#fold.seal();
    this.#rules = createRuleSet(ruleTable);
    Object.freeze(this); // 实例与原型都冻结:拿到句柄的调用方改不了匹配行为(见文件末)
  }

  get nodeCount(): number {
    return this.#budget.nodes;
  }

  /** 两台自动机的 DFA 缓存计量(测试与计数用;只含数字)。 */
  cacheStats(): readonly CacheStats[] {
    return [this.#exact.cacheStats, this.#fold.cacheStats];
  }

  /** `builtin` 为真时同时跑通用规则(`words+builtin` 档);否则只做词匹配。 */
  stream(onHit: HitSink, builtin: boolean): MatchStream {
    const exact = this.#exact;
    const fold = this.#fold;
    const rules = builtin ? this.#rules.instantiate() : null;
    // MUTATION-ANCHOR: M-LEAK-CHUNK-STATE(自动机状态 / 偏移必须跨块保留)
    let s1 = exact.start;
    let s2 = fold.start;
    let off = 0;
    return {
      feed(chunk: Uint8Array): void {
        for (let i = 0; i < chunk.length; i++, off++) {
          const b = chunk[i] as number;
          s1 = exact.step(s1, b);
          const a1 = s1.acc;
          for (let k = 0; k < a1.length; k++) onHit(a1[k] as string, off);
          s2 = fold.step(s2, b >= 0x41 && b <= 0x5a ? b + 32 : b);
          const a2 = s2.acc;
          for (let k = 0; k < a2.length; k++) onHit(a2[k] as string, off);
          if (rules !== null) rules.feed(b, off, onHit);
        }
      },
      end(): void {
        if (rules !== null) rules.end(onHit);
      },
    };
  }

  toJSON(): string {
    return PLACEHOLDER;
  }
  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return PLACEHOLDER;
  }
}

Object.freeze(LeakMatcher.prototype);
