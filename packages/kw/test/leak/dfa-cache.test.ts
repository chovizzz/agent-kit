import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { stateCost } from '../../src/leakscan/automaton.js';
import type { WordClass } from '../../src/leakscan/types.js';
import { CompiledWords, DEFAULT_WORD_LIMITS } from '../../src/leakscan/words.js';
import { rndOf } from './gen.js';
import { chunked, runStream, runWhole, synth } from './env.js';

/**
 * 惰性 DFA 缓存的内存预算(B2):超预算整体清空缓存后继续,不失败、不改变匹配结果;
 * 流持有的状态(自带成员集合与代次)在清空后仍然有效,允许多个流并存。
 */
const WORDS: Array<{ cls: WordClass; text: string }> = [
  { cls: 'secret', text: `Ab${synth('dfa1', 6)}Cd` },
  { cls: 'sample', text: 'Mixed-Case_Word9' },
  { cls: 'endpoint_host', text: 'host.example.invalid' },
  { cls: 'sample', text: 'aaaaaaaa' }, // 自重叠:成员集合随输入增长
  { cls: 'secret', text: 'abababab' },
];
const build = (dfaCacheBytes: number): CompiledWords =>
  new CompiledWords(WORDS, { ...DEFAULT_WORD_LIMITS, dfaCacheBytes });
/** 不限预算(计量上限取一个远超任何输入的数)。 */
const unlimited = (): CompiledWords => build(2 ** 40);

type Stats = ReturnType<ReturnType<CompiledWords['matcher']>['cacheStats']>;
const statsOf = (v: CompiledWords): Stats => v.matcher().cacheStats();
/** 计量值不超过「预算与单个状态的量」中较大者。 */
const bounded = (v: CompiledWords): boolean =>
  statsOf(v).every((s) => s.bytes <= Math.max(s.cap, s.max_state_bytes));

/** 逐块喂入并在每块之后核对计量上界;返回去重排序的 `rule@offset`。 */
function runChecked(v: CompiledWords, chunks: readonly Uint8Array[], builtin: boolean) {
  const seen = new Set<string>();
  const s = v.matcher().stream((id, off) => seen.add(`${id}@${off}`), builtin);
  let ok = bounded(v);
  for (const c of chunks) {
    s.feed(c);
    ok = ok && bounded(v);
  }
  s.end();
  return { hits: [...seen].sort(), ok };
}

const TOKENS: string[] = [
  ...WORDS.map((w) => w.text),
  ...WORDS.map((w) => w.text.toUpperCase()),
  'aaaa',
  'a',
  'abab',
  '%41%62',
  '\\u0041b',
  'host.example',
];
const inputArb = fc
  .array(
    fc.oneof(
      fc.constantFrom(...TOKENS).map((t) => Buffer.from(t, 'latin1')),
      fc.uint8Array({ maxLength: 6 }).map((u) => Buffer.from(u)),
    ),
    { maxLength: 24 },
  )
  .map((parts) => Buffer.concat(parts));
const sizesArb = fc.array(fc.integer({ min: 1, max: 9 }), { minLength: 1, maxLength: 8 });

describe('DFA 缓存:极小预算与不限预算结果逐条相等(属性)', () => {
  it('随机输入 + 随机切块:预算 1 字节 / 6 万字节 / 不限 三者的命中完全相同,计量值始终不超预算与单个状态的量', () => {
    const big = unlimited();
    const tiny = build(1);
    const mid = build(60_000);
    let allBounded = true;
    const r = fc.check(
      fc.property(inputArb, sizesArb, fc.boolean(), (input, sizes, builtin) => {
        const want = runWhole(big, input, builtin);
        for (const v of [tiny, mid]) {
          const got = runChecked(v, chunked(input, sizes), builtin);
          allBounded = allBounded && got.ok;
          expect(got.hits).toEqual(want);
        }
        // 对照:不限预算的那台按任意切块也一样(切块不变性仍成立)
        expect(runStream(big, chunked(input, sizes), builtin)).toEqual(want);
      }),
      { numRuns: 150 },
    );
    expect(r.failed, r.failed ? fc.defaultReportMessage(r) : '').toBe(false);
    expect(allBounded).toBe(true);
    // 非空洞:极小预算确实反复清空过缓存;不限预算一次都没清
    for (const s of statsOf(tiny)) expect(s.clears).toBeGreaterThan(0);
    for (const s of statsOf(big)) expect(s.clears).toBe(0);
    expect(statsOf(tiny).every((s) => s.max_state_bytes >= stateCost(1, 0))).toBe(true);
  });

  it('多个流并存:一个流触发的清空不影响另一个流持有的状态,各自结果等于单独跑', () => {
    const big = unlimited();
    const tiny = build(1);
    const r = fc.check(
      fc.property(inputArb, inputArb, sizesArb, sizesArb, (a, b, sa, sb) => {
        const hits = (): { sink: Set<string>; on: (id: string, off: number) => void } => {
          const sink = new Set<string>();
          return { sink, on: (id, off) => void sink.add(`${id}@${off}`) };
        };
        const ha = hits();
        const hb = hits();
        const stA = tiny.matcher().stream(ha.on, true);
        const stB = tiny.matcher().stream(hb.on, true);
        const ca = chunked(a, sa);
        const cb = chunked(b, sb);
        for (let i = 0; i < Math.max(ca.length, cb.length); i++) {
          if (ca[i] !== undefined) stA.feed(ca[i] as Uint8Array);
          if (cb[i] !== undefined) stB.feed(cb[i] as Uint8Array);
        }
        stA.end();
        stB.end();
        expect([...ha.sink].sort()).toEqual(runWhole(big, a, true));
        expect([...hb.sink].sort()).toEqual(runWhole(big, b, true));
      }),
      { numRuns: 100 },
    );
    expect(r.failed, r.failed ? fc.defaultReportMessage(r) : '').toBe(false);
    expect(bounded(tiny)).toBe(true);
  });
});

describe('DFA 缓存:成员集合随输入增长的最坏形态', () => {
  it('1024 字节的重复字面模式:计量值始终不超预算(与单个状态的量),命中与解析式预期一致', () => {
    const L = 1024; // 开销随长度平方增长:这个长度已让总量数倍于预算(下面断言确实清空过),又不受机器负载影响
    const word = 'a'.repeat(L);
    const budget = 1 << 20;
    const v = new CompiledWords([{ cls: 'synthetic_marker', text: word }], {
      ...DEFAULT_WORD_LIMITS,
      dfaCacheBytes: budget,
    });
    const n = L + 204;
    const input = Buffer.alloc(n, 0x61);
    const r = runChecked(v, chunked(input, [250]), false);
    expect(r.ok).toBe(true);
    const stats = statsOf(v);
    for (const s of stats) expect(s.bytes).toBeLessThanOrEqual(Math.max(s.cap, s.max_state_bytes));
    expect(stats.reduce((a, s) => a + s.cap, 0)).toBeLessThanOrEqual(budget);
    // 不清空的话:1024 个状态、成员数线性增长,总量远超预算 -> 必然发生过清空
    expect(stats.some((s) => s.clears > 0)).toBe(true);
    // 解析式预期:原样写法恰好在偏移 L-1 .. n-1 每个位置命中(合成标记只有 raw 变体)
    const offs = (rule: string): number[] =>
      r.hits
        .filter((h) => h.startsWith(`${rule}@`))
        .map((h) => Number(h.slice(h.lastIndexOf('@') + 1)))
        .sort((x, y) => x - y);
    const want = Array.from({ length: n - L + 1 }, (_, i) => L - 1 + i);
    expect(offs('word:synthetic_marker:raw')).toEqual(want);
    expect(r.hits.length).toBe(want.length);
  });

  it('反复重登记不消耗编译预算:NFA 预算恰好够用时,累计登记的 DFA 状态数远超它仍不失败,结果与不限预算一致', () => {
    const used = new CompiledWords(WORDS, DEFAULT_WORD_LIMITS).counters().states;
    const v = new CompiledWords(WORDS, {
      ...DEFAULT_WORD_LIMITS,
      compiledStates: used, // 旧语义:DFA 状态数超过它即 limit
      dfaCacheBytes: 1,
    });
    const rnd = rndOf(7);
    const alphabet = Buffer.from('abAB.-_Mixed hostexmpl%41\\u');
    const input = Buffer.from(
      Array.from({ length: 20000 }, () => alphabet[Math.floor(rnd() * alphabet.length)] as number),
    );
    const got = runChecked(v, chunked(input, [97]), true);
    expect(got.ok).toBe(true);
    expect(got.hits).toEqual(runWhole(unlimited(), input, true));
    const interned = statsOf(v).reduce((a, s) => a + s.interned, 0);
    expect(interned).toBeGreaterThan(used); // 累计登记数确实远超 NFA 预算(同一成员集合被逐出再登记也计)
  });
});

describe('DFA 缓存:计量的独立判据(成员数与接受表都计入,边界精确)', () => {
  // 一个词 `abcd`(合成标记:只有 raw,区分大小写):状态集合可手算。
  //   起始 {根}(1 个成员)、a {根,n1}、ab {根,n2}、abc {根,n3}(各 2 个成员)、abcd {根,n4}(2 个成员 + 1 项接受)。
  // 单状态估算 = 1416 + 8 × 成员数 + 8 × 接受项数(这里按常数独立写出,不引用实现里的函数)。
  const COSTS = [1416 + 8, 1416 + 16, 1416 + 16, 1416 + 16, 1416 + 16 + 8];
  const TOTAL = COSTS.reduce((a, b) => a + b, 0); // 7160
  const mk = (exactCap: number): CompiledWords =>
    new CompiledWords([{ cls: 'synthetic_marker', text: 'abcd' }], {
      ...DEFAULT_WORD_LIMITS,
      dfaCacheBytes: exactCap * 2, // 每台自动机各取一半
    });
  const feedAbcd = (v: CompiledWords): void => {
    const s = v.matcher().stream(() => undefined, false);
    s.feed(Buffer.from('abcd'));
    s.end();
  };

  it('预算恰好容纳五个状态:不清空,计量值 = 手算总和', () => {
    const v = mk(TOTAL);
    feedAbcd(v);
    const exact = statsOf(v)[0];
    expect(exact).toMatchObject({ bytes: TOTAL, clears: 0, states: 5, interned: 5, cap: TOTAL });
    expect(exact?.max_state_bytes).toBe(COSTS[4]);
  });

  it('预算少一个字节:登记第五个状态时清空,之后只剩它自己', () => {
    const v = mk(TOTAL - 1);
    feedAbcd(v);
    const exact = statsOf(v)[0];
    expect(exact).toMatchObject({
      bytes: COSTS[4],
      clears: 1,
      states: 1,
      interned: 5,
    });
  });

  it('命中不受清空影响(两种预算下 abcd 都在偏移 3 报出)', () => {
    for (const cap of [TOTAL, TOTAL - 1, 0]) {
      expect(runWhole(mk(cap), Buffer.from('abcd'), false), String(cap)).toEqual([
        'word:synthetic_marker:raw@3',
      ]);
    }
  });
});
