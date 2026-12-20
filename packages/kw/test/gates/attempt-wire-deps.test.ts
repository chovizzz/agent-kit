import { describe, expect, it } from 'vitest';
import { srcFiles } from '../helpers/deps.js';

/**
 * KW5 W4(CONTRACT §19.26-w4)的接线依赖闸:
 * - `allowRemoteResponses: true` 目前没有任何传入点(只由将来的合成批受闸入口传入);`approveForRealBuild` 不传、egress 为 gated。
 * - 真装配的 `attempt: null`(未接登记)只许出现在 cli/main.ts 一处,接线块换成真能力后应归零。
 */
const strip = (s: string): string =>
  s.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/.*$/gm, '$1');
const src = (rel: string): string => strip(srcFiles().find((f) => f.rel === rel)?.text ?? '');

describe('依赖闸:attempt / 远端 responses 判别(KW5 W4)', () => {
  it('没有任何 src 文件传入 allowRemoteResponses: true;compose 里只有类型声明与读取', () => {
    const passers = srcFiles()
      .filter((f) => /\ballowRemoteResponses\s*:\s*true\b/.test(strip(f.text)))
      .map((f) => f.rel);
    // MUTATION-ANCHOR: M-WIRE-REMOTE-NEEDS-GATE-PASS(approveForRealBuild 传入 -> kw build 配 responses 非回环被放行)
    expect(passers).toEqual([]);
    expect(src('cli/compose.ts')).toMatch(/allowRemoteResponses\?:\s*true/);
  });
  it('approveForRealBuild 的装配范围:egress gated,不含 allowRemoteResponses', () => {
    const code = src('cli/compose.ts');
    const at = code.indexOf('export function approveForRealBuild');
    const end = code.indexOf('export function timerOf');
    expect(at).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(at);
    const body = code.slice(at, end);
    expect(body).toMatch(/egress:\s*'gated'/);
    expect(body).not.toMatch(/allowRemoteResponses/);
  });
  it('approveForJudgeEval 的装配范围:egress loopback_replay', () => {
    const code = src('cli/compose.ts');
    const at = code.indexOf('export function approveForJudgeEval');
    const end = code.indexOf('const sortedEntries');
    expect(at).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(at);
    const body = code.slice(at, end);
    expect(body).toMatch(/egress:\s*'loopback_replay'/);
  });
  it('wirePipeline 真装配的 attempt:null 只出现在 cli/main.ts', () => {
    const nulls = srcFiles()
      .filter((f) => /\battempt\s*:\s*null\b/.test(strip(f.text)))
      .map((f) => f.rel);
    expect(nulls).toEqual(['cli/main.ts']);
  });
  it('registry/attempt 的值导入者:cli/leak-scan.ts 与 cli/attempt-wire.ts;compose 只经 attempt-wire 取守卫', () => {
    const compose = srcFiles().find((f) => f.rel === 'cli/compose.ts')?.text ?? '';
    expect(/from\s+'\.\.\/registry\//.test(compose)).toBe(false);
    expect(/from\s+'\.\/attempt-wire\.js'/.test(compose)).toBe(true);
  });
});
