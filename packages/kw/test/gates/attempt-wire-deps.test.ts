import { describe, expect, it } from 'vitest';
import { srcFiles } from '../helpers/deps.js';

/**
 * KW5 W4(CONTRACT §19.26-w4)的接线依赖闸:
 * - `allowRemoteResponses: true` 只有三个传入点,都在 `cli/compose.ts`:`approveForSyntheticBatch`(合成批受闸入口,W6)、`approveForRegisteredEval`(真评测装配,§25,尚不可达)与私有的 `realBuildApproval`
 *   (按布尔位条件传入,KW5 W9 对 build 的条件解除);`approveForRealBuild` 恒传 false(旧入口仍拦),只有 `approveForRegisteredBuild` 传 true,且它的唯一调用方是 cli/main.ts。
 * - 真装配的 `attempt: null`(未接登记)在 W9 之后 `src/` 内归零(`kw build` 真路径恒传登记库签发的能力)。
 */
const strip = (s: string): string =>
  s.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/.*$/gm, '$1');
const src = (rel: string): string => strip(srcFiles().find((f) => f.rel === rel)?.text ?? '');

describe('依赖闸:attempt / 远端 responses 判别(KW5 W4 / W9)', () => {
  it('allowRemoteResponses: true 只在 compose 的三处传入:build 的条件位(realBuildApproval)、真评测入口与合成批入口,各在自己的函数体内;compose 里另有类型声明与读取', () => {
    const passers = srcFiles()
      .filter((f) => /\ballowRemoteResponses\s*:\s*true\b/.test(strip(f.text)))
      .map((f) => f.rel);
    // MUTATION-ANCHOR: M-WIRE-REMOTE-NEEDS-GATE-PASS(approveForRealBuild 传入 -> kw build 配 responses 非回环被放行)
    expect(passers).toEqual(['cli/compose.ts']);
    const code = src('cli/compose.ts');
    expect(code).toMatch(/allowRemoteResponses\?:\s*true/);
    const synthAt = code.indexOf('export function approveForSyntheticBatch');
    const synthEnd = code.indexOf('export function timerOf');
    const realAt = code.indexOf('function realBuildApproval');
    expect(synthAt).toBeGreaterThanOrEqual(0);
    expect(synthEnd).toBeGreaterThan(synthAt);
    expect(realAt).toBeGreaterThanOrEqual(0);
    const evalAt = code.indexOf('export function approveForRegisteredEval');
    expect(evalAt).toBeGreaterThan(realAt);
    expect(synthAt).toBeGreaterThan(evalAt);
    const all = [...code.matchAll(/\ballowRemoteResponses\s*:\s*true\b/g)].map((m) => m.index);
    expect(all).toHaveLength(3);
    // 传入点各一处:build 的条件位函数体内、真评测入口的函数体内、合成批入口的函数体内
    expect(all[0]).toBeGreaterThan(realAt);
    expect(all[0]).toBeLessThan(evalAt);
    expect(all[1]).toBeGreaterThan(evalAt);
    expect(all[1]).toBeLessThan(synthAt);
    expect(all[2]).toBeGreaterThan(synthAt);
    expect(all[2]).toBeLessThan(synthEnd);
    // 真评测入口:用途写死只有 answer,端点钉死,egress gated
    const ev = code.slice(evalAt, synthAt);
    expect(ev).toMatch(/purposes:\s*\['answer'\]/);
    expect(ev).toMatch(/pinnedEndpoint:\s*pass\.endpoint/);
    expect(ev).toMatch(/egress:\s*'gated'/);
    // build 一侧是条件传入(布尔位),不是无条件
    const helper = code.slice(realAt, evalAt);
    expect(helper).toMatch(/remoteResponses\s*\?\s*\{\s*allowRemoteResponses\s*:\s*true/);
  });
  it('approveForRealBuild 恒传 false(旧入口仍拦);approveForRegisteredBuild 传 true;二者共用 egress gated 的同一份装配', () => {
    const code = src('cli/compose.ts');
    const at = code.indexOf('export function approveForRealBuild');
    const mid = code.indexOf('export function approveForRegisteredBuild');
    const helperAt = code.indexOf('function realBuildApproval');
    expect(at).toBeGreaterThanOrEqual(0);
    expect(mid).toBeGreaterThan(at);
    expect(helperAt).toBeGreaterThan(mid);
    const oldBody = code.slice(at, mid);
    expect(oldBody).toMatch(/realBuildApproval\(cfg,\s*host,\s*pass,\s*false\)/);
    expect(oldBody).not.toMatch(/allowRemoteResponses|true/);
    const newBody = code.slice(mid, helperAt);
    expect(newBody).toMatch(/realBuildApproval\(cfg,\s*host,\s*pass,\s*true\)/);
    // 私有装配函数在 compose 内只有 1 处定义 + 2 处调用(旧入口 false / 受闸入口 true):多出第三个调用点即绕过 Q3 闸
    expect(strip(code).match(/\brealBuildApproval\(/g)).toHaveLength(3);
    const evalAt = code.indexOf('export function approveForRegisteredEval');
    expect(evalAt).toBeGreaterThan(helperAt);
    expect(code.slice(helperAt, evalAt)).toMatch(/egress:\s*'gated'/);
  });
  it('approveForRegisteredBuild 的调用方只有 cli/main.ts', () => {
    const callers = srcFiles()
      .filter((f) => /\bapproveForRegisteredBuild\b/.test(strip(f.text)))
      .map((f) => f.rel)
      .sort();
    expect(callers).toEqual(['cli/compose.ts', 'cli/main.ts']);
    // 对照:旧入口 approveForRealBuild 在 src 内只有 compose 自己(main 不再直接用)
    const old = srcFiles()
      .filter((f) => /\bapproveForRealBuild\b/.test(strip(f.text)))
      .map((f) => f.rel);
    expect(old).toEqual(['cli/compose.ts']);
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
  it('wirePipeline 真装配的 attempt:null 在 src 内零处(W9:kw build 真路径已接登记)', () => {
    // MUTATION-ANCHOR: M-WIRE-BUILD-NO-NULL-ATTEMPT(main.ts 的真路径退回 attempt: null -> 本断言红)
    const nulls = srcFiles()
      .filter((f) => /\battempt\s*:\s*null\b/.test(strip(f.text)))
      .map((f) => f.rel);
    expect(nulls).toEqual([]);
    // 检查器负例:有 null 的源文本会被发现
    expect(/\battempt\s*:\s*null\b/.test(strip('const r = { attempt: null };'))).toBe(true);
    expect(/\battempt\s*:\s*null\b/.test(strip('// attempt: null 只在注释里'))).toBe(false);
  });
  it('registry/attempt 的值导入者:cli/leak-scan.ts 与 cli/attempt-wire.ts;compose 只经 attempt-wire 取守卫', () => {
    const compose = srcFiles().find((f) => f.rel === 'cli/compose.ts')?.text ?? '';
    expect(/from\s+'\.\.\/registry\//.test(compose)).toBe(false);
    expect(/from\s+'\.\/attempt-wire\.js'/.test(compose)).toBe(true);
  });
  it('build / eval 真路径的登记 / 终态模块不直接引 registry/(只经 attempt-wire 的类型与注入端口)', () => {
    for (const rel of [
      'cli/build-attempt.ts',
      'cli/build-flags.ts',
      'cli/main.ts',
      'cli/eval-attempt.ts',
      'cli/real-eval.ts',
    ]) {
      const code = src(rel);
      expect(/from\s+'\.\.\/registry\//.test(code), rel).toBe(false);
      expect(/\b(registerAttemptStart|recordResult|assertAttemptCurrent)\b/.test(code), rel).toBe(
        false,
      );
    }
  });
});
