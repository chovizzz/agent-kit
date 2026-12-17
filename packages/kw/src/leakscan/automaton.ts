import type { Expr } from './variants.js';
import { leakFail } from './types.js';

/**
 * 多模式字节自动机(Aho–Corasick 的等价物,不拼正则):
 *  - NFA 由「字节 trie + 选择汇合(ε 边)」构成,公共前缀共享;选择点只增加常数个状态,不枚举组合;
 *  - 匹配用惰性 DFA(状态 = NFA 状态集合,恒含根,即无锚搜索);转移按需计算并缓存;
 *  - 编译状态数(NFA 节点)受总预算限制,超出 -> `limit`(失败,不截断);
 *  - **DFA 缓存按内存估算计量**(成员数组 + 键 + 整行转移表 + 接受表,见 `stateCost`),超出固定预算就**整体清空缓存**后从当前成员集合继续
 *    (RE2 的做法):清空不失败、不改变匹配结果。
 * 流持有的状态是**状态对象**(自带成员集合与代次),不是缓存里的编号:清空后旧对象仍然有效,
 * 下一步发现它的代次过期,就从它自己的成员集合重新算出目标并登记进新一代缓存。所以允许多个流并存,一个流触发的清空不影响其他流的结果。
 * 清空时把缓存里每个状态的转移表置空(旧对象之间的引用链随之断开,否则流手里的一个旧状态会把整张旧图留在内存里)。
 */
const ROOT = 0;

/**
 * 缓存默认预算(两台自动机各取一半);可被调用方收紧,不能放宽。约束的是**当前代缓存的估算登记量**:每台
 * `bytes <= max(半份预算, 单个状态的量)`(至少留得下一个状态);不含流手里的旧状态、起始状态的一份引用与计算中的临时集合。
 */
export const DEFAULT_DFA_CACHE_BYTES = 64 * 2 ** 20;

/**
 * 单个 DFA 状态的内存估算(字节;估算不是精确堆占用,但同一口径用于计量与测试):
 * 对象 + 编号表项 + 键表项 + 整行转移表(256 × Int32 + 头)+ 成员数组头 + 键串头 + 接受表头 = 固定部分;
 * 成员数组(4 字节 / 项)与键串(4 字节 / 项,latin1)各 4 × n,接受表 8 字节 / 项。
 */
const STATE_BASE_BYTES = 1416;
export const stateCost = (members: number, accepts: number): number =>
  STATE_BASE_BYTES + 8 * members + 8 * accepts;

function grow<T extends Int32Array | Uint8Array>(a: T, need: number, mk: (n: number) => T): T {
  if (need <= a.length) return a;
  const b = mk(Math.max(need, a.length * 2, 64));
  b.set(a);
  return b;
}

/** 编译状态的总预算(NFA 节点数):由同一个匹配器的全部自动机共享,上限是总量不是每台。 */
export class Budget {
  nodes = 0;
  constructor(readonly cap: number) {}
}

/** DFA 状态(流持有它;自带成员与代次,缓存清空后仍然有效)。`acc` 是到达该状态时命中的规则。 */
export class DfaState {
  /** 转移表(编号);缓存清空时置空,只在 `gen` 等于当前代时有意义。 */
  row: Int32Array | null;
  constructor(
    readonly members: Int32Array,
    readonly acc: readonly string[],
    readonly key: string,
    readonly gen: number,
    readonly id: number,
  ) {
    this.row = new Int32Array(256).fill(-1);
  }
}

export type CacheStats = {
  /** 当前计量值(估算字节)。 */
  readonly bytes: number;
  readonly cap: number;
  /** 见过的最大单个状态的估算字节。恒有 `bytes <= max(cap, max_state_bytes)`。 */
  readonly max_state_bytes: number;
  readonly clears: number;
  /** 当前缓存里的状态数。 */
  readonly states: number;
  /** 累计登记过的状态数(含被清空掉的)。 */
  readonly interned: number;
};

export class Automaton {
  #head = new Int32Array(64).fill(-1);
  #eb = new Uint8Array(64);
  #et = new Int32Array(64);
  #en = new Int32Array(64);
  #nodes = 1;
  #edges = 0;
  #eps = new Map<number, number[]>();
  #accept = new Map<number, number[]>();
  #ruleOf: string[] = [];
  readonly #budget: Budget;
  #sealed = false;

  // DFA 缓存(一代):清空即换代
  #gen = 0;
  #byId: DfaState[] = [];
  #byKey = new Map<string, DfaState>();
  #bytes = 0;
  #maxState = 0;
  #clears = 0;
  #interned = 0;
  readonly #dfaCap: number;
  #start: DfaState | null = null;

  constructor(budget: Budget, dfaCacheBytes: number) {
    this.#budget = budget;
    this.#budget.nodes++; // 根
    this.#dfaCap = dfaCacheBytes;
    Object.freeze(this);
  }

  get nodeCount(): number {
    return this.#nodes;
  }
  get patternCount(): number {
    return this.#ruleOf.length;
  }
  /** 起始状态(缓存清空后自动在新一代里重新登记)。 */
  get start(): DfaState {
    if (!this.#sealed) throw leakFail('internal');
    const st = this.#start;
    if (st !== null && st.gen === this.#gen) return st;
    const fresh = this.#intern(this.#closure([ROOT]));
    this.#start = fresh;
    return fresh;
  }
  get cacheStats(): CacheStats {
    return {
      bytes: this.#bytes,
      cap: this.#dfaCap,
      max_state_bytes: this.#maxState,
      clears: this.#clears,
      states: this.#byId.length,
      interned: this.#interned,
    };
  }

  #newNode(): number {
    if (this.#budget.nodes >= this.#budget.cap) throw leakFail('limit');
    this.#budget.nodes++;
    const n = this.#nodes++;
    this.#head = grow(this.#head, n + 1, (k) => new Int32Array(k).fill(-1));
    this.#head[n] = -1;
    return n;
  }

  #child(n: number, b: number): number {
    for (let e = this.#head[n] as number; e !== -1; e = this.#en[e] as number) {
      if (this.#eb[e] === b) return this.#et[e] as number;
    }
    const c = this.#newNode();
    const e = this.#edges++;
    this.#eb = grow(this.#eb, e + 1, (k) => new Uint8Array(k));
    this.#et = grow(this.#et, e + 1, (k) => new Int32Array(k));
    this.#en = grow(this.#en, e + 1, (k) => new Int32Array(k));
    this.#eb[e] = b;
    this.#et[e] = c;
    this.#en[e] = this.#head[n] as number;
    this.#head[n] = e;
    return c;
  }

  #build(n: number, e: Expr): number {
    if (e.t === 'lit') {
      let cur = n;
      for (const b of e.b) cur = this.#child(cur, b);
      return cur;
    }
    if (e.t === 'seq') {
      let cur = n;
      for (const it of e.items) cur = this.#build(cur, it);
      return cur;
    }
    const ends = [...new Set(e.opts.map((o) => this.#build(n, o)))];
    if (ends.length === 1) return ends[0] as number;
    const j = this.#newNode();
    for (const end of ends) {
      const l = this.#eps.get(end);
      if (l === undefined) this.#eps.set(end, [j]);
      else l.push(j);
    }
    return j;
  }

  add(ruleId: string, expr: Expr): void {
    if (this.#sealed) throw leakFail('internal');
    const idx = this.#ruleOf.length;
    this.#ruleOf.push(ruleId);
    const end = this.#build(ROOT, expr);
    const l = this.#accept.get(end);
    if (l === undefined) this.#accept.set(end, [idx]);
    else l.push(idx);
  }

  /** 完成编译;之后只能匹配。 */
  seal(): void {
    if (this.#sealed) return;
    this.#sealed = true;
    this.#start = this.#intern(this.#closure([ROOT]));
  }

  #closure(seed: Iterable<number>): number[] {
    const seen = new Set<number>();
    const stack: number[] = [];
    for (const s of seed) {
      if (!seen.has(s)) {
        seen.add(s);
        stack.push(s);
      }
    }
    while (stack.length > 0) {
      const n = stack.pop() as number;
      const out = this.#eps.get(n);
      if (out === undefined) continue;
      for (const m of out) {
        if (!seen.has(m)) {
          seen.add(m);
          stack.push(m);
        }
      }
    }
    return [...seen].sort((a, b) => a - b);
  }

  /** 整体清空缓存(换代):旧状态对象仍可用(自带成员),但其转移表被断开。 */
  #clear(): void {
    for (const st of this.#byId) st.row = null;
    this.#byId = [];
    this.#byKey.clear();
    this.#gen++;
    this.#bytes = 0;
    this.#clears++;
  }

  #intern(set: number[]): DfaState {
    const raw = Int32Array.from(set);
    const key = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('latin1');
    const have = this.#byKey.get(key);
    if (have !== undefined) return have;
    const acc = new Set<string>();
    for (const n of set) {
      const a = this.#accept.get(n);
      if (a !== undefined) for (const p of a) acc.add(this.#ruleOf[p] as string);
    }
    const cost = stateCost(set.length, acc.size);
    if (cost > this.#maxState) this.#maxState = cost;
    // MUTATION-ANCHOR: M-LEAK-DFA-METERED(缓存按内存估算计量,超预算整体清空;去掉清空即内存无界)
    if (this.#bytes + cost > this.#dfaCap && this.#byId.length > 0) this.#clear();
    this.#bytes += cost;
    this.#interned++;
    const st = new DfaState(raw, [...acc], key, this.#gen, this.#byId.length);
    this.#byId.push(st);
    this.#byKey.set(key, st);
    return st;
  }

  step(s: DfaState, b: number): DfaState {
    if (s.gen === this.#gen) {
      const v = (s.row as Int32Array)[b] as number;
      if (v >= 0) return this.#byId[v] as DfaState;
    }
    return this.#advance(s, b);
  }

  #advance(s: DfaState, b: number): DfaState {
    const targets: number[] = [ROOT];
    for (const m of s.members) {
      for (let e = this.#head[m] as number; e !== -1; e = this.#en[e] as number) {
        if (this.#eb[e] === b) targets.push(this.#et[e] as number);
      }
    }
    const next = this.#intern(this.#closure(targets));
    // 源状态仍在当前代(登记目标时若发生了清空,它已过期)才记转移
    if (s.gen === this.#gen && s.row !== null) s.row[b] = next.id;
    return next;
  }
}

Object.freeze(Automaton.prototype);
Object.freeze(DfaState.prototype);
