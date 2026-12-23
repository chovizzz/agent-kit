/**
 * `kw remote-store --stdio`(KW6 §20.5):ssh 远端助手的命令入口。参数恰为 `--stdio`;标准输入输出只走帧协议,
 * 本入口不向 stdout 写任何别的字节(错误只以退出码表达,不回显)。业务在 `remote/server.ts`。
 */
import { KwError } from '../ports/errors.js';
import { serveRemoteStore } from '../remote/server.js';
import type { RemoteStoreDeps, RemoteStoreIo } from '../remote/server.js';

export type RemoteStoreMainDeps = RemoteStoreDeps & { io: RemoteStoreIo | undefined };

/** 返回退出码:会话正常结束 0;参数不对 2;无标准流 / 违例 / 超时 3;内部错误 1。 */
export async function runRemoteStoreMain(
  args: readonly string[],
  d: RemoteStoreMainDeps,
): Promise<number> {
  try {
    if (args.length !== 1 || args[0] !== '--stdio')
      throw new KwError('E_CONFIG', { path: 'argv', reason: 'remote_store_args' });
    if (d.io === undefined) throw new KwError('E_REFUSED', { reason: 'remote_store_no_stdio' });
    const end = await serveRemoteStore(d.io, d);
    return end.kind === 'closed' ? 0 : 3;
  } catch (e) {
    return e instanceof KwError ? e.exitCode : 1;
  }
}
