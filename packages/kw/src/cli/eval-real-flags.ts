/**
 * `kw eval` 真语料分支的旗标校验(CONTRACT §26 第 3 条):`--release` / `--run-id` / `--registry-root` 三个都必带。
 * 调用点在 `readConfig` 之后、读任何环境变量与过闸之前;缺 -> `E_REFUSED{eval_args_missing, flag}`,形状不符 -> `E_REFUSED{eval_args_invalid, flag}`
 * (登记旗标的形状规则 = `invalidRegistryFlagOf`,与 build / eval-judge 同一份)。夹具评测带任何一个 -> `E_REFUSED{registry_flags_gated_only}`。纯函数,零 IO。
 */
import { KwError } from '../ports/errors.js';
import { isReleaseIdShape } from '../realcorpus/records.js';
import { invalidRegistryFlagOf } from './attempt-wire.js';
import type { Command } from './args.js';

export type EvalRealFlags = {
  readonly release_id: string;
  readonly run_id: string;
  readonly registry_root: string;
};
type EvalCmd = Pick<Extract<Command, { cmd: 'eval' }>, 'release' | 'runId' | 'registryRoot'>;

const refuse = (reason: string, flag?: string): KwError =>
  new KwError('E_REFUSED', { reason, ...(flag !== undefined ? { flag } : {}) });

/** real -> 校验过的三个值;非 real -> 不得带(返回 null)。 */
export function evalRealFlagsOf(c: EvalCmd, corpus: string): EvalRealFlags | null {
  const { release, runId, registryRoot } = c;
  if (corpus !== 'real') {
    // MUTATION-ANCHOR: M-EVALFLAGS-FIXTURE-DENY(去掉 -> 夹具评测悄悄忽略发布版 / 登记旗标,看起来像登记过)
    if (release !== undefined || runId !== undefined || registryRoot !== undefined)
      throw refuse('registry_flags_gated_only');
    return null;
  }
  // MUTATION-ANCHOR: M-EVALFLAGS-REQUIRED(缺旗标时取缺省 / 放行 -> 评测「当前」版本,或用自造的 run_id)
  if (release === undefined) throw refuse('eval_args_missing', '--release');
  if (runId === undefined) throw refuse('eval_args_missing', '--run-id');
  if (registryRoot === undefined) throw refuse('eval_args_missing', '--registry-root');
  if (!isReleaseIdShape(release)) throw refuse('eval_args_invalid', '--release');
  const bad = invalidRegistryFlagOf(runId, registryRoot);
  if (bad !== null) throw refuse('eval_args_invalid', bad);
  return { release_id: release, run_id: runId, registry_root: registryRoot };
}
