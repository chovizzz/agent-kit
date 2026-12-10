// 子进程:真 NodeFs 上对共享账本做一次 reserve;argv: <srcDir> <json>
import { setTimeout as sleep } from 'node:timers/promises';
import { existsSync } from 'node:fs';
const [srcDir, argJson] = process.argv.slice(2);
const a = JSON.parse(argJson);
const { NodeFs } = await import(`${srcDir}/fs/node-fs.js`);
const { createFileLedger } = await import(`${srcDir}/budget/ledger.js`);
const { createBudgetGate } = await import(`${srcDir}/budget/gate.js`);
const clock = { now: () => new Date(a.now) };
const ledger = createFileLedger({
  fs: new NodeFs(),
  clock,
  dir: a.dir,
  lock: {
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
    timeoutMs: 20000,
  },
});
const scheduler = {
  after: (ms, fn) => {
    const t = setTimeout(fn, ms);
    t.unref();
    return () => clearTimeout(t);
  },
  sleep: (ms) => sleep(ms),
};
const gate = createBudgetGate({
  ledger,
  clock,
  budget: a.budget,
  timeoutMs: 120000,
  corpus: 'fixture',
  adapterBound: 'enforced',
  scheduler,
});
while (!existsSync(a.start)) await sleep(5);
const r = await gate.reserve({
  build_id: a.build,
  call_id: 'c-1',
  attempt: 1,
  purpose: 'extract',
  input_upper: 500,
  output_cap: 100,
});
console.log(JSON.stringify(r.kind === 'reserved' ? { kind: 'reserved', tokens: r.tokens } : r));
process.exit(0);
