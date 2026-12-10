import { describe, expect, it } from 'vitest';
import { buildCharged, dailyCharged } from '../../src/budget/accounting.js';
import { createFileLedger, createMemoryLedger } from '../../src/budget/ledger.js';
import { replayText } from '../../src/budget/ledger-core.js';
import type { LedgerEntry } from '../../src/budget/types.js';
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
    [
      'settle 无 reserve',
      { ...(SETTLE as object), call_id: 'zzz' } as unknown as LedgerEntry,
    ],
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
