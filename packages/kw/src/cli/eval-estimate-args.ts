/**
 * `kw eval --estimate` 的旗标校验(CONTRACT §19.22,S5.2b-2;在读配置、读任何 env 之前)。
 * 顺序:`--config` 显式且规范 -> 互斥旗标(`--control-script` / `--eval-max-tokens` / `--out` 出现即拒)-> 三个输入路径 ->
 * `--build-plan-sha256`(必带,64 位小写 hex)。非 `corpus: real` 的拒绝(`eval_estimate_real_only`)在读到配置之后由调用方做。
 */
import { KwError } from '../ports/errors.js';
import type { Command } from './args.js';
import { evalFlagPath } from './eval-run.js';
import type { EvalEstimateArgs } from './real-eval-estimate.js';

const HEX64 = /^[0-9a-f]{64}$/;

export function evalEstimateArgsOf(
  c: Extract<Command, { cmd: 'eval' }>,
  config: string | undefined,
): EvalEstimateArgs {
  evalFlagPath('--config', config);
  // MUTATION-ANCHOR: M-EVALEST-FLAG-CLASH(估算同时带控制脚本 / 额度 / 输出路径不拒 -> 估算入口悄悄忽略了本应触发真跑参数的旗标)
  for (const [flag, v] of [
    ['--control-script', c.controlScript],
    ['--eval-max-tokens', c.evalMaxTokens],
    ['--out', c.out],
  ] as const)
    if (v !== undefined) throw new KwError('E_REFUSED', { reason: 'estimate_flag_clash', flag });
  const questions = evalFlagPath('--questions', c.questions);
  const evalLock = evalFlagPath('--eval-lock', c.evalLock);
  const evalLockSha256 = evalFlagPath('--eval-lock-sha256', c.evalLockSha256);
  const sha = c.buildPlanSha256;
  if (sha === undefined || !HEX64.test(sha))
    throw new KwError('E_REFUSED', { reason: 'build_plan_required' });
  return { questions, evalLock, evalLockSha256, buildPlanSha256: sha };
}
