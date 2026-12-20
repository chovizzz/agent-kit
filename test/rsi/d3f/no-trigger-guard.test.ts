/**
 * D3f / W0-41 第 2 条的守卫:`gate_internal` 的 resume 重查列不含 `apply_failed` / `budget_high_legacy`,前提是 V1 下这两个码**没有触发方**。
 * 将来谁给它们接上触发 / 读口,本测试红:必须同时把它们加回 `RSI_RESUME_RECHECK.gate_internal`(并改契约 W0-41 第 2 条)后,再更新本文件的白名单。
 */
import * as path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import {
  RSI_AUTO_PAUSE_REASON_PHASE,
  RSI_AUTO_PHASE,
  phaseAtLeast,
} from '../../../src/contracts/rsi.js';
import { NO_PAUSE, RSI_RESUME_RECHECK, tripBreaker } from '../../../src/rsi/personal/breaker.js';
import { readDir, readText } from '../../../src/io/read-fs.js';

const SRC = path.resolve(import.meta.dirname, '../../../src');
/** 目录并发展开:机器忙时顺序 await 的往返延迟会累加成秒级墙钟(工作量不变,只是不再串行排队)。 */
async function walk(d: string): Promise<string[]> {
  const entries = await readDir(d);
  const parts = await Promise.all(
    entries.map(async (e): Promise<string[]> => {
      const p = path.join(d, e.name);
      if (e.isDirectory) return walk(p);
      return e.isFile && e.name.endsWith('.ts') ? [p] : [];
    }),
  );
  return parts.flat();
}
const rel = (f: string): string => path.relative(SRC, f).split(path.sep).join('/');
/** 只数**代码里的字符串字面量**(AST):注释 / 文档里提到码名不算触发点(那会让守卫对文字敏感而不是对接线敏感)。一次解析收齐全部字面量文本。 */
function literalsOf(text: string): Set<string> {
  const sf = ts.createSourceFile('x.ts', text, ts.ScriptTarget.Latest, false); // 只按子节点遍历字面量,不读 parent
  const found = new Set<string>();
  const visit = (n: ts.Node): void => {
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) found.add(n.text);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}
function hasLiteral(text: string, code: string): boolean {
  return literalsOf(text).has(code);
}
/**
 * 全 src 每个文件只读一次;只在「可能含该码名的字面量」时才解析,解析结果按文件缓存供后续码名复用。
 * 预筛是保守的、不会漏:字面量的值要等于码名,要么原文里就含码名子串,要么靠转义拼出来(原文必含反斜杠);两者都不满足的文件不可能命中。
 */
type SrcFile = { rel: string; text: string; lits?: Set<string> };
let srcFiles: Promise<SrcFile[]> | undefined;
const allFiles = (): Promise<SrcFile[]> =>
  (srcFiles ??= (async () => {
    const files = (await walk(SRC)).sort();
    return Promise.all(files.map(async (f) => ({ rel: rel(f), text: await readText(f) })));
  })().catch((e: unknown) => {
    srcFiles = undefined; // 失败不缓存
    throw e;
  }));
function mightMention(text: string, code: string): boolean {
  return text.includes(code) || text.includes('\\');
}
async function mentions(code: string): Promise<string[]> {
  const hits: string[] = [];
  for (const f of await allFiles()) {
    if (!mightMention(f.text, code)) continue;
    f.lits ??= literalsOf(f.text);
    if (f.lits.has(code)) hits.push(f.rel);
  }
  return hits.sort();
}

describe('字面量扫描自检', () => {
  it('只认代码里的字符串字面量:注释里的码名不算,反引号 / 双引号 / 单引号字面量都算', () => {
    expect(
      hasLiteral("// 'apply_failed'\n/** `apply_failed` */ const a = 1;", 'apply_failed'),
    ).toBe(false);
    expect(hasLiteral("const a = 'apply_failed';", 'apply_failed')).toBe(true);
    expect(hasLiteral('const a = "apply_failed";', 'apply_failed')).toBe(true);
    expect(hasLiteral('const a = `apply_failed`;', 'apply_failed')).toBe(true);
    expect(hasLiteral("const a = 'apply_failed_x';", 'apply_failed')).toBe(false);
  });
  it('预筛不漏:转义拼出的码名(原文不含码名子串)仍被解析命中;既无子串又无反斜杠的文件不可能命中', () => {
    const esc = "const a = 'apply\\u005ffailed';";
    expect(esc.includes('apply_failed')).toBe(false);
    expect(mightMention(esc, 'apply_failed')).toBe(true);
    expect(hasLiteral(esc, 'apply_failed')).toBe(true);
    expect(mightMention("const a = 'other';", 'apply_failed')).toBe(false);
  });
});

describe('V1 下 apply_failed / budget_high_legacy 无触发方', () => {
  it('apply_failed:V2 码,按期过滤(本期 tripBreaker 不发);源码里只出现在契约枚举、breaker、hold-facts', async () => {
    expect(RSI_AUTO_PAUSE_REASON_PHASE.apply_failed).toBe('V2');
    expect(phaseAtLeast(RSI_AUTO_PAUSE_REASON_PHASE.apply_failed, RSI_AUTO_PHASE)).toBe(false);
    expect(tripBreaker(NO_PAUSE, 'apply_failed', RSI_AUTO_PHASE).kind).toBe('phase_not_available');
    expect(await mentions('apply_failed')).toEqual([
      'contracts/rsi.ts',
      'rsi/personal/breaker.ts',
      'rsi/personal/hold-facts.ts',
    ]);
  });
  it('budget_high_legacy:生产的 evaluateTriggers 输入恒为 budgetUsedPct: 0 / budgetCausedByThisLoop: false(无占用百分比读口);字面量出现的文件白名单固定', async () => {
    const text = await readText(path.join(SRC, 'rsi/assemble-personal.ts'));
    expect(text).toMatch(/budgetUsedPct: 0,/);
    expect(text).toMatch(/budgetCausedByThisLoop: false,/);
    expect(await mentions('budget_high_legacy')).toEqual([
      'contracts/rsi.ts',
      'rsi/personal/breaker.ts',
      'rsi/personal/facts/production-facts.ts',
      'rsi/personal/hold-facts.ts',
    ]);
  });
  it('配套:gate_internal 的重查列恰为 {gate_internal, personal_repo_invalid}(不含上面两个无触发方的码)', () => {
    expect(RSI_RESUME_RECHECK.gate_internal).toEqual(['gate_internal', 'personal_repo_invalid']);
  });
});
