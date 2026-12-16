import { createAnswerGate } from '../../src/budget/answer-gate.js';
import type { AnswerGate } from '../../src/budget/answer-gate.js';
import { createFileAnswerLedger } from '../../src/budget/answer-ledger.js';
import type { AnswerLedgerPort } from '../../src/budget/answer-ledger.js';
import { identSha256 } from '../../src/budget/answer-row.js';
import type { AnswerIdent } from '../../src/budget/answer-row.js';
import { createBudgetGate } from '../../src/budget/gate.js';
import type { BudgetGate } from '../../src/budget/gate.js';
import { createFileLedger } from '../../src/budget/ledger.js';
import type { LedgerPort } from '../../src/budget/types.js';
import type { BudgetCfg } from '../../src/config/types.js';
import { RecordingFs } from '../../src/fs/recording-fs.js';
import { sha256Hex } from '../../src/util/hash.js';
import { BUDGET, DATA, ManualClock, ManualScheduler, lockOptsFor } from './budget-env.js';
import { MemFs } from './mem-fs.js';

/** 合成额度身份与端点摘要(`example.invalid`,不是真端点)。 */
export const QUOTA = sha256Hex('synthetic-plan\nsynthetic-grant');
export const IDENT: AnswerIdent = {
  adapter: 'fake',
  model: 'synthetic-model',
  wire_version: 'synthetic-wire-1',
  endpoint_origin_sha256: sha256Hex('https://example.invalid'),
};
export const IDENT_SHA = identSha256(IDENT);
export const ANSWER_DIR = `${DATA}/eval/answer-ledger`;
export const ANSWER_FILE = `${ANSWER_DIR}/${QUOTA}.jsonl`;
export const MAIN_FILE = `${DATA}/ledger/usage.jsonl`;

export type AnswerEnv = {
  mem: MemFs;
  rec: RecordingFs;
  clock: ManualClock;
  main: LedgerPort;
  answer: AnswerLedgerPort;
  gate: AnswerGate;
  /** 同一个 data_dir 上的主账本闸(把主账本当日额度推高用)。 */
  mainGate: BudgetGate;
};

/** 一个「进程」:独立 pid / nonce / RecordingFs,共享同一个 MemFs(= 共享 data_dir)。 */
export function makeAnswerEnv(
  o: {
    mem?: MemFs;
    clock?: ManualClock;
    pid?: number;
    budget?: Partial<BudgetCfg>;
    evalMax?: number;
    ident?: AnswerIdent;
    maxBytes?: number;
  } = {},
): AnswerEnv {
  const mem = o.mem ?? new MemFs();
  mem.mkdirp(`${DATA}/ledger`, 0o700);
  mem.mkdirp(ANSWER_DIR, 0o700);
  const clock = o.clock ?? new ManualClock();
  const rec = new RecordingFs(mem);
  const pid = o.pid ?? 100;
  const budget: BudgetCfg = { ...BUDGET, ...o.budget };
  const main = createFileLedger({
    fs: rec,
    clock,
    dir: `${DATA}/ledger`,
    lock: lockOptsFor(clock, pid),
  });
  const answer = createFileAnswerLedger({
    fs: rec,
    clock,
    dir: ANSWER_DIR,
    quotaId: QUOTA,
    lock: lockOptsFor(clock, pid + 1000),
    // 叶子守卫本身另有 PathGuard 与答题账本的专项测试;这里放行,只为让装配满足「必填」
    checkLeaf: async () => undefined,
    ...(o.maxBytes === undefined ? {} : { maxBytes: o.maxBytes }),
  });
  const gate = createAnswerGate({
    main,
    answer,
    clock,
    budget,
    evalMaxTokens: o.evalMax ?? 5000,
    ident: o.ident ?? IDENT,
    timeoutMs: 120_000,
  });
  const mainGate = createBudgetGate({
    ledger: main,
    clock,
    budget,
    timeoutMs: 120_000,
    corpus: 'fixture',
    adapterBound: 'enforced',
    scheduler: new ManualScheduler(clock),
  });
  return { mem, rec, clock, main, answer, gate, mainGate };
}

export const REQ = (call: string, n = 100, arm: 'wiki' | 'control' = 'wiki', attempt = 1) => ({
  run_id: 'run-1',
  arm,
  call_id: call,
  attempt,
  input_upper: n - 10,
  output_cap: 10,
});

/** 答题账本的合法行(手工编链用;字段已通过校验)。 */
export const A_OPEN: Record<string, unknown> = {
  t: 'a_open',
  ver: 'kw_answer_ledger:1',
  quota_id: QUOTA,
};
export const A_RESERVE: Record<string, unknown> = {
  t: 'a_reserve',
  run_id: 'run-1',
  arm: 'wiki',
  call_id: 'c1',
  attempt: 1,
  bucket: 'eval_answer',
  ident_sha256: IDENT_SHA,
  tokens: 100,
  input_upper: 90,
  output_cap: 10,
  day: '2026-06-01',
  deadline: '2026-06-01T08:02:00.000Z',
};
export const A_SETTLE: Record<string, unknown> = {
  t: 'a_settle',
  run_id: 'run-1',
  call_id: 'c1',
  attempt: 1,
  charged: 50,
  reason: 'exact',
  actual: { in: 30, out: 20 },
};

/** 把同步调用的结局收成数据(意外的成功 / 抛错都表现为断言失败,不是未处理异常)。 */
export function outcomeOf(fn: () => unknown): { ok: boolean; code?: string; detail?: unknown } {
  try {
    fn();
    return { ok: true };
  } catch (e) {
    const x = e as { code?: string; detail?: unknown };
    return { ok: false, code: x.code, detail: x.detail };
  }
}
