/**
 * `gate_internal` 重查探针(W0-41;D3f):逐项重读闸的**全局读口**(`facts/gate-globals.ts` 的 `GateGlobalInputs`),判断致因是否已消失。
 * 本文件**只含探针与封闭码表**(不 import lint / 预算 / 合并栈;输入类型是结构化的 {@link GateProbeSource},`GateGlobalInputs` 结构满足它),
 * 所以 `hold-facts.ts` 可以依赖它而不把闸读口栈带进命令路径闭包;装配在 `assemble-gate-probe.ts`。
 *
 * - 只读;任一成员失败 / 超时 / 返回畸形值 = `{ok:false, code}`(封闭码,不含路径与文本);失锁类错误原样上抛。
 * - 探针通过**不**授予任何候选通过(闸仍是每个候选的唯一放行点),也不保证下一轮不再熔断(候选相关致因不在这里)。
 */
import { RsiLockError } from '../lock-error.js';
import { PERSONAL_LOCK_LOST_CODE } from './commit-reasons.js';

/** 探针只关心「读不读得出、形状对不对」,不关心内容:所有成员都是惰性异步读 */
export interface GateProbeSource {
  kitRows(): Promise<unknown>;
  budgetProfile(): Promise<unknown>;
  renderInputs(): Promise<unknown>;
  indexProjectNames(): Promise<unknown>;
  frameworkSkillIds(): Promise<unknown>;
  stableCandidates(): Promise<unknown>;
  residents(): Promise<unknown>;
  ledger(): Promise<unknown>;
}

/** 封闭码表(`rsi auto resume` 的 `probe=<码>` 取值;不含路径 / 错误文本) */
export const GATE_PROBE_CODES = [
  'kit_rows',
  'budget_profile',
  'budget_inputs',
  'index_unreadable',
  'presets_unreadable',
  'records_unreadable',
  'ledger_unreadable',
  'unwired',
  'probe_timeout',
  'probe_error',
] as const;
export type ProbeCode = (typeof GATE_PROBE_CODES)[number];
export type ProbeResult = { ok: true } | { ok: false; code: ProbeCode };

/** 整体时限:显式常量,远大于单摘录复扫预算(`RSI_REDACT_TIMEOUT_MS` = 5s)的若干倍;超时 = 仍成立 */
export const GATE_PROBE_TIMEOUT_MS = 60_000;

/**
 * 失锁类错误(原样上抛,不折成探针码):任何 `RsiLockError`(含 rsi 锁 `lock_lost`),或个人锁丢失(按 `code` 判,与 `candidate-step` 同法;
 * 不 import `stage/errors.ts`——它在严格入口闭包外,`c1-inert` 钉住;`b-hold-facts.test.ts` 用真 `PersonalLockLost` 实例钉住)。
 */
export const isLockish = (e: unknown): boolean =>
  e instanceof RsiLockError || (e as { code?: unknown } | null)?.code === PERSONAL_LOCK_LOST_CODE;

type Step = readonly [ProbeCode, () => Promise<unknown>, 'array' | 'any'];

export async function probeGateGlobals(
  g: GateProbeSource,
  opts: { timeoutMs?: number } = {},
): Promise<ProbeResult> {
  const steps: readonly Step[] = [
    ['kit_rows', () => g.kitRows(), 'array'],
    ['budget_profile', () => g.budgetProfile(), 'any'],
    ['budget_inputs', () => g.renderInputs(), 'any'],
    ['index_unreadable', () => g.indexProjectNames(), 'array'],
    ['presets_unreadable', () => g.frameworkSkillIds(), 'array'],
    ['records_unreadable', () => g.stableCandidates(), 'array'],
    ['records_unreadable', () => g.residents(), 'array'],
    ['ledger_unreadable', () => g.ledger(), 'any'],
  ];
  // 超时后不再启动后续读口(迟到的当前步骤仍会收尾,但不会继续扫后面的 lint / 读盘)
  let timedOut = false;
  const run = async (): Promise<ProbeResult> => {
    for (const [code, fn, shape] of steps) {
      if (timedOut) return { ok: false, code: 'probe_timeout' };
      let v: unknown;
      try {
        v = await fn();
      } catch (e) {
        if (isLockish(e)) throw e;
        return { ok: false, code };
      }
      if (v === undefined || v === null || (shape === 'array' && !Array.isArray(v))) {
        return { ok: false, code };
      }
    }
    return { ok: true };
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<ProbeResult>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      resolve({ ok: false, code: 'probe_timeout' });
    }, opts.timeoutMs ?? GATE_PROBE_TIMEOUT_MS);
  });
  const running = run();
  // 超时后迟到的拒绝不得成为 unhandledRejection(超时本身已是「仍成立」)
  running.catch(() => undefined);
  try {
    return await Promise.race([running, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
