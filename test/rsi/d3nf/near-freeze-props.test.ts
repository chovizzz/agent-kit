/**
 * D3-nf(W0-50 占位):冻结阈值下的性质测试(fast-check,固定 seed 与 numRuns;**随机生成的 token 序列**,与仓内语料无关)。
 *  - 全称性质(任意输入):大小写 / 标点 / 空白扰动与前后缀扩写的覆盖率恒为 1(token 序列保持 / 被包含 ⇒ 草图每一项都在候选集合里);全角 / 半角(NFKC)等价;
 *  - 统计性质(固定种子下的命中率,**不写成全称**):连续删减 / 模板填充在冻结阈值下的命中率 ≥ 目标;承诺外的散点删减命中率显著低于承诺内(阈值不是空转);
 *  - 跨聚类不命中:词表不相交的两段文本,覆盖率恒低于冻结阈值(碰撞概率见下一条);
 *  - 碰撞预算的解析界:`≥ ⌈64·T⌉` 个草图项碰撞的二项尾 < 1e-30(候选哈希数取输入上限下的最大值),由本文件重算。
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  NEAR_ALGO,
  NEAR_MAX_INPUT_CHARS,
  NEAR_SKETCH_SIZE,
  nearCoverage,
  nearHash8,
  nearHashSet,
  nearMatches,
  nearShingles,
  nearSketch,
  nearTokens,
} from '../../../src/rsi/personal/fp/near-algo.js';
import { CORPUS_KEYS } from '../../tools/near-fp-corpus.js';
import {
  makeRng,
  perturbTokens,
  renderTokens,
  type PositiveKind,
} from '../../tools/near-fp-synth.js';

const SYL_A = [
  'ka',
  'mi',
  'to',
  'ra',
  'ne',
  'so',
  'lu',
  'vi',
  'po',
  'da',
  'ge',
  'hu',
  'fi',
  'bo',
  'ze',
  'na',
  'ti',
  'ko',
  'ma',
  'ru',
];
const SYL_B = [
  'qa',
  'xi',
  'wo',
  'yu',
  'je',
  'qo',
  'xu',
  'wa',
  'yi',
  'ju',
  'qe',
  'xo',
  'we',
  'ya',
  'ji',
  'qu',
  'xa',
  'wi',
  'yo',
  'ja',
];
const word = (syl: readonly string[]): fc.Arbitrary<string> =>
  fc.tuple(fc.nat(19), fc.nat(19), fc.nat(19)).map(([a, b, c]) => `${syl[a]}${syl[b]}${syl[c]}`);
/** 两个词表的 CJK 字符池也互不相交(A:U+4E00..5E00,B:U+5F00..6F00) */
const cjk = (lo: number): fc.Arbitrary<string> =>
  fc.integer({ min: lo, max: lo + 0x1000 }).map((cp) => String.fromCodePoint(cp));
const tokenArb = (syl: readonly string[]): fc.Arbitrary<string> =>
  fc.oneof(
    { weight: 4, arbitrary: word(syl) },
    { weight: 1, arbitrary: cjk(syl === SYL_B ? 0x5f00 : 0x4e00) },
  );
/** 与真实原子同量级(≈ 60–200 个 token) */
const unitArb = (syl: readonly string[]): fc.Arbitrary<string[]> =>
  fc.array(tokenArb(syl), { minLength: 60, maxLength: 200 });
const SEED = 20261214;
const RUNS = 150;

const T = NEAR_ALGO.threshold;
const covAt = (key: Uint8Array, vetoed: string, candidate: string): number | null =>
  nearCoverage(nearSketch(key, vetoed), nearHashSet(key, candidate));
const textOf = (tokens: readonly string[]): string => renderTokens(tokens, makeRng(1), false);

describe('全称性质:扰动与扩写不降低覆盖率', () => {
  it.each(['case_punct_space', 'prefix_suffix'] as const)(
    '%s:任意 token 序列、任意种子 → 重组文本覆盖率恒为 1(每把评估密钥)',
    (kind) => {
      fc.assert(
        fc.property(unitArb(SYL_A), fc.nat(0xffffff), (tokens, seed) => {
          const rng = makeRng(seed);
          const t = perturbTokens(kind, tokens, [tokens], rng);
          const candidate = renderTokens(t, rng, true);
          const vetoed = textOf(tokens);
          // 重组不变量:token 序列保持(case_punct_space)/ 被包含(prefix_suffix)
          if (kind === 'case_punct_space') expect(nearTokens(candidate)).toEqual(tokens);
          for (const key of CORPUS_KEYS) {
            expect(covAt(key, vetoed, candidate)).toBe(1);
            expect(nearMatches(nearSketch(key, vetoed), nearHashSet(key, candidate), T)).toBe(true);
          }
        }),
        { seed: SEED, numRuns: RUNS },
      );
    },
  );

  it('全角 / 半角(NFKC)等价:ASCII 词换成全角字符 → 草图逐项相同(Unicode 口径的性质形式)', () => {
    const full = (s: string): string =>
      [...s]
        .map((c) => (/[a-z]/.test(c) ? String.fromCodePoint(c.charCodeAt(0) - 0x61 + 0xff41) : c))
        .join('');
    fc.assert(
      fc.property(fc.array(word(SYL_A), { minLength: 5, maxLength: 80 }), (words) => {
        const half = words.join(' ');
        for (const key of CORPUS_KEYS) {
          expect(nearSketch(key, full(half))).toEqual(nearSketch(key, half));
        }
      }),
      { seed: SEED, numRuns: RUNS },
    );
  });
});

describe('统计性质(固定种子;不写成全称)', () => {
  // 各扰动类别共用同一批单元、大部分 shingle 也相同:样本、单 shingle 哈希、否决侧草图都只算一次(样本数不变)
  const hashMemo = CORPUS_KEYS.map(() => new Map<string, string>());
  const cachedHashSet = (k: number, text: string): Set<string> => {
    const memo = hashMemo[k] as Map<string, string>;
    const out = new Set<string>();
    for (const s of nearShingles(text)) {
      let h = memo.get(s);
      if (h === undefined) memo.set(s, (h = nearHash8(CORPUS_KEYS[k] as Uint8Array, s)));
      out.add(h);
    }
    return out;
  };
  const sketchMemo = CORPUS_KEYS.map(() => new Map<string, string[]>());
  const cachedSketch = (k: number, text: string): string[] => {
    const memo = sketchMemo[k] as Map<string, string[]>;
    let v = memo.get(text);
    if (v === undefined) {
      v = [...cachedHashSet(k, text)].sort().slice(0, NEAR_SKETCH_SIZE);
      memo.set(text, v);
    }
    return v;
  };
  const sampled = new Map<number, string[][]>();
  const sample = (runs: number): string[][] => {
    let v = sampled.get(runs);
    if (v === undefined) {
      v = fc.sample(unitArb(SYL_A), { seed: SEED, numRuns: runs });
      sampled.set(runs, v);
    }
    return v;
  };

  it('缓存口径与生产一致:缓存出的草图 / 哈希集合逐项等于 nearSketch / nearHashSet', () => {
    for (const tokens of sample(300).slice(0, 5)) {
      const text = textOf(tokens);
      CORPUS_KEYS.forEach((key, k) => {
        expect([...cachedHashSet(k, text)]).toEqual([...nearHashSet(key, text)]);
        expect(cachedSketch(k, text)).toEqual(nearSketch(key, text));
      });
    }
  });

  const rate = (kind: PositiveKind, runs: number): number => {
    const units = sample(runs);
    let hit = 0;
    units.forEach((tokens, i) => {
      const rng = makeRng(i + 1);
      const t = perturbTokens(
        kind,
        tokens,
        [tokens.slice().reverse(), units[(i + 1) % runs] as string[]],
        rng,
      );
      const candidate = renderTokens(t, rng, true);
      const vetoed = textOf(tokens);
      // 最坏密钥口径:所有评估密钥都命中才算命中
      if (
        CORPUS_KEYS.every((_key, k) =>
          nearMatches(cachedSketch(k, vetoed), cachedHashSet(k, candidate), T),
        )
      )
        hit++;
    });
    return hit / runs;
  };

  it('承诺内:连续删减(≤ 3 段、总量 ≤ 30%)与模板填充(≤ 3 个槽、总量 ≤ 20%)在冻结阈值下命中率 ≥ 0.95', () => {
    expect(rate('delete_contiguous', 300)).toBeGreaterThanOrEqual(0.95);
    expect(rate('template_fill', 300)).toBeGreaterThanOrEqual(0.95);
  });

  it('承诺外对照:散点删 30% / 逐词替换的命中率远低于承诺内(阈值不是空转;「抓不住改写」)', () => {
    expect(rate('delete_scattered', 300)).toBeLessThan(0.5);
    expect(rate('synonym_substitute', 300)).toBeLessThan(0.5);
  });
});

describe('跨聚类不命中与碰撞预算', () => {
  it('词表不相交的两段文本:覆盖率恒低于冻结阈值(每把评估密钥)', () => {
    fc.assert(
      fc.property(unitArb(SYL_A), unitArb(SYL_B), (a, b) => {
        const va = textOf(a);
        const cb = textOf(b);
        for (const key of CORPUS_KEYS) {
          const c = covAt(key, va, cb);
          expect(c === null || c < T).toBe(true);
          expect(nearMatches(nearSketch(key, va), nearHashSet(key, cb), T)).toBe(false);
        }
      }),
      { seed: SEED, numRuns: RUNS },
    );
  });

  /** P(Bin(n, p) ≥ k),逐项直接求和(n = 64,双精度足够) */
  const tail = (n: number, k: number, p: number): number => {
    let s = 0;
    let c = 1;
    for (let i = 0; i < k; i++) c = (c * (n - i)) / (i + 1);
    for (let i = k; i <= n; i++) {
      s += c * p ** i * (1 - p) ** (n - i);
      c = (c * (n - i)) / (i + 1);
    }
    return s;
  };

  it('collision_budget:候选哈希数取输入上限下最大值,≥ ⌈64·T⌉ 项碰撞的二项尾 < 1e-30;阈值越低尾越大(负向对照)', () => {
    const m = NEAR_MAX_INPUT_CHARS; // 不同 shingle 数的上界(每个码元至多起一个 shingle)
    const p = m / 2 ** 32;
    const k = Math.ceil(NEAR_SKETCH_SIZE * T);
    expect(tail(NEAR_SKETCH_SIZE, k, p)).toBeLessThan(1e-30);
    // 解析器的对照:k = 4 时尾巴明显不可忽略(同一公式,说明上面的界不是公式写错造成的恒小)
    expect(tail(NEAR_SKETCH_SIZE, 4, p)).toBeGreaterThan(1e-14);
    expect(tail(NEAR_SKETCH_SIZE, 0, p)).toBeCloseTo(1, 12);
  });
});
