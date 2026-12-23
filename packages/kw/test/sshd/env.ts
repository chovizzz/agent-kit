/**
 * KW6 6a3 `ssh-sshd`(重型):一次性 sshd 容器的连接参数,由 `test/sshd/run.sh` 经环境变量给出。缺任何一项即抛错
 * (不跳过:这组用例只在 run.sh 里跑,缺参数说明装配错了)。容器只绑回环;存放目录在容器内的命名卷上,
 * 原始存储断言经容器内常驻的读写进程(`raw-store-serve.mjs`,`docker exec -i`)。
 */
import { REMOTE_COMMAND } from '../../src/remote/ssh-transport.js';
import type { SpawnPort, SshTrustFiles } from '../../src/remote/ssh-transport.js';
import { SSHD_CONTAINER, spawnDockerExecPiped, spawnSshPiped } from '../helpers/real-process.js';
import type { RawStore } from '../helpers/ssh-bench.js';
import { rawStoreOverProcess } from './raw-store-client.js';

export type SshdEnv = {
  host: 'localhost';
  port: number;
  user: string;
  trust: SshTrustFiles;
  /** 指纹不符的 known_hosts(负例用)。 */
  wrongKnownHosts: string;
  /** 容器内的存放根目录(命名卷)。 */
  remoteBase: string;
  /** 同一数据目录在容器里的第二个挂载点(目标身份改变的用例用)。 */
  remoteAltBase: string;
  spawn: SpawnPort;
  argvSeen: string[][];
  /** 存放根目录的原始读写(首次调用时启动容器内读写进程;`closeRaw` 结束它)。 */
  raw(): RawStore;
  closeRaw(): void;
};

const need = (k: string): string => {
  const v = process.env[k];
  if (typeof v !== 'string' || v === '')
    throw new Error(`ssh-sshd: ${k} unset (run via test/sshd/run.sh)`);
  return v;
};

let cached: SshdEnv | null = null;

export function sshdEnv(): SshdEnv {
  if (cached !== null) return cached;
  const port = Number(need('KW_SSHD_PORT'));
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535)
    throw new Error('ssh-sshd: bad port');
  const container = need('KW_SSHD_CONTAINER');
  if (!SSHD_CONTAINER.test(container)) throw new Error('ssh-sshd: container');
  const remoteBase = need('KW_SSHD_REMOTE_BASE');
  // 容器内读写进程的根目录固定为 /srv/kw(见 spawnDockerExecPiped)
  if (remoteBase !== '/srv/kw') throw new Error('ssh-sshd: remote base');
  const remoteAltBase = need('KW_SSHD_REMOTE_ALT_BASE');
  if (!/^\/[A-Za-z0-9._/-]+$/.test(remoteAltBase) || remoteAltBase === remoteBase)
    throw new Error('ssh-sshd: remote alt base');
  const argvSeen: string[][] = [];
  const spawn: SpawnPort = (file, args, env) => {
    argvSeen.push([file, ...args]);
    // 只换 ssh 可执行文件的位置(固定表);参数照用 sshArgv 的结果,远端命令固定
    if (file !== 'ssh' || args.slice(-REMOTE_COMMAND.length).join(' ') !== REMOTE_COMMAND.join(' '))
      throw new Error('ssh-sshd: unexpected ssh invocation');
    return spawnSshPiped(args, { ...env });
  };
  let raw: ReturnType<typeof rawStoreOverProcess> | null = null;
  cached = {
    host: 'localhost',
    port,
    user: need('KW_SSHD_USER'),
    trust: { knownHosts: need('KW_SSHD_KNOWN_HOSTS'), identity: need('KW_SSHD_KEY') },
    wrongKnownHosts: need('KW_SSHD_WRONG_KNOWN_HOSTS'),
    remoteBase,
    remoteAltBase,
    spawn,
    argvSeen,
    raw: () => (raw ??= rawStoreOverProcess(spawnDockerExecPiped(container))),
    closeRaw: () => {
      raw?.close();
      raw = null;
    },
  };
  return cached;
}
