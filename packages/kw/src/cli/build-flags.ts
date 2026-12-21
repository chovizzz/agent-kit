/**
 * `kw build` 真路径的旗标校验(CONTRACT §19.26-w9):`--run-id` / `--registry-root` 在 `corpus: real` 的非估算 build 上**必带**。
 * 调用点在 `readConfig` 之后、`assembleRealBuild` 之前(读任何环境变量之前;校验失败时 env 读取次数为 0);
 * 缺 -> `E_REFUSED{build_args_missing, flag}`,形状不符 -> `E_REFUSED{build_args_invalid, flag}`(形状规则 = `invalidRegistryFlagOf`,与 eval-judge 同一份)。
 * 夹具路径(非 real)带任一旗标 -> `E_REFUSED{registry_flags_gated_only}`,不静默忽略。纯函数,零 IO。
 */
import { KwError } from '../ports/errors.js';
import { invalidRegistryFlagOf } from './attempt-wire.js';
import type { Command } from './args.js';

type BuildCmd = Extract<Command, { cmd: 'build' }>;

export type BuildFlags = { readonly run_id: string; readonly registry_root: string };

export const hasBuildRegistryFlags = (c: BuildCmd): boolean =>
  c.runId !== undefined || c.registryRoot !== undefined;

export function buildFlagsOf(c: BuildCmd): BuildFlags {
  const missing = (flag: string): KwError =>
    new KwError('E_REFUSED', { reason: 'build_args_missing', flag });
  // MUTATION-ANCHOR: M-WIRE-BUILD-FLAGS-REQUIRED(缺旗标时取缺省 / 放行 -> 缺旗标用例红;真 build 不得有缺省 run_id:额度归属与登记都按它)
  if (c.runId === undefined) throw missing('--run-id');
  if (c.registryRoot === undefined) throw missing('--registry-root');
  const bad = invalidRegistryFlagOf(c.runId, c.registryRoot);
  if (bad !== null) throw new KwError('E_REFUSED', { reason: 'build_args_invalid', flag: bad });
  return { run_id: c.runId, registry_root: c.registryRoot };
}
