/**
 * `kw pull`(KW6 §20.4)的命令入口。开门表之外的后端在任何远端调用之前拒;`local` 没有远端可拉。
 * 远端后端(6a4 起为 ssh):装配 `remote-wiring.ts` 的端口,经 `remote/orchestrate.ts` 的 `remotePull` 持 build.lock 拉取。
 * 连接前的闸(开门表、真语料、审批、凭证)先于任何本机写;ssh 会话在结束时(含失败)关闭。
 */
import type { ValidatedConfig } from '../config/types.js';
import { KwError } from '../ports/errors.js';
import { assertBackendOpen } from './backends.js';
import { guardOf, storeEnv } from './compose.js';
import type { CliHost } from './host.js';
import { pullOnce, remoteWiringOf } from './remote-wiring.js';

export async function cmdPull(
  host: CliHost,
  cfg: ValidatedConfig,
  emit: (fields: Record<string, unknown>) => void,
): Promise<number> {
  assertBackendOpen(cfg.storage.backend);
  if (cfg.storage.backend === 'local')
    throw new KwError('E_REFUSED', { reason: 'pull_local_backend' });
  const w = remoteWiringOf(cfg, host, storeEnv(host));
  try {
    const r = await pullOnce(w, async () => {
      const guard = guardOf(cfg, host);
      await guard.createPrivateDir(cfg.paths.data_dir);
      await guard.createPrivateDir(cfg.storage.local.root);
    });
    emit({ pull: r.kind, ...(r.kind === 'empty' ? {} : { release_id: r.installed.release_id }) });
    return 0;
  } finally {
    w.close();
  }
}
