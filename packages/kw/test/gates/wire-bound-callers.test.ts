import { describe, expect, it } from 'vitest';
import { srcFiles } from '../helpers/deps.js';

/**
 * CONTRACT §19.26-wa1:上界公式的**模型名表**只许来自 `roleModelNames`(`adapters/wire-bound.ts` 那一份)。
 * 凡在 `wire-bound.ts` 之外使用上界公式(`wireInputUpperBound(` / `envelopeBound(` / `maxModelBytes(`)的源文件,
 * 必须引用 `roleModelNames` 或 `answerModelNames`,且不得手写 `Object.values / keys / entries(...models)` 取表(再写一处就有第二套口径),
 * 也不得在 `roleModelNames(...)` 之后自己追加名字(§19.26-c6:追加答题模型名只许经 `answerModelNames`)。
 * 纯文本检查(注释已剥);检查器本身有负例。
 */
const stripComments = (s: string): string =>
  s.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/.*$/gm, '$1');
const USES_BOUND = /\b(?:wireInputUpperBound|envelopeBound|maxModelBytes)\s*\(/;
const HAND_ROLLED = /\bObject\.(?:values|keys|entries)\(\s*[\w$.?!]*models\b/;
const SHARED = /\b(?:roleModelNames|answerModelNames)\s*\(/;
const HAND_APPENDED = /\.\.\.\s*roleModelNames\s*\(|\broleModelNames\s*\([^;]*?\)\s*\.concat\b/;
const DEFINER = 'adapters/wire-bound.ts';

/** 先把 roleModelNames 的结果赋给变量,再往里追加(push / unshift / splice / concat / 展开)。 */
function appendsLater(code: string): boolean {
  const assigned = code.matchAll(
    /\b(?:const|let|var)\s+(\w+)\s*(?::[^=;]+)?=\s*(?:\[\s*\.\.\.\s*)?roleModelNames\s*\(/g,
  );
  return [...assigned].some(([, n]) =>
    new RegExp(
      `(?<![\\w.])${n}\\s*\\.\\s*(?:push|unshift|splice|concat)\\s*\\(|\\.\\.\\.\\s*${n}\\b`,
    ).test(code),
  );
}

function violationsOf(files: ReadonlyMap<string, string>): string[] {
  const out: string[] = [];
  for (const [rel, text] of files) {
    if (rel === DEFINER) continue;
    const code = stripComments(text);
    if (!USES_BOUND.test(code)) continue;
    if (!SHARED.test(code)) out.push(`${rel}: 用上界公式但不经 roleModelNames / answerModelNames`);
    if (HAND_APPENDED.test(code) || appendsLater(code)) out.push(`${rel}: 手写追加模型名`);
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
  it('定义处导出 roleModelNames / answerModelNames', () => {
    expect(/export const roleModelNames\b/.test(real.get(DEFINER) ?? '')).toBe(true);
    expect(/export function answerModelNames\b/.test(real.get(DEFINER) ?? '')).toBe(true);
  });
  it('答题模型名表只给真适配器与 eval 估算用:build 估算与合成批计划只用三个角色名(答题名不得改变它们的上界)', () => {
    const users = [...real]
      .filter(([rel, t]) => rel !== DEFINER && /\banswerModelNames\b/.test(stripComments(t)))
      .map(([rel]) => rel)
      .sort();
    // MUTATION-ANCHOR: M-C6-ANSWER-NAMES-USERS(build 估算 / 合成批改用答题名表,或 eval 估算改回手写追加 -> 此处或上面的零违规断言红)
    expect(users).toEqual(['adapters/http-adapter.ts', 'cli/real-eval-estimate.ts']);
  });
  it('检查器负例:手写 Object.values 取表 / 不经共享函数 -> 发现', () => {
    const m = new Map([
      ['cli/a.ts', 'const m = Object.values(c.model.models); wireInputUpperBound(w, m, r);'],
      ['cli/b.ts', 'wireInputUpperBound(w, [x.verify], r);'],
      ['cli/c.ts', 'const m = roleModelNames(c.model.models); wireInputUpperBound(w, m, r);'],
      ['cli/d.ts', '// wireInputUpperBound( 只在注释里\nconst a = 1;'],
      ['cli/e.ts', 'const m = [...roleModelNames(x.models), a]; wireInputUpperBound(w, m, r);'],
      ['cli/f.ts', 'const m = roleModelNames(x.models).concat(a); wireInputUpperBound(w, m, r);'],
      ['cli/g.ts', 'const m = answerModelNames(x.models, a); wireInputUpperBound(w, m, r);'],
      ['cli/h.ts', 'const m = roleModelNames(x.models); m.push(a); wireInputUpperBound(w, m, r);'],
      [
        'cli/i.ts',
        'let m: string[] = roleModelNames(x.models);\nconst n = [...m, a]; wireInputUpperBound(w, n, r);',
      ],
      [
        'cli/j.ts',
        'const m = roleModelNames(x.models); rows.push(a); wireInputUpperBound(w, m, r);',
      ],
    ]);
    const v = violationsOf(m);
    expect(v.filter((x) => x.startsWith('cli/a.ts')).length).toBe(2);
    expect(v.filter((x) => x.startsWith('cli/b.ts')).length).toBe(1);
    for (const f of ['cli/e.ts', 'cli/f.ts', 'cli/h.ts', 'cli/i.ts'])
      expect(
        v.filter((x) => x.startsWith(f)),
        f,
      ).toEqual([`${f}: 手写追加模型名`]);
    expect(v.filter((x) => /^cli\/[cdgj]\.ts/.test(x))).toEqual([]);
  });
});
