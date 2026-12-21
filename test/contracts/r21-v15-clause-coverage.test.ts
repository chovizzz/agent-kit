/**
 * §21.25 R21-25.12:`[V1.5]` 条款的独立追踪。规则:相位 ≥ V1.5 时,每条 `[V1.5]` 条款都要有真实注册的 `it('R21-…')` 或带理由的豁免。
 * **不动** `r21-clause-coverage.test.ts`(它只追踪 `[V0]` / `[V1]`)与 `W0-CLAUSE-PHASE` 表(只含 `[V1]` 条款,首期只取 V1a / V1b)。
 * 本文件自己的 `it` 标题就是 R21-25.12 的测试;合成样本只以数据形式出现,不写成带条款号的 `it` 源码字符串,所以不需要排除自身。
 * 另有一条更强的当期断言:§21.25 自己的条款现在就必须全部有测试(它们是本期新增的契约,不等相位)。
 * 变异锚点(表由主代理出):`v15_clause_untracked`(追踪器忽略 `[V1.5]`)、`v15_phase_gate_inverted`。
 */
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { RSI_AUTO_PHASE, RSI_AUTO_PHASE_ORDER } from '../../src/contracts/rsi.js';
import { readText } from '../../src/io/read-fs.js';
import { REPO_ROOT } from '../helpers/tmp.js';
import { clausePhaseMap, clauseTags } from './r21-w0-doc.js';
import { realClauseRefs, testFiles } from './r21-v15-refs.js';

const V15 = RSI_AUTO_PHASE_ORDER.indexOf('V1.5');
/** 条款 → 豁免理由(当前为空;相位提到 V1.5 前只能含非本期条款) */
const EXEMPT: Readonly<Record<string, string>> = {};

/** 相位 ≥ V1.5 时需要覆盖的 `[V1.5]` 条款(未到期的不要求;其它标签归 `r21-clause-coverage.test.ts`) */
export function uncoveredV15(
  phase: number,
  covered: ReadonlySet<string>,
  tags: ReadonlyMap<string, string>,
  exempt: Readonly<Record<string, string>> = EXEMPT,
): string[] {
  if (V15 < 0) throw new Error('相位表里没有 V1.5');
  if (phase < V15) return [];
  const need = [...tags].filter(([, t]) => t === 'V1.5').map(([id]) => id);
  return need.filter((id) => !covered.has(id) && !(exempt[id]?.trim() ?? '')).sort();
}

describe('R21-25.12 [V1.5] 条款追踪', async () => {
  const covered = new Set<string>();
  for (const f of await testFiles(path.join(REPO_ROOT, 'test'))) {
    for (const id of realClauseRefs(await readText(f))) covered.add(id);
  }
  const tags = clauseTags();

  it('R21-25.12 豁免表:每项带非空理由、对应真实存在的条款;当前为空', () => {
    for (const [id, why] of Object.entries(EXEMPT)) {
      expect(tags.has(id), id).toBe(true);
      expect(why.trim().length, id).toBeGreaterThan(0);
    }
    expect(Object.keys(EXEMPT)).toEqual([]);
  });

  it('R21-25.12 当前相位下每个应覆盖的 [V1.5] 条款都有真实测试(相位 < V1.5 时无要求)', () => {
    expect(uncoveredV15(RSI_AUTO_PHASE, covered, tags)).toEqual([]);
    expect(RSI_AUTO_PHASE).toBeLessThan(V15);
  });

  it('R21-25.12 追踪器的相位门:相位 < V1.5 不要求;≥ V1.5 缺哪条报哪条;豁免带理由才生效;只看 [V1.5] 标签', () => {
    const syn = new Map([
      ['R21-7.10', 'V1.5'],
      ['R21-25.1', 'V1.5'],
      ['R21-1.1', 'V1'],
      ['R21-8.1', 'V2'],
      ['R21-0.1', 'V0'],
    ]);
    const none = new Set<string>();
    expect(uncoveredV15(V15 - 1, none, syn, {})).toEqual([]);
    expect(uncoveredV15(V15, none, syn, {})).toEqual(['R21-25.1', 'R21-7.10']);
    expect(uncoveredV15(V15 + 1, new Set(['R21-7.10']), syn, {})).toEqual(['R21-25.1']);
    expect(uncoveredV15(V15, none, syn, { 'R21-25.1': '理由', 'R21-7.10': '理由' })).toEqual([]);
    // 空 / 纯空白理由不算豁免
    expect(uncoveredV15(V15, none, syn, { 'R21-25.1': '', 'R21-7.10': '   ' })).toEqual([
      'R21-25.1',
      'R21-7.10',
    ]);
  });

  it('R21-25.12 扩展后的 clauseTags:含 §21.25 的 [V1.5] 条款、条款号 1..12 连续唯一;既有 [V1] 条款数与分配表不受影响', () => {
    const own = [...tags].filter(([id]) => /^R21-25\./.test(id));
    expect(own.map(([id]) => id)).toEqual(Array.from({ length: 12 }, (_, i) => `R21-25.${i + 1}`));
    expect(own.every(([, t]) => t === 'V1.5')).toBe(true);
    // 原有的 [V1.5] 条款(R21-7.10 – 7.12)仍被解析
    for (const id of ['R21-7.10', 'R21-7.11', 'R21-7.12']) expect(tags.get(id), id).toBe('V1.5');
    // [V1] 集合与分配表逐项一致(新节没有混入 [V1] 条款)
    const v1 = [...tags].filter(([, t]) => t === 'V1').map(([id]) => id);
    expect([...clausePhaseMap().keys()].sort()).toEqual([...v1].sort());
  });

  it('R21-25.12 §21.25 自己的条款现在就必须全部有真实测试(不等相位)', () => {
    const own = [...tags.keys()].filter((id) => /^R21-25\./.test(id));
    expect(own.filter((id) => !covered.has(id))).toEqual([]);
  });

  it('R21-25.12 追踪器对合成输入:扫描范围外的条款行不被解析,重复条款抛错,空文档抛错', () => {
    const doc = (extra: string): string =>
      `## 21. 自主 RSI 契约\n- R21-1.1 \`[V1]\` a\n### 21.24 x\n### 21.25 y\n- R21-25.1 \`[V1.5]\` b\n${extra}`;
    expect(clauseTags(doc('')).get('R21-25.1')).toBe('V1.5');
    expect(() => clauseTags(doc('- R21-25.1 `[V1.5]` dup\n'))).toThrow(/多次/);
    expect(() => clauseTags('no clauses')).toThrow();
    // 新节之后追加的章节不被静默纳入
    const later = `${doc('')}### 21.26 z\n- R21-26.1 \`[V1.5]\` later\n`;
    expect(clauseTags(later).has('R21-26.1')).toBe(false);
    // §21.24 里的条款形行不算(订正叙述区)
    const only24 = '## 21. 自主 RSI 契约\n- R21-1.1 `[V1]` a\n### 21.24 x\n- R21-9.9 `[V1]` z\n';
    expect(clauseTags(only24).has('R21-9.9')).toBe(false);
  });
});
