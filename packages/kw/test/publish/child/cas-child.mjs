// 子进程:真 NodeFs 上对同一 store 做 commitLoop;argv: <srcDir> <json>
import { setTimeout as sleep } from 'node:timers/promises';
import { existsSync } from 'node:fs';
const [srcDir, argJson] = process.argv.slice(2);
const a = JSON.parse(argJson);
const { NodeFs } = await import(`${srcDir}/fs/node-fs.js`);
const { createLocalPointerStore } = await import(`${srcDir}/publish/store.js`);
const { commitLoop } = await import(`${srcDir}/publish/commit.js`);
const store = createLocalPointerStore({
  fs: new NodeFs(),
  root: a.root,
  clock: { now: () => new Date() },
  host: 'real',
  pid: process.pid,
  isPidAlive: (p) => {
    try {
      process.kill(p, 0);
      return true;
    } catch {
      return false;
    }
  },
  sleep: (ms) => sleep(ms),
  newNonce: () => `${process.pid}-${Math.random().toString(36).slice(2)}`,
  lockTimeoutMs: 20000,
});
while (!existsSync(a.start)) await sleep(5);
const next = { v: 1, release_id: a.id, generation: a.gen, revision: 0, release_sha256: a.sha };
const r = await commitLoop(store, next, { release_id: a.id, release_sha256: a.sha });
console.log(JSON.stringify({ id: a.id, kind: r.kind }));
