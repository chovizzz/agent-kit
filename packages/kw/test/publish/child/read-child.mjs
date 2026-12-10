// 子进程:真 NodeFs 上无锁读取同一 store(read + highWaterMark),直到 stop 文件出现;argv: <srcDir> <json>
import { setTimeout as sleep } from 'node:timers/promises';
import { existsSync, writeFileSync } from 'node:fs';
const [srcDir, argJson] = process.argv.slice(2);
const a = JSON.parse(argJson);
const { NodeFs } = await import(`${srcDir}/fs/node-fs.js`);
const { createLocalPointerStore } = await import(`${srcDir}/publish/store.js`);
const store = createLocalPointerStore({
  fs: new NodeFs(),
  root: a.root,
  clock: { now: () => new Date() },
  host: 'real',
  pid: process.pid,
  isPidAlive: () => true,
  sleep: (ms) => sleep(ms),
  newNonce: () => `${process.pid}-${Math.random().toString(36).slice(2)}`,
  lockTimeoutMs: 20000,
});
writeFileSync(a.ready, '');
let reads = 0;
const bad = [];
while (!existsSync(a.stop)) {
  try {
    await store.read();
    await store.highWaterMark();
    reads++;
  } catch (e) {
    bad.push(`${e.code}:${JSON.stringify(e.detail)}`);
  }
}
console.log(JSON.stringify({ reads, nbad: bad.length, bad: bad.slice(0, 5) }));
