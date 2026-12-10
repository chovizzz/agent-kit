import type { BudgetCfg } from '../../src/config/types.js';
import { createBudgetGate } from '../../src/budget/gate.js';
import type { BudgetGate } from '../../src/budget/gate.js';
import { createFileLedger } from '../../src/budget/ledger.js';
import type { LedgerPort } from '../../src/budget/types.js';
import { RecordingFs } from '../../src/fs/recording-fs.js';
import type { Clock } from '../../src/ports/fs.js';
import type { Scheduler } from '../../src/ports/model.js';
import { MemFs } from './mem-fs.js';

/** 让出事件循环(setImmediate 不被断网桩影响)。 */
export const tick = (): Promise<void> => new Promise<void>((r) => setImmediate(r));

export class ManualClock implements Clock {
  constructor(private t = Date.parse('2026-06-01T08:00:00Z')) {}
  now(): Date {
    return new Date(this.t);
  }
  advance(ms: number): void {
    this.t += ms;
  }
  set(iso: string): void {
    this.t = Date.parse(iso);
  }
}

/** 虚拟定时器:`advance(ms)` 按到期顺序触发,不真等。 */
export class ManualScheduler implements Scheduler {
  private timers: Array<{ at: number; fn: () => void; id: number }> = [];
  private n = 0;
  constructor(readonly clock: ManualClock) {}
  after(ms: number, fn: () => void): () => void {
    const t = { at: this.clock.now().getTime() + ms, fn, id: this.n++ };
    this.timers.push(t);
    return () => {
      this.timers = this.timers.filter((x) => x.id !== t.id);
    };
  }
  sleep(ms: number): Promise<void> {
    return new Promise<void>((res) => {
      this.after(ms, res);
    });
  }
  async advance(ms: number): Promise<void> {
    const target = this.clock.now().getTime() + ms;
    for (;;) {
      this.timers.sort((a, b) => a.at - b.at || a.id - b.id);
      const next = this.timers[0];
      if (!next || next.at > target) break;
      this.timers.shift();
      this.clock.set(new Date(Math.max(next.at, this.clock.now().getTime())).toISOString());
      next.fn();
      await tick();
    }
    this.clock.set(new Date(target).toISOString());
    await tick();
  }
}

export const BUDGET: BudgetCfg = {
  call_max_tokens: 1000,
  build_max_tokens: 5000,
  daily_max_tokens: 10000,
  max_concurrency: 4,
  timezone: 'UTC',
  unit: 'tokens',
};

export const DATA = '/home/u/.kw/demo';

/** 一个「进程」:独立的 pid / nonce / RecordingFs,共享同一个 MemFs(= 共享 data_dir)。 */
export function lockOptsFor(
  clock: ManualClock,
  pid: number,
  onSleep?: () => void,
): Parameters<typeof createFileLedger>[0]['lock'] {
  let i = 0;
  return {
    host: 'h',
    pid,
    isPidAlive: () => true,
    sleep: async (ms: number): Promise<void> => {
      clock.advance(ms);
      onSleep?.();
      await tick();
    },
    newNonce: (): string => `p${pid}-n${i++}`,
  };
}

export type BudgetEnv = {
  mem: MemFs;
  rec: RecordingFs;
  clock: ManualClock;
  sched: ManualScheduler;
  ledger: LedgerPort;
  gate: BudgetGate;
  ledgerPath: string;
};

export function makeBudgetEnv(
  o: {
    mem?: MemFs;
    clock?: ManualClock;
    pid?: number;
    budget?: Partial<BudgetCfg>;
    corpus?: 'real' | 'fixture';
    bound?: 'enforced' | 'none';
    timeoutMs?: number;
    onLockSleep?: () => void;
  } = {},
): BudgetEnv {
  const mem = o.mem ?? new MemFs();
  mem.mkdirp(`${DATA}/ledger`, 0o700);
  const clock = o.clock ?? new ManualClock();
  const sched = new ManualScheduler(clock);
  const rec = new RecordingFs(mem);
  const ledger = createFileLedger({
    fs: rec,
    clock,
    dir: `${DATA}/ledger`,
    lock: lockOptsFor(clock, o.pid ?? 100, o.onLockSleep),
  });
  const gate = createBudgetGate({
    ledger,
    clock,
    budget: { ...BUDGET, ...o.budget },
    timeoutMs: o.timeoutMs ?? 120_000,
    corpus: o.corpus ?? 'fixture',
    adapterBound: o.bound ?? 'enforced',
    scheduler: sched,
  });
  return { mem, rec, clock, sched, ledger, gate, ledgerPath: `${DATA}/ledger/usage.jsonl` };
}
