/**
 * D3f / W0-41 第 2 条的守卫:`gate_internal` 的 resume 重查列不含 `apply_failed` / `budget_high_legacy`,前提是 V1 下这两个码**没有触发方**。
 * 将来谁给它们接上触发 / 读口,本测试红:必须同时把它们加回 `RSI_RESUME_RECHECK.gate_internal`(并改契约 W0-41 第 2 条)后,再更新本文件的白名单。
 */
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  RSI_AUTO_PAUSE_REASON_PHASE,
  RSI_AUTO_PHASE,
  phaseAtLeast,
} from '../../../src/contracts/rsi.js';
import { NO_PAUSE, RSI_RESUME_RECHECK, tripBreaker } from '../../../src/rsi/personal/breaker.js';
import { readDir, readText } from '../../../src/io/read-fs.js';

const SRC = path.resolve(import.meta.dirname, '../../../src');
async function walk(d: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readDir(d)) {
    const p = path.join(d, e.name);
    if (e.isDirectory) out.push(...(await walk(p)));
    else if (e.isFile && e.name.endsWith('.ts')) out.push(p);
  }
  return out;
}
const rel = (f: string): string => path.relative(SRC, f).split(path.sep).join('/');
async function mentions(code: string): Promise<string[]> {
  const hits: string[] = [];
  for (const f of await walk(SRC))
    if ((await readText(f)).match(new RegExp(`['"\`]${code}['"\`]`)) !== null) hits.push(rel(f));
  return hits.sort();
}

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
