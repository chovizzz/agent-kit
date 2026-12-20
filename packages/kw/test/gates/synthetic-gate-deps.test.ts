import { describe, expect, it } from 'vitest';
import { srcFiles } from '../helpers/deps.js';

/**
 * KW5 W6(CONTRACT §19.26-w6)的合成批受闸入口依赖闸:
 * - 唯一换线位置 = `cli/synthetic-gate.ts` 的 `productionBatchPortsOf`(今天恒返回恒拒占位)与 `productionBatchCredentialReady`(今天恒假);
 *   换线提交只改这两处函数体并同步改本闸与 `batch-budget-deps.test.ts`;
 * - 本文件不碰进程 / 环境对象本体,不引真额度端口 / 账本视图;
 * - 装配顺序钉在源码上:预算核对 < 预检 < 凭据检查 < 装配 < 登记 < 管线装配;
 * - 登记库的写入口(registerAttemptStart / recordResult)只在 `cli/attempt-wire.ts` 出现。
 */
const strip = (s: string): string =>
  s.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/.*$/gm, '$1');
const src = (rel: string): string => strip(srcFiles().find((f) => f.rel === rel)?.text ?? '');
const GATE = 'cli/synthetic-gate.ts';

describe('依赖闸:合成批受闸入口(换线位置与装配顺序)', () => {
  it('扫描不是空转:入口存在,含两个生产取值函数', () => {
    const t = src(GATE);
    expect(t).toContain('export function productionBatchPortsOf');
    expect(t).toContain('export const productionBatchCredentialReady');
    expect(t).toContain('export async function assembleSyntheticBatchWith');
  });
  it('生产取值恒拒:端口函数体只返回 denyAllBatchBudgetPort;凭据检查恒假', () => {
    const t = src(GATE);
    // MUTATION-ANCHOR: M-WIRE-PROD-NOT-WIRED-SRC(换线改动出现在别处 / 取值不再恒拒 -> 此处红;换线提交需同时改本断言)
    expect(
      /export function productionBatchPortsOf\([^)]*\): BatchBudgetPort \{\s*(?:void \w+;\s*)*return denyAllBatchBudgetPort;\s*\}/.test(
        t,
      ),
    ).toBe(true);
    expect(/export const productionBatchCredentialReady = \(\): boolean => false;/.test(t)).toBe(
      true,
    );
  });
  it('生产包装只绑生产取值:assembleSyntheticBatch 里 port / credentialReady 恰为那两个函数', () => {
    const t = src(GATE);
    const at = t.indexOf('export function assembleSyntheticBatch(');
    expect(at).toBeGreaterThan(0);
    const body = t.slice(at);
    expect(body).toMatch(/port:\s*productionBatchPortsOf\(host,\s*cfg\)/);
    expect(body).toMatch(/credentialReady:\s*productionBatchCredentialReady\b/);
  });
  it('不引进程 / 真额度端口 / 账本视图;不对环境对象做下标读取(只经三个读取函数)', () => {
    const t = src(GATE);
    expect(/\bprocess\b/.test(t)).toBe(false);
    expect(t).not.toContain('createBatchQuotaBudgetPort');
    expect(t).not.toContain('createQuotaChargedView');
    expect(/host\.env\s*\[/.test(t)).toBe(false);
    expect(/\benv\s*\[/.test(t)).toBe(false);
  });
  it('装配顺序(源码位置):预算核对 < 预检 < 预扫描 < 凭据检查 < 装配 < 登记 < 管线装配', () => {
    const t = src(GATE);
    const at = t.indexOf('export async function assembleSyntheticBatchWith');
    const body = t.slice(at);
    const order = [
      'assertEndpointEnvNames(',
      'readSyntheticPins(',
      'endpointFromEnv(',
      'verifyBatchBudget(',
      'maxCallBoundOf(',
      'strictTodayCharged(',
      'prescanSyntheticPairs(',
      'credentialReady()',
      'approveForSyntheticBatch(',
      'registry.has(',
      'registry.register(',
      'wireModel(',
    ].map((n) => body.indexOf(n));
    for (const i of order) expect(i).toBeGreaterThan(-1);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });
  it('登记库写入口只在 attempt-wire:synthetic-gate / synthetic-run 不直接引 registry/', () => {
    for (const rel of [GATE, 'cli/synthetic-run.ts', 'cli/synthetic-flags.ts']) {
      expect(/from\s+'\.\.\/registry\//.test(src(rel)), rel).toBe(false);
      expect(
        /\b(registerAttemptStart|recordResult|assertAttemptCurrent)\b/.test(src(rel)),
        rel,
      ).toBe(false);
    }
  });
  it('real-gate / realcorpus 的 gate、budget 不被本块改动牵连:real-gate 不引合成批入口', () => {
    expect(src('cli/real-gate.ts')).not.toMatch(/synthetic-gate|endpoint-names/);
  });
});
