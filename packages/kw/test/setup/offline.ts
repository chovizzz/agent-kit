/**
 * 断网断言(ROADMAP 1a 放行线 5):测试进程里 net / http / https / dns / child_process(以及 fetch)被打桩为抛错,
 * 整套测试仍须全绿——证明 1a 库不依赖任何网络或子进程。打桩在每个测试 worker 启动时安装。
 */
import childProcess from 'node:child_process';
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';

export const OFFLINE_MESSAGE = 'OFFLINE: network and child_process are disabled in kw tests';

function stub(mod: object, names: readonly string[]): void {
  for (const name of names) {
    if (!(name in mod)) continue;
    Object.defineProperty(mod, name, {
      configurable: true,
      writable: true,
      value: (): never => {
        throw new Error(`${OFFLINE_MESSAGE} (${name})`);
      },
    });
  }
}

stub(net, ['connect', 'createConnection', 'createServer']);
stub(http, ['request', 'get', 'createServer']);
stub(https, ['request', 'get', 'createServer']);
stub(dns, ['lookup', 'lookupService', 'resolve', 'resolve4', 'resolve6', 'resolveAny', 'reverse']);
stub(childProcess, ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']);
(globalThis as { fetch?: unknown }).fetch = (): never => {
  throw new Error(`${OFFLINE_MESSAGE} (fetch)`);
};
syncBuiltinESMExports();
