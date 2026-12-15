/**
 * D3-nf(W0-50 占位):阈值冻结的证据与选取规则的可复现性。
 * 冻结值 = 「合成语料生成器 + 选取规则」的函数(`test/tools/near-fp-synth.ts`):本文件在进程内重算,断言 ①冻结位 / 冻结值与规则两侧的余量 ②留出种子与留一文件不改结论
 * ③每个正例 kind 的覆盖率口径(承诺内的恒 1 类、承诺外的只报告)④生成物脱敏。
 * **与仓内文本的耦合**(契约「已知局限」):单元来自仓内 `rules/org/*.md` 与 `skills/<名>/SKILL.md` 的正文;这些文本被改写会改变统计。
 * 所以对「并集」只断言**不等式余量**(不断言逐字相等);只用手写合成原子的那一半(与仓内文本无关)另断言同一组不等式。红了 = 先重跑 `scripts/near-fp-synth.mjs --select` 看是否真的需要重新冻结。
 */
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { readDir, readText } from '../../../src/io/read-fs.js';
import { NEAR_ALGO, nearTokens } from '../../../src/rsi/personal/fp/near-algo.js';
import { SLOW_TEST_TIMEOUT_MS } from '../../../vitest.config.js';
import { evaluateCorpus, MIN_CASES_PER_LABEL } from '../../tools/near-fp-corpus.js';
import { buildUnits, unitsDigest, type RepoFile } from '../../tools/near-fp-synth-cli.js';
import {
  GRID,
  HIT_TARGET,
  HOLDOUT_HIT_TARGET,
  IN_SCOPE_KINDS,
  MIN_INTERVAL_WIDTH,
  MIN_MARGIN,
  OUT_OF_SCOPE_KINDS,
  SEEDS_HOLDOUT,
  SEED_SELECT,
  chooseThreshold,
  extractUnits,
  isSensitiveText,
  makeRng,
  nearDuplicateIndexPairs,
  scoreAt,
  selectFromTable,
  synthesizeCorpus,
  syntheticUnits,
  thresholdTable,
  type SynthUnit,
} from '../../tools/near-fp-synth.js';
import { ROOT } from '../closure-util.js';

vi.setConfig({ testTimeout: SLOW_TEST_TIMEOUT_MS, hookTimeout: SLOW_TEST_TIMEOUT_MS });

const EPS = 1e-9;

async function repoFiles(): Promise<RepoFile[]> {
  const out: RepoFile[] = [];
  for (const e of await readDir(path.join(ROOT, 'rules', 'org'))) {
    if (e.isFile && e.name.endsWith('.md')) {
      out.push({
        path: `rules/org/${e.name}`,
        text: await readText(path.join(ROOT, 'rules', 'org', e.name)),
      });
    }
  }
  for (const e of await readDir(path.join(ROOT, 'skills'))) {
    if (!e.isDirectory) continue;
    try {
      out.push({
        path: `skills/${e.name}/SKILL.md`,
        text: await readText(path.join(ROOT, 'skills', e.name, 'SKILL.md')),
      });
    } catch {
      // 没有 SKILL.md 的目录不是技能
    }
  }
  return out;
}

const margins = (sel: { tLo: number | null; tHi: number | null }, t: number) => ({
  lo: sel.tLo === null ? NaN : t - sel.tLo,
  hi: sel.tHi === null ? NaN : sel.tHi - t,
});

describe('冻结值:算法常量', () => {
  it('near_algo_frozen_constants:版本 rsi-near-v1、冻结位为真、阈值在栅格上且是被冻结的对象', () => {
    expect(NEAR_ALGO.version).toBe('rsi-near-v1');
    expect(NEAR_ALGO.frozen).toBe(true);
    expect(GRID.some((g) => Math.abs(g - NEAR_ALGO.threshold) < EPS)).toBe(true);
    expect(Object.isFrozen(NEAR_ALGO)).toBe(true);
    expect(() => {
      (NEAR_ALGO as { threshold: number }).threshold = 0.05;
    }).toThrow();
  });
});

describe('生成器:确定性与口径', () => {
  const units = (): SynthUnit[] => syntheticUnits();

  it('同一单元与种子逐字节相同;换种子则不同', () => {
    const a = JSON.stringify(synthesizeCorpus(units(), { seed: SEED_SELECT }));
    expect(JSON.stringify(synthesizeCorpus(units(), { seed: SEED_SELECT }))).toBe(a);
    expect(JSON.stringify(synthesizeCorpus(units(), { seed: SEED_SELECT + 1 }))).not.toBe(a);
  });

  it('thresholdTable 快速路径与 evaluateCorpus 逐阈值一致(fp / 命中率 / 计数)', () => {
    const cases = synthesizeCorpus(units(), { seed: SEED_SELECT }).inScope;
    const fast = thresholdTable(cases, GRID);
    const slow = evaluateCorpus(cases, { thresholds: GRID });
    expect(fast.counts).toEqual(slow.counts);
    expect(fast.table).toEqual(
      slow.thresholds.map((s) => ({ t: s.threshold, fp: s.fp, hit: s.hitRate })),
    );
  });

  it('PRNG 固定向量(跨平台一致:只用整数运算)', () => {
    const r = makeRng(1);
    expect([r.int(1000), r.int(1000), r.int(1000)]).toEqual([627, 2, 527]);
  });

  it('用例 id 只含 kind 与序号(不含正文);每类 label 不少于 20 条;正例 kind 全覆盖', () => {
    const c = synthesizeCorpus(units(), { seed: SEED_SELECT });
    const all = [...c.inScope, ...c.outOfScope];
    for (const x of all) expect(x.id).toMatch(/^[a-z_]+-\d{4}$/);
    expect(new Set(all.map((x) => x.id)).size).toBe(all.length);
    expect(c.inScope.filter((x) => x.label === 'match').length).toBeGreaterThanOrEqual(
      MIN_CASES_PER_LABEL,
    );
    expect(c.inScope.filter((x) => x.label === 'nomatch').length).toBeGreaterThanOrEqual(
      MIN_CASES_PER_LABEL,
    );
    for (const k of IN_SCOPE_KINDS) expect(c.inScope.some((x) => x.kind === k)).toBe(true);
    for (const k of OUT_OF_SCOPE_KINDS) expect(c.outOfScope.some((x) => x.kind === k)).toBe(true);
    expect(
      c.inScope.some((x) => (OUT_OF_SCOPE_KINDS as readonly string[]).includes(x.kind ?? '')),
    ).toBe(false);
  });

  it('case_punct_space 与 prefix_suffix 的承诺:重组后 token 序列保持 / 包含原序列', () => {
    const c = synthesizeCorpus(units(), { seed: SEED_SELECT });
    const cps = c.inScope.filter((x) => x.kind === 'case_punct_space');
    expect(cps.length).toBeGreaterThan(0);
    for (const x of cps) expect(nearTokens(x.candidate)).toEqual(nearTokens(x.vetoed));
    for (const x of c.inScope.filter((y) => y.kind === 'prefix_suffix')) {
      const own = nearTokens(x.vetoed).join('\u001f');
      expect(nearTokens(x.candidate).join('\u001f')).toContain(own);
    }
  });

  it('语料卫生:近重复的单元对不进负例(正向对照:扩写版与原版互为近重复;无关单元不受影响)', () => {
    const base = syntheticUnits();
    const a = base[0] as SynthUnit;
    const b: SynthUnit = {
      ...a,
      id: 'dup#b',
      text: `${a.text}\n另外补充一句同主题但不同的说明文字,用来凑出扩写版本。`,
    };
    const us = [a, b, base[10] as SynthUnit, base[20] as SynthUnit];
    expect([...nearDuplicateIndexPairs(us)].sort()).toEqual(['0:1', '1:0']);
    const c = synthesizeCorpus(us, { seed: SEED_SELECT });
    const pairs = c.inScope
      .filter((x) => x.label === 'nomatch')
      .map((x) => [x.vetoed, x.candidate]);
    expect(pairs.some(([v, w]) => v === a.text && w === b.text)).toBe(false);
    expect(pairs.some(([v, w]) => v === b.text && w === a.text)).toBe(false);
    expect(pairs.some(([v, w]) => v === a.text && w === (us[2] as SynthUnit).text)).toBe(true);
  });

  it('负例:同聚类不同原子 / 跨聚类;vetoed 与 candidate 永不是同一单元', () => {
    const c = synthesizeCorpus(units(), { seed: SEED_SELECT });
    for (const x of c.inScope.filter((y) => y.label === 'nomatch')) {
      expect(x.vetoed).not.toBe(x.candidate);
    }
    expect(c.inScope.some((x) => x.kind === 'same_cluster')).toBe(true);
    expect(c.inScope.some((x) => x.kind === 'cross_cluster')).toBe(true);
  });
});

describe('脱敏(生成物不含个人数据 / 路径 / 链接 / 主机名词)', () => {
  it('extractUnits 丢弃含敏感形状的单元并计数(正向对照:喂含这些串的假文件)', () => {
    const body = (extra: string): string =>
      `---\nid: x\n---\n**做**:${extra}${'这是一段足够长的正文用来凑够最少的词元数量并且保持内容无害。'.repeat(2)}\n**为什么**:因为需要有足够多的字才能通过最小词元数的过滤条件。\n**怎么验**:检查最终输出里没有任何多余的内容出现在这里。\n`;
    const stats = { droppedSensitive: 0, droppedSize: 0 };
    const clean = extractUnits('rules/org/a.md', body(''), stats);
    expect(clean).toHaveLength(1);
    // 链接形状运行时拼装(仓库脱敏扫描 A10 不收 URL 字面量)
    const link = ['https:', '', 'x.y '].join('/');
    for (const bad of ['a@b ', '/Users/x/y ', '/home/x ', link, 'LocalHost ']) {
      expect(extractUnits('rules/org/a.md', body(bad), stats), bad).toHaveLength(0);
    }
    expect(stats.droppedSensitive).toBe(5);
    // frontmatter 不进单元
    expect(clean[0]?.text).not.toContain('id: x');
  });

  it('真实输入:所有单元与生成物都不含敏感形状;输入摘要稳定可复算', async () => {
    const { units, stats } = buildUnits(await repoFiles());
    expect(units.length).toBeGreaterThanOrEqual(40);
    expect(stats.droppedSensitive).toBeGreaterThanOrEqual(0);
    for (const u of units) expect(isSensitiveText(u.text), u.id).toBe(false);
    const c = synthesizeCorpus(units, { seed: SEED_SELECT });
    for (const x of [...c.inScope, ...c.outOfScope]) {
      expect(isSensitiveText(x.vetoed), x.id).toBe(false);
      expect(isSensitiveText(x.candidate), x.id).toBe(false);
    }
    expect(unitsDigest(units)).toMatch(/^[0-9a-f]{64}$/);
    expect(unitsDigest(units)).toBe(unitsDigest([...units].reverse()));
  });
});

describe('选取规则:余量、留出、留一文件', () => {
  const sanity = (units: readonly SynthUnit[], label: string): void => {
    const T = NEAR_ALGO.threshold;
    const sel = chooseThreshold(synthesizeCorpus(units, { seed: SEED_SELECT }).inScope);
    expect(sel.tLo, label).not.toBeNull();
    expect(sel.tHi, label).not.toBeNull();
    const m = margins(sel, T);
    // 冻结值两侧各留 ≥ 两档栅格(0.10)
    expect(m.lo, `${label}: T - t_lo`).toBeGreaterThanOrEqual(MIN_MARGIN - EPS);
    expect(m.hi, `${label}: t_hi - T`).toBeGreaterThanOrEqual(MIN_MARGIN - EPS);
    expect((sel.tHi as number) - (sel.tLo as number), label).toBeGreaterThanOrEqual(
      MIN_INTERVAL_WIDTH - EPS,
    );
    // 规则本身:选出的值也是栅格上的中点取整
    expect(sel.threshold, label).not.toBeNull();
    expect(
      Math.abs((sel.threshold as number) - ((sel.tLo as number) + (sel.tHi as number)) / 2),
    ).toBeLessThanOrEqual(0.025 + EPS);
  };

  it('threshold_margin_synthetic_only:只用手写合成原子(与仓内文本无关)', () => {
    sanity(syntheticUnits(), 'synthetic');
  });

  it('threshold_margin_union:合成 + 仓内语料并集', async () => {
    const { units } = buildUnits(await repoFiles());
    sanity(units, 'union');
  });

  it('holdout_seeds_do_not_retune:S1–S4 在冻结值上零误中、承诺内命中率 ≥ 0.90', async () => {
    const { units } = buildUnits(await repoFiles());
    for (const s of SEEDS_HOLDOUT) {
      const r = scoreAt(synthesizeCorpus(units, { seed: s }).inScope, NEAR_ALGO.threshold);
      expect(r.fp, `seed ${s} fp`).toBe(0);
      expect(r.hit ?? 0, `seed ${s} hit`).toBeGreaterThanOrEqual(HOLDOUT_HIT_TARGET);
    }
  });

  it('leave_one_source_out:拿掉任一来源,冻结值仍落在重算的可行区间里', async () => {
    const { units } = buildUnits(await repoFiles());
    const sources = [...new Set(units.map((u) => u.source))].sort();
    expect(sources.length).toBeGreaterThanOrEqual(5);
    for (const src of sources) {
      const rest = units.filter((u) => u.source !== src);
      const sel = chooseThreshold(synthesizeCorpus(rest, { seed: SEED_SELECT }).inScope);
      expect(sel.tLo, src).not.toBeNull();
      expect(sel.tHi, src).not.toBeNull();
      expect(NEAR_ALGO.threshold, `${src} 之外`).toBeGreaterThanOrEqual((sel.tLo as number) - EPS);
      expect(NEAR_ALGO.threshold, `${src} 之外`).toBeLessThanOrEqual((sel.tHi as number) + EPS);
    }
  });

  it('选取规则的负向用例:负例与正例不可分 → 无零误中点 → 不冻结(threshold = null)', () => {
    const cases = synthesizeCorpus(syntheticUnits(), { seed: SEED_SELECT }).inScope;
    const poisoned = cases.map((c) => (c.label === 'nomatch' ? { ...c, candidate: c.vetoed } : c));
    const sel = chooseThreshold(poisoned);
    expect(sel.tLo).toBeNull();
    expect(sel.threshold).toBeNull();
  });

  it('选取规则的负向用例:承诺内命中率到不了 0.95(正例几乎全被改掉)→ 无 t_hi → 不冻结', () => {
    const base = synthesizeCorpus(syntheticUnits(), { seed: SEED_SELECT }).inScope;
    const harsh = base.map((c) =>
      c.label === 'match'
        ? {
            ...c,
            candidate: nearTokens(c.vetoed)
              .filter((_t, i) => i % 2 === 0)
              .join(' '),
          }
        : c,
    );
    const sel = chooseThreshold(harsh);
    expect(sel.tHi).toBeNull();
    expect(sel.threshold).toBeNull();
  });

  it('selectFromTable 规则本体:中点取整;区间宽 < 0.20(差 0.05)→ 不冻结;恰 0.20 → 冻结;端点缺失 → 不冻结', () => {
    const tbl = (loAt: number, hiAt: number) =>
      GRID.map((t) => ({
        t,
        fp: t >= loAt - EPS ? 0 : 3,
        hit: t <= hiAt + EPS ? 1 : 0.2,
      }));
    expect(selectFromTable(tbl(0.3, 0.7))).toEqual({ tLo: 0.3, tHi: 0.7, threshold: 0.5 });
    expect(selectFromTable(tbl(0.3, 0.45)).threshold).toBeNull();
    expect(selectFromTable(tbl(0.3, 0.5)).threshold).toBe(0.4);
    expect(selectFromTable(tbl(0.55, 0.7)).threshold).toBeNull();
    expect(selectFromTable(GRID.map((t) => ({ t, fp: 1, hit: 1 }))).threshold).toBeNull();
    expect(selectFromTable(GRID.map((t) => ({ t, fp: 0, hit: null }))).threshold).toBeNull();
  });
});

describe('每类正例的覆盖率口径(在冻结值上)', () => {
  it('case_punct_space / prefix_suffix 恒命中(阈值 1.0 也命中);承诺外两类达不到承诺命中率(只报告,不当承诺)', async () => {
    const { units } = buildUnits(await repoFiles());
    const c = synthesizeCorpus(units, { seed: SEED_SELECT });
    for (const k of ['case_punct_space', 'prefix_suffix'] as const) {
      const r = evaluateCorpus(
        c.inScope.filter((x) => x.kind === k),
        { thresholds: [1] },
      );
      expect(r.thresholds[0]?.hitRate, k).toBe(1);
    }
    for (const k of IN_SCOPE_KINDS) {
      const r = evaluateCorpus(
        c.inScope.filter((x) => x.kind === k),
        { thresholds: [NEAR_ALGO.threshold] },
      );
      expect(r.thresholds[0]?.hitRate ?? 0, k).toBeGreaterThanOrEqual(HIT_TARGET);
    }
    for (const k of OUT_OF_SCOPE_KINDS) {
      const r = evaluateCorpus(
        c.outOfScope.filter((x) => x.kind === k),
        { thresholds: [NEAR_ALGO.threshold] },
      );
      expect(r.thresholds[0]?.hitRate ?? 1, `${k}: 承诺外,不得被当作承诺`).toBeLessThan(HIT_TARGET);
    }
  });
});
