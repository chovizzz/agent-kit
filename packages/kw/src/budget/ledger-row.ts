import { KwError } from '../ports/errors.js';
import type { LedgerRow, ReserveRow } from './types.js';

/**
 * 账本行的字段校验(KW1h #4;CONTRACT §7.4):写入端(stampRow 之前)与重放端**共用**同一套规则。
 * 链与规范 JSON 只证明「字节没被改」,不证明字段值合法;缺 charged / NaN / 垃圾 deadline 会让上限比较失效(NaN > max 为假)。
 */

const corrupt = (reason: string, seq?: number): KwError =>
  new KwError('E_LEDGER_CORRUPT', seq === undefined ? { reason } : { reason, seq });

const isObj = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);
const nonEmpty = (x: unknown): x is string => typeof x === 'string' && x !== '';
const isCount = (x: unknown): x is number =>
  typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;
const isPosInt = (x: unknown): x is number => isCount(x) && x >= 1;

const PURPOSES = new Set(['extract', 'verify', 'curate']);
const REASONS = new Set(['exact', 'unknown_full', 'overrun', 'timeout_full', 'not_sent']);
const LAYERS = new Set(['approval', 'call', 'build', 'daily', 'concurrency', 'ledger', 'sealed']);
const OUTCOMES = new Set(['published', 'vetoed', 'stopped', 'failed', 'sealed']);
const CODES = new Set([
  'overrun',
  'over_cap_component',
  'unsettled',
  'double_dispatch',
  'denied_phase',
  'over_cap_post_hoc',
  'ledger_error',
  'concurrency_exceeded',
]);

const KEYS: Record<string, readonly string[]> = {
  build_open: ['build_id'],
  reserve: [
    'build_id',
    'call_id',
    'attempt',
    'purpose',
    'tokens',
    'input_upper',
    'output_cap',
    'day',
    'deadline',
  ],
  settle: ['build_id', 'call_id', 'attempt', 'charged', 'reason', 'actual'],
  deny: ['build_id', 'layer', 'purpose'],
  build_close: ['build_id', 'outcome'],
  violation: ['build_id', 'code', 'count'],
};

/** ISO-8601 UTC 毫秒串(`toISOString()` 的输出形态)且是真时刻。 */
function isIso(x: unknown): x is string {
  if (typeof x !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(x))
    return false;
  const t = Date.parse(x);
  return Number.isFinite(t) && new Date(t).toISOString() === x;
}
function isDay(x: unknown): x is string {
  if (typeof x !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(x)) return false;
  const t = Date.parse(`${x}T00:00:00.000Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === x;
}

/** 单行字段校验(不看账本其余部分)。 */
export function validateRow(row: LedgerRow): void {
  // MUTATION-ANCHOR: M-LEDGER-ROW-VALIDATE
  const seq = row.seq;
  const bad = (field: string): never => {
    throw corrupt(`row_${row.t}_${field}`, seq);
  };
  const r = row as unknown as Record<string, unknown>;
  if (!isPosInt(r['seq'])) bad('seq');
  if (typeof r['prev'] !== 'string' || !/^[0-9a-f]{64}$/.test(r['prev'])) bad('prev');
  if (!isIso(r['ts'])) bad('ts');
  const allowed = KEYS[row.t];
  if (allowed === undefined) return bad('t');
  for (const k of Object.keys(r))
    if (k !== 'seq' && k !== 'prev' && k !== 'ts' && k !== 't' && !allowed.includes(k)) bad(k);
  if (!nonEmpty(r['build_id'])) bad('build_id');
  switch (row.t) {
    case 'build_open':
      return;
    case 'reserve':
      if (!nonEmpty(r['call_id'])) bad('call_id');
      if (!isPosInt(r['attempt'])) bad('attempt');
      if (!PURPOSES.has(r['purpose'] as string)) bad('purpose');
      if (!isCount(r['tokens'])) bad('tokens');
      if (!isCount(r['input_upper'])) bad('input_upper');
      if (!isCount(r['output_cap'])) bad('output_cap');
      if ((r['input_upper'] as number) + (r['output_cap'] as number) !== r['tokens']) bad('tokens');
      if (!isDay(r['day'])) bad('day');
      if (!isIso(r['deadline'])) bad('deadline');
      return;
    case 'settle': {
      if (!nonEmpty(r['call_id'])) bad('call_id');
      if (!isPosInt(r['attempt'])) bad('attempt');
      if (!isCount(r['charged'])) bad('charged');
      if (!REASONS.has(r['reason'] as string)) bad('reason');
      const a = r['actual'];
      if (a !== undefined) {
        if (!isObj(a) || Object.keys(a).some((k) => k !== 'in' && k !== 'out')) bad('actual');
        if (!isCount((a as Record<string, unknown>)['in'])) bad('actual');
        if (!isCount((a as Record<string, unknown>)['out'])) bad('actual');
      }
      const exactish = r['reason'] === 'exact' || r['reason'] === 'overrun';
      if (exactish !== (a !== undefined)) bad('actual');
      // §19.26-ng:not_sent 必须恰为 0(无 actual 已由上一行保证)
      // MUTATION-ANCHOR: M-NETGUARD-ROW-ZERO(去掉 -> 带非零 charged 的 not_sent 行可写入 / 可重放)
      if (r['reason'] === 'not_sent' && r['charged'] !== 0) bad('charged');
      if (a !== undefined) {
        const sum = (a as { in: number }).in + (a as { out: number }).out;
        if (!Number.isSafeInteger(sum) || sum !== r['charged']) bad('charged');
      }
      return;
    }
    case 'deny':
      if (!LAYERS.has(r['layer'] as string)) bad('layer');
      if (r['purpose'] !== undefined && !PURPOSES.has(r['purpose'] as string)) bad('purpose');
      return;
    case 'build_close':
      if (!OUTCOMES.has(r['outcome'] as string)) bad('outcome');
      return;
    case 'violation':
      if (!CODES.has(r['code'] as string)) bad('code');
      if (!isPosInt(r['count'])) bad('count');
      return;
  }
}

/** settle 与其 reserve 的一致性(状态转移的一部分)。 */
export function validateSettleAgainst(
  res: ReserveRow,
  s: Extract<LedgerRow, { t: 'settle' }>,
): void {
  const bad = (f: string): never => {
    throw corrupt(`row_settle_${f}`, s.seq);
  };
  if (s.reason === 'exact' && s.charged > res.tokens) bad('charged');
  if (s.reason === 'overrun' && s.charged <= res.tokens) bad('charged');
  if ((s.reason === 'unknown_full' || s.reason === 'timeout_full') && s.charged !== res.tokens)
    bad('charged');
}
