// 子进程:真 NodeFs 上对共享账本做一次 reserve;argv: <srcDir> <json>
// 交错握手(KW1h #14):临界区内(持锁、已重放旧状态、第一次追加之前)写 inside-<id>,最长等 waitMs 看对方的 inside-<other>。
// 有锁:先进者在临界区里等满超时(timedOut=true),后进者此时才进得来(对方 inside 文件已在,不等)——恰一个超时。
// 无锁:两进程同时落在临界区内、互相看见,都不超时,且各自基于旧状态判定。
import { setTimeout as sleep } from 'node:timers/promises';
import { existsSync, writeFileSync } from 'node:fs';
const [srcDir, argJson] = process.argv.slice(2);
const a = JSON.parse(argJson);
const { NodeFs } = await import(`${srcDir}/fs/node-fs.js`);
const { createFileLedger } = await import(`${srcDir}/budget/ledger.js`);
const { createBudgetGate } = await import(`${srcDir}/budget/gate.js`);
const hsPath = (who) => `${a.hs}/${who}`;
const hs = { hit: false, timedOut: false };
async function handshake() {
  hs.hit = true;
  writeFileSync(hsPath(`inside-${a.id}`), '');
  const t0 = Date.now();
  while (!existsSync(hsPath(`inside-${a.other}`)) && Date.now() - t0 < a.waitMs) await sleep(5);
  hs.timedOut = !existsSync(hsPath(`inside-${a.other}`));
}
const realFs = new NodeFs();
const fsx = new Proxy(realFs, {
  get(t, k) {
    if (k === 'open')
      return async (p, m, perm) => {
        if (!hs.hit && p.endsWith('/usage.jsonl') && (m === 'append' || m === 'create_excl'))
          await handshake();
        return t.open(p, m, perm);
      };
    const v = t[k];
    return typeof v === 'function' ? v.bind(t) : v;
  },
});
const clock = { now: () => new Date(a.now) };
const ledger = createFileLedger({
  fs: fsx,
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
writeFileSync(hsPath(`ready-${a.id}`), '');
while (!existsSync(a.start)) await sleep(5);
const r = await gate.reserve({
  build_id: a.build,
  call_id: 'c-1',
  attempt: 1,
  purpose: 'extract',
  input_upper: 500,
  output_cap: 100,
});
console.log(
  JSON.stringify({ r: r.kind === 'reserved' ? { kind: 'reserved', tokens: r.tokens } : r, hs }),
);
