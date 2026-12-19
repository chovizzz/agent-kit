import { describe, expect, it } from 'vitest';
import { srcFiles } from '../helpers/deps.js';

/**
 * CONTRACT §19.26-wa1:上界公式的**模型名表**只许来自 `roleModelNames`(`adapters/wire-bound.ts` 那一份)。
 * 凡在 `wire-bound.ts` 之外使用上界公式(`wireInputUpperBound(` / `envelopeBound(` / `maxModelBytes(`)的源文件,
 * 必须引用 `roleModelNames`,且不得手写 `Object.values / keys / entries(...models)` 取表(再写一处就有第二套口径)。
 * 纯文本检查(注释已剥);检查器本身有负例。
 */
const stripComments = (s: string): string =>
  s.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/.*$/gm, '$1');
const USES_BOUND = /\b(?:wireInputUpperBound|envelopeBound|maxModelBytes)\s*\(/;
const HAND_ROLLED = /\bObject\.(?:values|keys|entries)\(\s*[\w$.?!]*models\b/;
const SHARED = /\broleModelNames\s*\(/;
const DEFINER = 'adapters/wire-bound.ts';

function violationsOf(files: ReadonlyMap<string, string>): string[] {
  const out: string[] = [];
  for (const [rel, text] of files) {
    if (rel === DEFINER) continue;
    const code = stripComments(text);
    if (!USES_BOUND.test(code)) continue;
    if (!SHARED.test(code)) out.push(`${rel}: 用上界公式但不经 roleModelNames`);
    if (HAND_ROLLED.test(code)) out.push(`${rel}: 手写取模型名表`);
  }
  return out;
}

describe('依赖闸:上界模型名表同源', () => {
  const real = new Map(srcFiles().map((f) => [f.rel, f.text]));
  it('扫描不是空转:四个已知调用方都被扫到;零违规', () => {
    const users = [...real]
      .filter(([rel, t]) => rel !== DEFINER && USES_BOUND.test(stripComments(t)))
      .map(([rel]) => rel)
      .sort();
    for (const m of [
      'adapters/http-adapter.ts',
      'cli/real-estimate.ts',
      'cli/real-eval-estimate.ts',
      'cli/synthetic-plans.ts',
    ])
      expect(users, m).toContain(m);
    expect(violationsOf(real)).toEqual([]);
  });
  it('定义处导出 roleModelNames', () => {
    expect(/export const roleModelNames\b/.test(real.get(DEFINER) ?? '')).toBe(true);
  });
  it('检查器负例:手写 Object.values 取表 / 不经共享函数 -> 发现', () => {
    const m = new Map([
      ['cli/a.ts', 'const m = Object.values(c.model.models); wireInputUpperBound(w, m, r);'],
      ['cli/b.ts', 'wireInputUpperBound(w, [x.verify], r);'],
      ['cli/c.ts', 'const m = roleModelNames(c.model.models); wireInputUpperBound(w, m, r);'],
      ['cli/d.ts', '// wireInputUpperBound( 只在注释里\nconst a = 1;'],
    ]);
    const v = violationsOf(m);
    expect(v.filter((x) => x.startsWith('cli/a.ts')).length).toBe(2);
    expect(v.filter((x) => x.startsWith('cli/b.ts')).length).toBe(1);
    expect(v.filter((x) => x.startsWith('cli/c.ts') || x.startsWith('cli/d.ts'))).toEqual([]);
  });
});
