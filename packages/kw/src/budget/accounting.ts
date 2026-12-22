import { quotaOfBuildId } from './quota-id.js';
import type { SettleOutcome, SettleReason, LedgerState, ResRec } from './types.js';

/**
 * 记账的纯函数(CONTRACT §7.2–§7.5)。每个被「移除」的检查各占一个具名函数(§13.0),
 * 函数首行带 MUTATION-ANCHOR;每个锚点都有直接调用该函数的单测。
 */

/** (build_id, call_id, attempt) 幂等键。重试 = 新 attempt = 新预留(M-BUDGET-RETRY:变异后重试复用首次预留)。 */
export function attemptKey(buildId: string, callId: string, attempt: number): string {
  // MUTATION-ANCHOR: M-BUDGET-RETRY
  return `${buildId}\0${callId}\0${attempt}`;
}

/** 本地日(按 IANA 时区),`YYYY-MM-DD`。 */
export function localDay(now: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const g = (t: string): string => parts.find((p) => p.type === t)?.value ?? '';
  return `${g('year')}-${g('month')}-${g('day')}`;
}

/** 日界(§7.5):`day = max(本地日(now), 账本末次 day)`——时钟回拨不倒退,防止回拨重置额度。 */
export function dayOf(now: Date, timezone: string, lastDay: string | null): string {
  // MUTATION-ANCHOR: M-BUDGET-DAY
  const local = localDay(now, timezone);
  return lastDay !== null && lastDay > local ? lastDay : local;
}

/** 崩溃遗留 / 未结算预留按全额计入(没有「回收」操作;M-BUDGET-CRASH:变异后按 0 计)。 */
export function unsettledCharge(reservedTokens: number): number {
  // MUTATION-ANCHOR: M-BUDGET-CRASH
  return reservedTokens;
}

export function chargedOf(r: ResRec): number {
  return r.settle !== undefined ? r.settle.charged : unsettledCharge(r.reserve.tokens);
}

/** 构建层已计额:该构建全部已结算额 + 未结算预留全额(M-BUDGET-RESERVE:变异后只计已结算,先调用后记账式的超卖)。 */
export function buildCharged(state: LedgerState, buildId: string): number {
  // MUTATION-ANCHOR: M-BUDGET-RESERVE
  let n = 0;
  for (const r of state.res.values()) if (r.reserve.build_id === buildId) n += chargedOf(r);
  return n;
}

/**
 * 额度层已计额(S5.2c-1a):`build_id` 前缀归属该额度身份的全部预留(跨 attempt、跨进程)的已结算额 + 未结算预留全额。
 * 归属只由 `quotaOfBuildId` 的前缀派生(M-BATCHQUOTA-PREFIX);未结算按全额计(崩溃遗留不减账,M-BATCHQUOTA-UNSETTLED-FULL)。
 */
export function quotaCharged(state: LedgerState, quotaId: string): number {
  let n = 0;
  for (const r of state.res.values()) {
    if (quotaOfBuildId(r.reserve.build_id) !== quotaId) continue;
    // MUTATION-ANCHOR: M-BATCHQUOTA-UNSETTLED-FULL(未结算预留不计额度 -> 崩溃不减账属性红)
    n += r.settle !== undefined ? r.settle.charged : r.reserve.tokens;
  }
  return n;
}

/** 每日层已计额:当日(预留所属日)全部构建(含其他进程、崩溃遗留)的已结算额 + 未结算预留全额。 */
export function dailyCharged(state: LedgerState, day: string): number {
  let n = 0;
  for (const r of state.res.values()) if (r.reserve.day === day) n += chargedOf(r);
  return n;
}

/** 当前未过期的未结算预留数(过期后不占并发名额,但仍占 token 额度)。 */
export function activeReservations(state: LedgerState, nowMs: number): number {
  let n = 0;
  for (const r of state.res.values())
    if (r.settle === undefined && Date.parse(r.reserve.deadline) > nowMs) n++;
  return n;
}

/** 超时 / 中止:不释放,charged = reserved(M-BUDGET-TIMEOUT:变异后返还预留)。 */
export function timeoutCharge(reserved: number): number {
  // MUTATION-ANCHOR: M-BUDGET-TIMEOUT
  return reserved;
}

/** 用量未知:保守记账,按预留全额(M-BUDGET-UNKNOWN:变异后按 0 计)。 */
export function unknownCharge(reserved: number): number {
  // MUTATION-ANCHOR: M-BUDGET-UNKNOWN
  return reserved;
}

/** 超额检测:实际用量 > 预留额即违规(M-BUDGET-OVERRUN:变异后永不判超额)。 */
export function exceedsReservation(actual: number, reserved: number): boolean {
  // MUTATION-ANCHOR: M-BUDGET-OVERRUN
  return actual > reserved;
}

/** 零连接的本地拒绝里,可按未发出结算的协议错误码(传输层在 `lib.request` 之前拒绝;封闭集合)。 */
const NOT_SENT_LOCAL_CODES: ReadonlySet<string> = new Set(['bad_request', 'insecure_origin']);

/**
 * 「可证明未发出」的唯一判据(§19.26-ng):结算(`settleCalc`)与连接熔断共用。fail-closed:只认下列两种形状,且 usage 恰为单键
 * `{kind:'not_sent'}`;ok / policy_refusal / usage_unknown / 其它 cause / 其它 code 带 not_sent 一律不算(结算按 `unknown_full`)。
 */
export function isNotSent(outcome: SettleOutcome): boolean {
  try {
    // MUTATION-ANCHOR: M-NETGUARD-NOTSENT-SHAPE(放宽结果种类 / cause / code -> 已收到响应或原因不明的尝试也按 0 结算)
    if (outcome.kind !== 'retryable' && outcome.kind !== 'protocol_error') return false;
    if (outcome.kind === 'retryable' && outcome.cause !== 'network') return false;
    if (outcome.kind === 'protocol_error' && !NOT_SENT_LOCAL_CODES.has(outcome.code)) return false;
    const u = (outcome as { usage?: unknown }).usage;
    // MUTATION-ANCHOR: M-NETGUARD-NOTSENT-USAGE(不看 usage -> 传输层未声明「未发出」的网络失败也按 0 结算)
    return (
      typeof u === 'object' &&
      u !== null &&
      Object.keys(u).length === 1 &&
      (u as { kind?: unknown }).kind === 'not_sent'
    );
  } catch {
    return false;
  }
}

/** 未发出:零外发,结算 0(M-NETGUARD-SETTLE-ZERO:变异后按预留全额计,未发出用例红)。 */
export function notSentCharge(): number {
  // MUTATION-ANCHOR: M-NETGUARD-SETTLE-ZERO
  return 0;
}

export type SettleCalc = {
  charged: number;
  reason: SettleReason;
  actual?: { in: number; out: number };
};

const isTokenCount = (n: unknown): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

/**
 * 由结果算出结算额(§7.3):未知 / 超时 / 中止 -> 预留全额;已知用量 -> 实际用量(超额则 overrun 且仍按实际计);
 * 可证明未发出(`isNotSent`,§19.26-ng)-> 0(`not_sent`)。
 * KW1h #3:exact 用量必须是非负安全整数且和不溢出,否则降级为 unknown_full(无论适配器是谁,负 / NaN charged 都进不了账本)。
 */
export function settleCalc(reserved: number, outcome: SettleOutcome): SettleCalc {
  if (outcome.kind === 'aborted') {
    return { charged: timeoutCharge(reserved), reason: 'timeout_full' };
  }
  if (outcome.kind === 'usage_unknown') {
    return { charged: unknownCharge(reserved), reason: 'unknown_full' };
  }
  // §19.26-ng:可证明未发出 -> 0;超时(aborted)已在上面先判,恒按全额
  if (isNotSent(outcome)) return { charged: notSentCharge(), reason: 'not_sent' };
  const usage = (outcome as { usage?: unknown }).usage as
    { kind?: unknown; input_tokens?: unknown; output_tokens?: unknown } | null | undefined;
  // MUTATION-ANCHOR: M-SETTLE-USAGE-VALID
  const valid =
    typeof usage === 'object' &&
    usage !== null &&
    usage.kind === 'exact' &&
    isTokenCount(usage.input_tokens) &&
    isTokenCount(usage.output_tokens) &&
    Number.isSafeInteger(usage.input_tokens + usage.output_tokens);
  if (!valid) {
    if (outcome.kind === 'retryable' && outcome.cause === 'timeout') {
      return { charged: timeoutCharge(reserved), reason: 'timeout_full' };
    }
    return { charged: unknownCharge(reserved), reason: 'unknown_full' };
  }
  const u = usage as { input_tokens: number; output_tokens: number };
  const actual = { in: u.input_tokens, out: u.output_tokens };
  const sum = actual.in + actual.out;
  return exceedsReservation(sum, reserved)
    ? { charged: sum, reason: 'overrun', actual }
    : { charged: sum, reason: 'exact', actual };
}
