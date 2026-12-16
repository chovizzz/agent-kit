import type { Expr } from './variants.js';
import { leakFail } from './types.js';

/**
 * 多模式字节自动机(Aho–Corasick 的等价物,不拼正则):
 *  - NFA 由「字节 trie + 选择汇合(ε 边)」构成,公共前缀共享;选择点只增加常数个状态,不枚举组合;
 *  - 匹配用惰性 DFA(状态 = NFA 状态集合,恒含根,即无锚搜索);转移按需计算并缓存;
 *  - 编译状态数(NFA 节点)与 DFA 状态数都受 `cap` 限制,超出 -> `limit`(失败,不截断)。
 * 状态跨块保留(调用方持有 state id),所以分块方式不影响结果。
 */
const ROOT = 0;
const TRANS_CACHE_MAX = 4_000_000;
/** 前这么多个 DFA 状态用整行(256 项)转移表,其余走 Map:热路径免哈希,内存有界(每个自动机至多 32 MiB)。 */
const ROW_STATES_MAX = 32_768;

function grow<T extends Int32Array | Uint8Array>(a: T, need: number, mk: (n: number) => T): T {
  if (need <= a.length) return a;
  const b = mk(Math.max(need, a.length * 2, 64));
  b.set(a);
  return b;
}

/** 编译状态的总预算(NFA 节点与 DFA 状态各一个计数):由同一个匹配器的全部自动机共享,上限是总量不是每台。 */
export class Budget {
  nodes = 0;
  states = 0;
  constructor(readonly cap: number) {}
}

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

  // DFA
  #members: Int32Array[] = [];
  #acc: string[][] = [];
  #byKey = new Map<string, number>();
  #trans = new Map<number, number>();
  #rows: Array<Int32Array | undefined> = [];
  #start = -1;

  constructor(budget: Budget) {
    this.#budget = budget;
    this.#budget.nodes++; // 根
  }

  get nodeCount(): number {
    return this.#nodes;
  }
  get patternCount(): number {
    return this.#ruleOf.length;
  }
  get start(): number {
    return this.#start;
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

  #intern(set: number[]): number {
    const key = set.join(',');
    const have = this.#byKey.get(key);
    if (have !== undefined) return have;
    if (this.#budget.states >= this.#budget.cap) throw leakFail('limit');
    this.#budget.states++;
    const id = this.#members.length;
    const acc = new Set<string>();
    for (const n of set) {
      const a = this.#accept.get(n);
      if (a !== undefined) for (const p of a) acc.add(this.#ruleOf[p] as string);
    }
    this.#members.push(Int32Array.from(set));
    this.#acc.push([...acc]);
    this.#rows.push(id < ROW_STATES_MAX ? new Int32Array(256).fill(-1) : undefined);
    this.#byKey.set(key, id);
    return id;
  }

  step(sid: number, b: number): number {
    const row = this.#rows[sid];
    if (row !== undefined) {
      const v = row[b] as number;
      if (v >= 0) return v;
    }
    const k = sid * 256 + b;
    const hit = row === undefined ? this.#trans.get(k) : undefined;
    if (hit !== undefined) return hit;
    const targets: number[] = [ROOT];
    for (const m of this.#members[sid] as Int32Array) {
      for (let e = this.#head[m] as number; e !== -1; e = this.#en[e] as number) {
        if (this.#eb[e] === b) targets.push(this.#et[e] as number);
      }
    }
    const next = this.#intern(this.#closure(targets));
    if (row !== undefined) row[b] = next;
    else {
      if (this.#trans.size >= TRANS_CACHE_MAX) this.#trans.clear();
      this.#trans.set(k, next);
    }
    return next;
  }

  acceptOf(sid: number): readonly string[] {
    return this.#acc[sid] as string[];
  }
}
