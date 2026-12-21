import { describe, expect, it } from 'vitest';
import { importsOf, srcFiles } from '../helpers/deps.js';

/**
 * KW5 W6 / ws(CONTRACT §19.26-w6、§19.26-ws)的合成批受闸入口依赖闸:
 * - 唯一换线位置 = `cli/synthetic-gate.ts` 的 `productionBatchPortsOf`(真额度端口 + 账本只读视图 + 真目录探测)与 `productionBatchCredentialReady`(`api_key_env` 所指变量存在且非空);
 * - 本文件不碰进程对象;环境对象只在凭据检查函数内按配置指名的变量读一次,其余位置不对环境对象做下标读取;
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
    expect(t).toContain('export function productionBatchCredentialReady');
    expect(t).toContain('export async function assembleSyntheticBatchWith');
  });
  it('生产取值:端口函数体接真额度端口 + 账本视图 + 目录探测,不再取恒拒占位;凭据检查读配置指名的变量', () => {
    const t = src(GATE);
    const at = t.indexOf('export function productionBatchPortsOf');
    const body = t.slice(at, t.indexOf('export function productionBatchCredentialReady'));
    // MUTATION-ANCHOR: M-WIRE-PROD-QUOTA-SRC(端口函数体换回恒拒 / 不经额度视图 / 不传目录探测 -> 此处红)
    expect(body).toContain('createBatchQuotaBudgetPort(');
    expect(body).toContain('createQuotaChargedView(');
    expect(body).toMatch(/ledgerDirExists:\s*async/);
    expect(body).toContain('FsNotFoundError');
    expect(body).toContain('`${cfg.paths.data_dir}/ledger`');
    expect(body).not.toContain('denyAllBatchBudgetPort');
    expect(t).not.toContain('denyAllBatchBudgetPort');
    // MUTATION-ANCHOR: M-WIRE-PROD-CRED-CHECK-SRC(凭据检查恒真 / 不读配置指名的变量 / 不拒空串 -> 此处红)
    const cat = t.indexOf('export function productionBatchCredentialReady');
    const cbody = t.slice(cat, t.indexOf('\n}\n', cat));
    expect(cbody).toContain('cfg.model.api_key_env');
    expect(cbody).toMatch(/env\[name\]/);
    expect(cbody).toMatch(/!==\s*undefined\s*&&\s*\w+\s*!==\s*''/);
  });
  it('生产包装只绑生产取值:assembleSyntheticBatch 里 port / credentialReady 恰为那两个函数', () => {
    const t = src(GATE);
    const at = t.indexOf('export function assembleSyntheticBatch(');
    expect(at).toBeGreaterThan(0);
    const body = t.slice(at);
    expect(body).toMatch(/port:\s*productionBatchPortsOf\(host,\s*cfg\)/);
    expect(body).toMatch(
      /credentialReady:\s*\(\)\s*=>\s*productionBatchCredentialReady\(host\.env,\s*cfg\)/,
    );
  });
  it('不引进程对象;环境对象下标读取只出现在凭据检查函数里(一处),别处只经三个读取函数', () => {
    const t = src(GATE);
    expect(/\bprocess\b/.test(t)).toBe(false);
    expect(/host\.env\s*\[/.test(t)).toBe(false);
    const cat = t.indexOf('export function productionBatchCredentialReady');
    const cend = t.indexOf('\n}\n', cat);
    const rest = t.slice(0, cat) + t.slice(cend);
    expect(/\benv\s*\[/.test(rest)).toBe(false);
    expect(t.match(/\benv\s*\[/g)).toHaveLength(1);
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
  it('real-gate 不引合成批入口,唯一例外:凭据检查函数 productionBatchCredentialReady(§19.26-wb:build 换线复用同一份,不抄第二份);不引 endpoint-names', () => {
    const t = src('cli/real-gate.ts');
    // 与合成批入口的唯一连接 = 这一条具名值导入
    expect(importsOf(t).filter((m) => /synthetic-gate\.js$/.test(m))).toEqual([
      './synthetic-gate.js',
    ]);
    expect(t).toMatch(
      /import\s*\{\s*productionBatchCredentialReady\s*\}\s*from\s*['"]\.\/synthetic-gate\.js['"]/,
    );
    expect(src('cli/real-gate.ts')).not.toMatch(
      /assembleSyntheticBatch|syntheticGate|productionBatchPortsOf|endpoint-names/,
    );
  });
});
