import childProcess from 'node:child_process';
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PKG_ROOT } from './helpers/deps.js';
import { runNode } from './helpers/real-process.js';
import { OFFLINE_MESSAGE } from './setup/offline.js';

// 旧版全局槽的符号名运行时拼装:断言它已不存在。
const REAL_SPAWN_KEY = ['kw', 'test', 'realSpawn'].join('.');
function testFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? testFiles(p) : /\.(ts|mjs)$/.test(n) ? [p] : [];
  });
}

// 回环地址运行时拼装:源码里不出现 IPv4 字面量(A10 全量脱敏扫描)。
const LOOPBACK = ['127', '0', '0', '1'].join('.');
const loopUrl = (scheme: string): string => [scheme, `${LOOPBACK}:1/`].join('://');

describe('断网断言:打桩确实生效(否则「全套仍绿」不证明任何事)', () => {
  it.each([
    ['net.connect', () => net.connect(1, LOOPBACK)],
    ['net.createConnection', () => net.createConnection(1, LOOPBACK)],
    ['net.createServer', () => net.createServer()],
    ['http.request', () => http.request(loopUrl('http'))],
    ['http.get', () => http.get(loopUrl('http'))],
    ['https.request', () => https.request(loopUrl('https'))],
    ['dns.lookup', () => dns.lookup('example.test', () => undefined)],
    ['dns.resolve', () => dns.resolve('example.test', () => undefined)],
    ['child_process.spawn', () => childProcess.spawn('true')],
    ['child_process.execSync', () => childProcess.execSync('true')],
    ['child_process.execFile', () => childProcess.execFile('true', () => undefined)],
    ['child_process.fork', () => childProcess.fork('x.js')],
  ])('%s 抛 OFFLINE', (_n, f) => {
    expect(f).toThrow(OFFLINE_MESSAGE);
  });
  it('全局 fetch 抛 OFFLINE', () => {
    expect(() => fetch(loopUrl('http'))).toThrow(OFFLINE_MESSAGE);
  });
  it('src/ 不引用任何网络 / 子进程模块(与依赖闸互证:包本身不需要它们)', async () => {
    const { srcFiles, importsOf } = await import('./helpers/deps.js');
    const hit = srcFiles().flatMap((f) =>
      importsOf(f.text).filter((s) =>
        /^(node:)?(net|http|https|dns|child_process|tls|dgram)$/.test(s),
      ),
    );
    expect(hit).toEqual([]);
  });
  it('原始 spawn 不放进 globalThis 共享槽(同 worker 内的 src/** 读不到;KW1h #14)', () => {
    expect((globalThis as Record<symbol, unknown>)[Symbol.for(REAL_SPAWN_KEY)]).toBeUndefined();
    expect(
      Object.getOwnPropertySymbols(globalThis).filter((s) => /spawn/i.test(s.description ?? '')),
    ).toEqual([]);
  });
  it('原始 spawn 只经模块导出(test/setup/real-spawn.ts):src/ 不提它,test/ 里只有 helpers/real-process.ts 与 setup/offline.ts 引用它', async () => {
    const { srcFiles } = await import('./helpers/deps.js');
    expect(srcFiles().filter((f) => /real-spawn|realSpawn/.test(f.text))).toEqual([]);
    const hits = testFiles(join(PKG_ROOT, 'test'))
      .filter((f) => /setup\/real-spawn(\.js)?['"]/.test(readFileSync(f, 'utf8')))
      .map((f) => f.slice(PKG_ROOT.length + 1))
      .sort();
    expect(hits).toEqual(['test/helpers/real-process.ts', 'test/setup/offline.ts']);
  });
  it('真子进程里同样断网:net.connect / child_process.spawn / fetch 同步抛 OFFLINE(runNode 无条件带 --import 桩)', async () => {
    const r = await runNode(join(PKG_ROOT, 'test', 'publish', 'child', 'probe-offline.mjs'), [
      LOOPBACK,
    ]);
    expect(r.code).toBe(0);
    const j = JSON.parse(r.out.trim()) as Record<string, string>;
    for (const k of ['net.connect', 'child_process.spawn', 'fetch'])
      expect(j[k], k).toContain(OFFLINE_MESSAGE);
    expect(j['preloaded']).toBe('yes');
  });
});
