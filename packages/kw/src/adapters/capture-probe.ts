/**
 * 植入自测的探针入口(CONTRACT §19.20;S5.5-c2):由自测经**同一个** `CapturePort.launch` 以参数数组启动(`node <本文件>`)。
 * 向 stdout / stderr 各写自己频道的标记,并在 4 个 `KW_CAPTURE_*` 目录各写一个含该频道标记的 `probe.txt`(独占创建 0600)。
 * 标记经 `KW_PROBE_*` 环境变量传入(`ports/capture.ts` 的 `PROBE_ENV_OF`);读 env 是它与自测之间的私有协议,不是 kw 配置。
 * 不联网、不读任何密钥、不启动子进程;只在自己是进程入口时运行。
 */
import { realpathSync, writeFileSync, writeSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { PROBE_ENV_OF, PROBE_FILE } from '../ports/capture.js';
import { DIR_CHANNELS, DIR_ENV_OF } from './capture-protocol.js';

/** 退出码:0 = 全部写出;1 = 缺 / 空的环境变量或写入失败。不打印任何环境内容。 */
export function probeMain(env: Readonly<Record<string, string | undefined>>): number {
  try {
    const need = (k: string): string => {
      const v = env[k];
      if (typeof v !== 'string' || v.length === 0) throw new Error('env');
      return v;
    };
    writeSync(1, `${need(PROBE_ENV_OF.proc_stdout)}\n`);
    writeSync(2, `${need(PROBE_ENV_OF.proc_stderr)}\n`);
    for (const ch of DIR_CHANNELS)
      writeFileSync(`${need(DIR_ENV_OF[ch])}/${PROBE_FILE}`, `${need(PROBE_ENV_OF[ch])}\n`, {
        flag: 'wx',
        mode: 0o600,
      });
    return 0;
  } catch {
    return 1;
  }
}

/** 仅当本文件就是进程入口时运行(被别的模块 import 时不产生副作用)。 */
function isEntry(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}
if (isEntry()) process.exitCode = probeMain(process.env);
