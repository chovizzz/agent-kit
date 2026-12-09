/**
 * 断网桩(纯 JS:既被测试进程的 setupFile 加载,也被真子进程用 `--import` 加载,子进程无法加载 .ts)。
 * 不含「原始 spawn 的留存口子」:那只属于测试进程的 setup/offline.ts,子进程拿不到。
 */
import childProcess from 'node:child_process';
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';

export const OFFLINE_MESSAGE = 'OFFLINE: network and child_process are disabled in kw tests';

function stub(mod, names) {
  for (const name of names) {
    if (!(name in mod)) continue;
    Object.defineProperty(mod, name, {
      configurable: true,
      writable: true,
      value: () => {
        throw new Error(`${OFFLINE_MESSAGE} (${name})`);
      },
    });
  }
}

export function installOfflineStubs() {
  stub(net, ['connect', 'createConnection', 'createServer']);
  stub(http, ['request', 'get', 'createServer']);
  stub(https, ['request', 'get', 'createServer']);
  stub(dns, [
    'lookup',
    'lookupService',
    'resolve',
    'resolve4',
    'resolve6',
    'resolveAny',
    'reverse',
  ]);
  stub(childProcess, [
    'spawn',
    'spawnSync',
    'exec',
    'execSync',
    'execFile',
    'execFileSync',
    'fork',
  ]);
  globalThis.fetch = () => {
    throw new Error(`${OFFLINE_MESSAGE} (fetch)`);
  };
  syncBuiltinESMExports();
}
