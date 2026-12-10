import { describe, expect, it } from 'vitest';
import { buildCharged, dailyCharged } from '../../src/budget/accounting.js';
import { createFileLedger, createMemoryLedger } from '../../src/budget/ledger.js';
import { replayText } from '../../src/budget/ledger-core.js';
import { validateRow } from '../../src/budget/ledger-row.js';
import type { LedgerEntry, LedgerRow } from '../../src/budget/types.js';
import { KwError } from '../../src/ports/errors.js';
import { DATA, ManualClock, lockOptsFor } from '../helpers/budget-env.js';
import { RESERVE, SETTLE, chainText } from '../helpers/ledger-chain.js';
import { MemFs } from '../helpers/mem-fs.js';

const without = (o: Record<string, unknown>, k: string): Record<string, unknown> => {
  const c = { ...o };
  delete c[k];
  return c;
};
const code = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (e) {
    return e instanceof KwError ? e.code : `other:${String(e)}`;
  }
  return undefined;
};
const corrupt = (rows: Array<Record<string, unknown>>): string | undefined =>
  code(() => replayText(chainText(rows)));

describe('KW1h #4 账本行字段校验(M-LEDGER-ROW-VALIDATE):链正确但字段非法 -> E_LEDGER_CORRUPT', () => {
  it('合法 reserve + settle + violation + deny + build_close 通过', () => {
    const t = chainText([
      { t: 'build_open', build_id: 'b-1' },
      RESERVE,
      SETTLE,
      { t: 'deny', build_id: 'b-1', layer: 'call', purpose: 'verify' },
      { t: 'violation', build_id: 'b-1', code: 'overrun', count: 1 },
      { t: 'build_close', build_id: 'b-1', outcome: 'sealed' },
    ]);
    expect(replayText(t).state.rows).toHaveLength(6);
  });
  it('缺 charged 的 settle(旧口:NaN 使构建 / 每日上限失效)-> CORRUPT', () => {
    expect(corrupt([RESERVE, without(SETTLE, 'charged')])).toBe('E_LEDGER_CORRUPT');
  });
  it.each([
    ['charged 为负', { charged: -5 }],
    ['charged 小数', { charged: 1.5 }],
    ['charged 字符串', { charged: '50' }],
    ['charged 与 actual 之和不符(exact)', { charged: 49 }],
    ['exact 但 charged > tokens', { charged: 150, actual: { in: 100, out: 50 } }],
    ['overrun 但 charged <= tokens', { reason: 'overrun' }],
    ['unknown_full 但 charged != tokens', { reason: 'unknown_full', charged: 50 }],
    ['timeout_full 带 actual', { reason: 'timeout_full', charged: 100 }],
    ['reason 非枚举', { reason: 'weird' }],
    ['actual.in 为负', { actual: { in: -1, out: 51 } }],
    ['attempt 与 reserve 不符(无对应 reserve)', { attempt: 2 }],
  ])('settle %s -> CORRUPT', (_n, patch) => {
    expect(corrupt([RESERVE, { ...SETTLE, ...patch }])).toBe('E_LEDGER_CORRUPT');
  });
  it.each([
    ['tokens != input_upper+output_cap', { tokens: 99 }],
    ['tokens 为负', { tokens: -100, input_upper: -90, output_cap: -10 }],
    ['tokens NaN(JSON 无法表示 -> null)', { tokens: null }],
    ['deadline 垃圾', { deadline: 'not-a-date' }],
    ['day=2026-13-40', { day: '2026-13-40' }],
    ['day 格式错', { day: '20260601' }],
    ['purpose 非枚举', { purpose: 'storage' }],
    ['attempt=0', { attempt: 0 }],
    ['call_id 空串', { call_id: '' }],
    ['build_id 非串', { build_id: 7 }],
  ])('reserve %s -> CORRUPT', (_n, patch) => {
    expect(corrupt([{ ...RESERVE, ...patch }])).toBe('E_LEDGER_CORRUPT');
  });
  it.each([
    ['violation count=0', { t: 'violation', build_id: 'b-1', code: 'overrun', count: 0 }],
    ['violation code 非枚举', { t: 'violation', build_id: 'b-1', code: 'x', count: 1 }],
    ['deny layer 非枚举', { t: 'deny', build_id: 'b-1', layer: 'nope' }],
    ['build_close outcome 非枚举', { t: 'build_close', build_id: 'b-1', outcome: 'x' }],
    ['build_open 缺 build_id', { t: 'build_open' }],
  ])('%s -> CORRUPT', (_n, row) => {
    expect(corrupt([row])).toBe('E_LEDGER_CORRUPT');
  });
  it('ts 不可解析 -> CORRUPT', () => {
    expect(corrupt([{ ...RESERVE, ts: 'garbage' }])).toBe('E_LEDGER_CORRUPT');
  });
  it('未知额外字段 -> CORRUPT(规范 JSON 之外不留自由字段)', () => {
    expect(corrupt([{ ...RESERVE, extra: 1 }])).toBe('E_LEDGER_CORRUPT');
  });
  it('M-LEDGER-NAN-GUARD 第二道:合法账本的累计值恒有限', () => {
    const st = replayText(chainText([RESERVE, SETTLE])).state;
    expect(Number.isFinite(buildCharged(st, 'b-1'))).toBe(true);
    expect(Number.isFinite(dailyCharged(st, '2026-06-01'))).toBe(true);
  });
});

describe('KW1h #4 写入端同一套校验:非法条目不落盘', () => {
  const bad: Array<[string, LedgerEntry]> = [
    [
      'reserve tokens 不等于分项和',
      { ...(RESERVE as object), tokens: 1 } as unknown as LedgerEntry,
    ],
    [
      'settle charged NaN',
      { ...(SETTLE as object), charged: Number.NaN } as unknown as LedgerEntry,
    ],
    ['settle 无 reserve', { ...(SETTLE as object), call_id: 'zzz' } as unknown as LedgerEntry],
  ];
  const mk = () => {
    const mem = new MemFs();
    mem.mkdirp(`${DATA}/ledger`, 0o700);
    const clock = new ManualClock();
    const file = createFileLedger({
      fs: mem,
      clock,
      dir: `${DATA}/ledger`,
      lock: lockOptsFor(clock, 1),
    });
    const m = createMemoryLedger(clock);
    return { mem, file, m };
  };
  it.each(bad)('%s:MemoryLedger 拒绝且文本不变', async (_n, entry) => {
    const { m } = mk();
    await m.withLock(async (tx) => tx.append(RESERVE as unknown as LedgerEntry));
    const before = m.text();
    await expect(m.withLock(async (tx) => tx.append(entry))).rejects.toBeInstanceOf(KwError);
    expect(m.text()).toBe(before);
  });
  it.each(bad)('%s:FileLedger 拒绝且文件字节不变', async (_n, entry) => {
    const { mem, file } = mk();
    await file.withLock(async (tx) => tx.append(RESERVE as unknown as LedgerEntry));
    const f = `${DATA}/ledger/usage.jsonl`;
    const before = mem.readText(f);
    await expect(file.withLock(async (tx) => tx.append(entry))).rejects.toBeInstanceOf(KwError);
    expect(mem.readText(f)).toBe(before);
  });
  it('重复 reserve 写入被拒且不留字节', async () => {
    const { m } = mk();
    await m.withLock(async (tx) => tx.append(RESERVE as unknown as LedgerEntry));
    const before = m.text();
    await expect(
      m.withLock(async (tx) => tx.append(RESERVE as unknown as LedgerEntry)),
    ).rejects.toBeInstanceOf(KwError);
    expect(m.text()).toBe(before);
  });
});

/** 取 KwError 的 code / detail.reason / detail.cause / detail.seq(非 KwError 时 code 带 other: 前缀)。 */
function info(fn: () => unknown): {
  code?: string;
  reason?: unknown;
  cause?: unknown;
  seq?: unknown;
} {
  try {
    fn();
  } catch (e) {
    if (!(e instanceof KwError)) return { code: `other:${String(e)}` };
    return {
      code: e.code,
      reason: e.detail['reason'],
      cause: e.detail['cause'],
      seq: e.detail['seq'],
    };
  }
  return {};
}
const stamp = { seq: 2, prev: 'a'.repeat(64), ts: '2026-06-01T08:00:00.000Z' };
const settleRow = (o: Record<string, unknown>): LedgerRow =>
  ({ ...SETTLE, ...stamp, ...o }) as unknown as LedgerRow;
const appendInfo = async (
  m: ReturnType<typeof createMemoryLedger>,
  entry: Record<string, unknown>,
): Promise<ReturnType<typeof info>> => {
  try {
    await m.withLock(async (tx) => tx.append(entry as unknown as LedgerEntry));
  } catch (e) {
    return info(() => {
      throw e;
    });
  }
  return {};
};
const dropUndef = (o: Record<string, unknown>): Record<string, unknown> => {
  const c = { ...o };
  for (const k of Object.keys(c)) if (c[k] === undefined) delete c[k];
  return c;
};

describe('KW1h r2 #4 settle 字段:逐项由「唯一拒它的那条检查」拦下(断言 reason 与 seq)', () => {
  // M-LEDGER-ROW-VALIDATE/2:缺 charged 在管线里被下游同 reason 拦下(exact/overrun 被 sum!==charged,full 被 charged!==tokens),
  // 两条路径 reason 同为 row_settle_charged,管线级等价;单元级直接调 validateRow 才能见证该行检查本身。
  it('validateRow 单元:缺 charged 的 settle(unknown_full,无 actual)-> row_settle_charged@seq', () => {
    const row = settleRow({ reason: 'unknown_full' });
    delete (row as unknown as Record<string, unknown>)['charged'];
    delete (row as unknown as Record<string, unknown>)['actual'];
    expect(info(() => validateRow(row))).toMatchObject({
      code: 'E_LEDGER_CORRUPT',
      reason: 'row_settle_charged',
      seq: 2,
    });
  });
  it.each([
    ['exact', { reason: 'exact' }],
    ['overrun', { reason: 'overrun', actual: { in: 100, out: 50 } }],
    ['unknown_full', { reason: 'unknown_full', actual: undefined }],
    ['timeout_full', { reason: 'timeout_full', actual: undefined }],
  ])('重放端:缺 charged 的 settle(%s)-> E_LEDGER_CORRUPT row_settle_charged seq=2', (_n, patch) => {
    const row = dropUndef({ ...without(SETTLE, 'charged'), ...patch });
    expect(info(() => replayText(chainText([RESERVE, row])))).toMatchObject({
      code: 'E_LEDGER_CORRUPT',
      reason: 'row_settle_charged',
      seq: 2,
    });
  });
  it.each([
    ['exact', { reason: 'exact' }],
    ['unknown_full', { reason: 'unknown_full', actual: undefined }],
  ])(
    '写入端:缺 charged 的 settle(%s)-> E_INTERNAL ledger_entry_invalid(cause row_settle_charged)且字节不变',
    async (_n, patch) => {
      const m = createMemoryLedger(new ManualClock());
      await m.withLock(async (tx) => tx.append(RESERVE as unknown as LedgerEntry));
      const before = m.text();
      const got = await appendInfo(m, dropUndef({ ...without(SETTLE, 'charged'), ...patch }));
      expect(got).toMatchObject({
        code: 'E_INTERNAL',
        reason: 'ledger_entry_invalid',
        cause: 'row_settle_charged',
      });
      expect(m.text()).toBe(before);
    },
  );

  // M-LEDGER-ROW-VALIDATE/5:actual 与 reason 一致性(此前负例都被 charged/sum 检查先拦)
  it.each([
    [
      'timeout_full 带自洽的 actual(in+out=charged=tokens)',
      { reason: 'timeout_full', charged: 100, actual: { in: 90, out: 10 } },
    ],
    [
      'unknown_full 带自洽的 actual(in+out=charged=tokens)',
      { reason: 'unknown_full', charged: 100, actual: { in: 90, out: 10 } },
    ],
  ])('settle %s -> row_settle_actual', (_n, patch) => {
    expect(info(() => replayText(chainText([RESERVE, { ...SETTLE, ...patch }])))).toMatchObject({
      code: 'E_LEDGER_CORRUPT',
      reason: 'row_settle_actual',
      seq: 2,
    });
  });
  it.each([
    ['exact 缺 actual', { reason: 'exact', charged: 50 }],
    ['overrun 缺 actual', { reason: 'overrun', charged: 150 }],
  ])('settle %s -> row_settle_actual', (_n, patch) => {
    expect(
      info(() => replayText(chainText([RESERVE, { ...without(SETTLE, 'actual'), ...patch }]))),
    ).toMatchObject({ code: 'E_LEDGER_CORRUPT', reason: 'row_settle_actual', seq: 2 });
  });

  // M-LEDGER-ROW-VALIDATE/13:unknown_full / timeout_full 的 charged 必须 = reserve.tokens(此前负例带 actual 被一致性检查先拦)
  it.each([['unknown_full'], ['timeout_full']])(
    'settle %s 无 actual 但 charged != reserve.tokens -> row_settle_charged',
    (reason) => {
      const row = { ...without(SETTLE, 'actual'), reason, charged: 50 };
      expect(info(() => replayText(chainText([RESERVE, row])))).toMatchObject({
        code: 'E_LEDGER_CORRUPT',
        reason: 'row_settle_charged',
        seq: 2,
      });
    },
  );
  it('settle unknown_full 无 actual 且 charged = reserve.tokens -> 通过(对照)', () => {
    const row = { ...without(SETTLE, 'actual'), reason: 'unknown_full', charged: 100 };
    expect(replayText(chainText([RESERVE, row])).state.rows).toHaveLength(2);
  });

  // M-LEDGER-ROW-VALIDATE/14:reason 枚举(此前负例带 actual 被一致性检查先拦)
  it('settle reason 非枚举且无 actual -> row_settle_reason', () => {
    const row = { ...without(SETTLE, 'actual'), reason: 'weird', charged: 100 };
    expect(info(() => replayText(chainText([RESERVE, row])))).toMatchObject({
      code: 'E_LEDGER_CORRUPT',
      reason: 'row_settle_reason',
      seq: 2,
    });
  });
  it('settle reason 缺失 -> row_settle_reason', () => {
    const row = without(without(SETTLE, 'actual'), 'reason');
    expect(info(() => replayText(chainText([RESERVE, row])))).toMatchObject({
      reason: 'row_settle_reason',
    });
  });
});

describe('KW1h r2 #4 状态转移:重复 settle(G-LEDGER-DOUBLE-SETTLE)', () => {
  it('重放:同一 attempt 两条 settle -> E_LEDGER_CORRUPT double_settle seq=3', () => {
    expect(info(() => replayText(chainText([RESERVE, SETTLE, SETTLE])))).toMatchObject({
      code: 'E_LEDGER_CORRUPT',
      reason: 'double_settle',
      seq: 3,
    });
  });
  it('写入端:第二条 settle 被拒(E_INTERNAL cause double_settle)且字节不变', async () => {
    const m = createMemoryLedger(new ManualClock());
    await m.withLock(async (tx) => tx.append(RESERVE as unknown as LedgerEntry));
    await m.withLock(async (tx) => tx.append(SETTLE as unknown as LedgerEntry));
    const before = m.text();
    expect(await appendInfo(m, SETTLE)).toMatchObject({
      code: 'E_INTERNAL',
      reason: 'ledger_entry_invalid',
      cause: 'double_settle',
    });
    expect(m.text()).toBe(before);
  });
});

describe('KW1h r2 #4 写入端拒绝的具体错误:E_INTERNAL ledger_entry_invalid + cause', () => {
  it.each([
    ['reserve tokens 不等于分项和', { ...RESERVE, tokens: 1 }, 'row_reserve_tokens'],
    ['settle charged NaN', { ...SETTLE, charged: Number.NaN }, 'row_settle_charged'],
    ['settle 无 reserve', { ...SETTLE, call_id: 'zzz' }, 'settle_without_reserve'],
  ])('%s -> cause %s', async (_n, entry, cause) => {
    const m = createMemoryLedger(new ManualClock());
    await m.withLock(async (tx) => tx.append(RESERVE as unknown as LedgerEntry));
    expect(await appendInfo(m, entry)).toMatchObject({
      code: 'E_INTERNAL',
      reason: 'ledger_entry_invalid',
      cause,
    });
  });
});
