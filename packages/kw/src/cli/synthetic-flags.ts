/**
 * `kw eval-judge` 受闸入口的旗标校验(CONTRACT §19.26-w6):`--kind` / `--run-id` / `--registry-root` 三个必带。
 * 调用顺序(§10-2,旗标顺序 b):先 `readConfig`(不读 `api_key_env` / `endpoint_env`、不触网)-> 按配置分流 -> **只有**受闸路径才校验它们,
 * 所以校验之前环境变量读取次数为 0;缺 -> `E_REFUSED{eval_judge_args_missing, flag}`,形状不符 -> `E_REFUSED{eval_judge_args_invalid, flag}`。
 * 旧路径(回环 + 夹具重放)带任一新旗标 -> `E_REFUSED{registry_flags_gated_only}`,不静默忽略。纯函数,零 IO。
 */
import { KwError } from '../ports/errors.js';
import { invalidRegistryFlagOf } from './attempt-wire.js';
import type { Command } from './args.js';
import type { SyntheticFlags } from './synthetic-gate.js';

type JudgeCmd = Extract<Command, { cmd: 'eval-judge' }>;

export const hasRegistryFlags = (c: JudgeCmd): boolean =>
  c.kind !== undefined || c.runId !== undefined || c.registryRoot !== undefined;

export function syntheticFlagsOf(c: JudgeCmd): SyntheticFlags {
  const missing = (flag: string): KwError =>
    new KwError('E_REFUSED', { reason: 'eval_judge_args_missing', flag });
  // MUTATION-ANCHOR: M-WIRE-KIND-REQUIRED(缺 --kind 时取缺省 kind -> 缺旗标用例红;不得有缺省:smoke 与质量批的额度 / 判据不同)
  if (c.kind === undefined) throw missing('--kind');
  if (c.runId === undefined) throw missing('--run-id');
  if (c.registryRoot === undefined) throw missing('--registry-root');
  if (c.kind !== 'judge_quality' && c.kind !== 'smoke')
    throw new KwError('E_REFUSED', { reason: 'eval_judge_args_invalid', flag: '--kind' });
  const bad = invalidRegistryFlagOf(c.runId, c.registryRoot);
  if (bad !== null)
    throw new KwError('E_REFUSED', { reason: 'eval_judge_args_invalid', flag: bad });
  return { kind: c.kind, run_id: c.runId, registry_root: c.registryRoot };
}
