/**
 * `kw pull`(KW6 §20.4)的命令入口。开门表之外的后端在任何远端调用之前拒;`local` 没有远端可拉。
 * 远端端口的生产实现(ssh 6a3、对象存储 6b1)接线后,这里改为装配 `remote/orchestrate.ts` 的 `remotePull`(持 build.lock)。
 */
import type { ValidatedConfig } from '../config/types.js';
import { KwError } from '../ports/errors.js';
import { assertBackendOpen } from './backends.js';

export async function cmdPull(cfg: Pick<ValidatedConfig, 'storage'>): Promise<number> {
  assertBackendOpen(cfg.storage.backend);
  if (cfg.storage.backend === 'local')
    throw new KwError('E_REFUSED', { reason: 'pull_local_backend' });
  // 开门表里只有 local 时不可达;远端名进表而生产端口未接线时仍 fail-closed
  throw new KwError('E_BACKEND_UNAVAILABLE', { backend: cfg.storage.backend, reason: 'not_wired' });
}
