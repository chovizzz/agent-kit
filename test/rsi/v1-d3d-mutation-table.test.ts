/**
 * D3d 变异表自身的完整性(同 W5):锚点在源码里恰好出现一次、替换不同于锚点、杀手测试存在、mustKill ⊆ expectRed、id 唯一、expectRed 能在测试源码里找到。
 * 结果(`V1_D3D_RESULTS`)由主代理执行变异后回填。
 */
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { exists, readText } from '../../src/io/read-fs.js';
import { ROOT } from './closure-util.js';
import { V1_D3D_MUTATIONS, V1_D3D_RESULTS } from './v1-d3d-mutation-table.js';

const countOf = (text: string, needle: string): number => text.split(needle).length - 1;

/**
 * 一条变异的执行结果是否合约:失败数 > 0、无跳过、已还原;**每个**失败名都命中某个 expectRed 片段(`name.includes(fragment)`:片段是名字的子串,
 * 不是反过来),每个 mustKill 片段都至少被某个失败名包含。空名 / 截断名因此既满足不了 expectRed 也满足不了 mustKill。
 */
export function resultProblems(
  m: { mustKill: readonly string[]; expectRed: readonly string[] },
  r: { failed: number; skipped: number; restored: boolean; killedBy: readonly string[] },
): string[] {
  const out: string[] = [];
  if (!(r.failed > 0)) out.push('failed 必须 > 0');
  if (r.skipped !== 0) out.push('skipped 必须为 0');
  if (!r.restored) out.push('未还原');
  for (const n of r.killedBy) {
    if (!m.expectRed.some((f) => f !== '' && n.includes(f)))
      out.push(`失败名未命中 expectRed:${n}`);
  }
  for (const k of m.mustKill) {
    if (!r.killedBy.some((n) => n.includes(k))) out.push(`mustKill 无命中:${k}`);
  }
  return out;
}

describe('D3d 变异表', () => {
  it('id 唯一;每条都有杀手测试与 mustKill', () => {
    const ids = V1_D3D_MUTATIONS.map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const m of V1_D3D_MUTATIONS) {
      expect(m.mustKill.length, m.id).toBeGreaterThan(0);
      expect(m.id, m.id).toMatch(/^[a-z0-9]+(_[a-z0-9]+)*$/);
    }
  });

  it('V1_D3D_RESULTS(执行后填写):非空时与变异表一一对应,每条都被杀、已还原;失败名全部命中 expectRed、mustKill 各有命中', () => {
    if (V1_D3D_RESULTS.length === 0) return;
    expect(V1_D3D_RESULTS.map((r) => r.id)).toEqual(V1_D3D_MUTATIONS.map((m) => m.id));
    for (const r of V1_D3D_RESULTS) {
      const m = V1_D3D_MUTATIONS.find((x) => x.id === r.id);
      expect(m, r.id).toBeDefined();
      if (m !== undefined) expect(resultProblems(m, r), r.id).toEqual([]);
    }
  });

  it('结果校验自身(R9-1):一条预期失败加一条无关失败 / 空名 / 截断名 / 漏掉 mustKill / 未还原 都被判不合约;合约的结果通过', () => {
    const m = {
      mustKill: ['alpha 用例'],
      expectRed: ['alpha 用例', 'beta 用例'],
    };
    const ok = {
      failed: 2,
      skipped: 0,
      restored: true,
      killedBy: ['alpha 用例(含后缀)', 'beta 用例'],
    };
    expect(resultProblems(m, ok)).toEqual([]);
    // 一条预期失败 + 一条无关失败
    expect(resultProblems(m, { ...ok, killedBy: ['alpha 用例', '完全无关的用例'] })).not.toEqual(
      [],
    );
    // 空名(`''.includes(k)` 为假,但旧的反向匹配 `k.includes(n)` 对空名恒真)
    expect(resultProblems(m, { ...ok, killedBy: ['alpha 用例', ''] })).not.toEqual([]);
    expect(resultProblems(m, { ...ok, killedBy: [''] })).not.toEqual([]);
    // 截断名:mustKill 不得靠「mustKill 包含结果名」满足
    expect(resultProblems(m, { ...ok, killedBy: ['alpha'] })).not.toEqual([]);
    // mustKill 的匹配方向独立钉住:失败名 `alpha` 满足 expectRed 片段 `alpha`,但不包含 mustKill 片段 `alpha 用例` → 只报 mustKill 未命中
    expect(
      resultProblems(
        { mustKill: ['alpha 用例'], expectRed: ['alpha'] },
        { ...ok, killedBy: ['alpha'] },
      ),
    ).toEqual(['mustKill 无命中:alpha 用例']);
    // 漏掉 mustKill
    expect(resultProblems(m, { ...ok, killedBy: ['beta 用例'] })).not.toEqual([]);
    expect(resultProblems(m, { ...ok, restored: false })).not.toEqual([]);
    expect(resultProblems(m, { ...ok, skipped: 1 })).not.toEqual([]);
    expect(resultProblems(m, { ...ok, failed: 0, killedBy: [] })).not.toEqual([]);
  });

  it('锚点在源码里恰好出现一次;替换不同于锚点;杀手测试存在;mustKill ⊆ expectRed', async () => {
    for (const m of V1_D3D_MUTATIONS) {
      expect(m.edits.length, m.id).toBeGreaterThan(0);
      for (const e of m.edits) {
        const src = await readText(path.join(ROOT, e.file));
        expect(countOf(src, e.anchor), `${m.id}:${e.file}`).toBe(1);
        expect(e.replacement, m.id).not.toBe(e.anchor);
      }
      for (const t of m.tests) {
        expect(await exists(path.join(ROOT, 'test', t)), `${m.id}:${t}`).toBe(true);
      }
      for (const k of m.mustKill) {
        expect(
          m.expectRed.some((r) => k.includes(r) || r.includes(k)),
          `${m.id}:${k}`,
        ).toBe(true);
      }
    }
  });

  it('expectRed 的每一项都能在杀手测试文件的源码里找到', async () => {
    for (const m of V1_D3D_MUTATIONS) {
      const srcs = await Promise.all(m.tests.map((t) => readText(path.join(ROOT, 'test', t))));
      for (const r of m.expectRed) {
        expect(
          srcs.some((s) => s.includes(r)),
          `${m.id}:${r}`,
        ).toBe(true);
      }
    }
  });
});
