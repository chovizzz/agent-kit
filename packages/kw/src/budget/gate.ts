import type { BudgetCfg } from '../config/types.js';
import { KwError } from '../ports/errors.js';
import type { Clock } from '../ports/fs.js';
import type { DenyLayer, Scheduler, VoucherClaimer } from '../ports/model.js';
import {
  activeReservations,
  attemptKey,
  buildCharged,
  dailyCharged,
  dayOf,
  quotaCharged,
  settleCalc,
} from './accounting.js';
import type { AnswerDailyReader } from './answer-daily.js';
import { isQuotaId, quotaOfBuildId } from './quota-id.js';
import { createVoucherIssuer } from './voucher.js';
import { randomBytes } from 'node:crypto';
import type {
  BuildOutcome,
  BudgetVerdict,
  CallPlan,
  Denied,
  Estimate,
  LedgerPort,
  LedgerRow,
  LedgerState,
  LedgerTx,
  Reservation,
  ReserveRequest,
  SettleOutcome,
  Violation,
  ViolationCode,
} from './types.js';

export type BudgetGateDeps = {
  ledger: LedgerPort;
  clock: Clock;
  budget: BudgetCfg;
  /** model.timeout:预留的并发占位 deadline,也是 FIFO 等待的最长时间。 */
  timeoutMs: number;
  corpus: 'real' | 'fixture';
  adapterBound: 'enforced' | 'none';
  scheduler: Scheduler;
  gateKey?: Uint8Array;
  /**
   * 额度层(CONTRACT §19.24a,S5.2c-1a;可选,缺省 = 行为逐字节不变):`id` = 额度身份(64 位小写十六进制),`maxTokens` = 确认额度。
   * 带它的闸只接受 `build_id` 前缀归属该额度的预留(`realBuildId`),其余一律拒(层 `build`);额度已计额含未结算预留全额、跨 attempt 求和。
   * 真路径下 `build` 桶 = 确认额度(复用既有层枚举,不加行类型 / 字段)。
   */
  quota?: { id: string; maxTokens: number };
  /**
   * 主侧读答题账本当日合计(CONTRACT §19.24b,S5.2c-1b;可选,缺省 = 主侧只算主账本,行为逐字节不变):`daily_max_tokens` 的已计额 = 主账本当日 + 答题账本当日 + 本笔,
   * `day` 取两侧末次预留日较大者。读取在持主锁期间发生(锁序 主 -> 答,逐本取锁);读取失败(锁忙 / 目录异常 / 账本损坏)= 该笔 fail-closed,绝不当 0。
   */
  answerDaily?: AnswerDailyReader;
};

export type UsageReport = {
  build_charged: number;
  day: string;
  day_charged: number;
  build_max: number;
  daily_max: number;
};

export interface BudgetGate {
  openBuild(buildId: string): Promise<void>;
  reserve(r: ReserveRequest): Promise<Reservation | Denied>;
  settle(res: Reservation, outcome: SettleOutcome): Promise<void>;
  /** 由 Publisher PRECHECK 自己调用(§7.6):同一次锁内写入封口行。 */
  verdict(buildId: string): Promise<BudgetVerdict>;
  closeBuild(buildId: string, outcome: BuildOutcome): Promise<void>;
  usage(buildId: string): Promise<UsageReport>;
  estimate(plan: CallPlan[], todayCharged?: number): Estimate;
  /** 适配器侧发现的旁路(无 voucher / 重复消费):进程内累计,在 verdict 的锁内落账为 violation(double_dispatch)。 */
  reportBypass(buildId: string): void;
  /** 适配器侧认领 voucher 的窄端口(KW1h #1):按对象身份认领本 Gate 签发的凭证,并核 call_id 与请求大小。 */
  claimVoucher: VoucherClaimer['claim'];
}

/**
 * BudgetGate(CONTRACT §7):发调用前原子预留「输入上界 + 最大输出」,同时核调用 / 构建 / 每日 / 并发;
 * 先落账(fsync)后调用;超时不释放;用量未知保守记账;封口后任何 reserve 一律 Denied(sealed)。
 */
export function createBudgetGate(d: BudgetGateDeps): BudgetGate {
  // 额度依赖在装配期校验(fail-closed:半成品额度不得悄悄变成「无额度」)
  if (d.quota !== undefined) {
    const q = d.quota;
    // MUTATION-ANCHOR: M-BATCHQUOTA-QUOTA-DEP-VALID(额度依赖不校验 -> 半成品额度悄悄变成无额度 / NaN 额度,装配期拒绝用例红)
    if (!isQuotaId(q.id) || !Number.isSafeInteger(q.maxTokens) || q.maxTokens <= 0)
      throw new KwError('E_CONFIG', { path: 'budget.quota', reason: 'bad_value' });
  }
  const quota =
    d.quota === undefined ? undefined : { id: d.quota.id, maxTokens: d.quota.maxTokens };
  const key = d.gateKey ?? randomBytes(32);
  const pending = new Map<string, number>(); // buildId -> 待落账的旁路次数
  const reportBypass = (buildId: string): void => {
    pending.set(buildId, (pending.get(buildId) ?? 0) + 1);
  };
  const vouchers = createVoucherIssuer(key, reportBypass);
  const waiters: Array<() => void> = [];
  // 进程内严格 FIFO 的准入「回合」:同一时刻只有队首在准入,其余按到达序排队;队首结束(成功 / 拒绝 / 超时 / 出错)才交棒(KW1h #7)
  const turns: Array<() => void> = [];
  let turnBusy = false;
  const acquireTurn = (): Promise<void> => {
    if (!turnBusy) {
      turnBusy = true;
      return Promise.resolve();
    }
    return new Promise<void>((res) => turns.push(res));
  };
  const releaseTurn = (): void => {
    const next = turns.shift();
    if (next) next();
    else turnBusy = false;
  };
  let freed = 0; // 每次结算 +1:唤醒不丢通知(等待者在判定 busy 与登记等待之间错过的结算,由版本号补上)
  const wake = (): void => {
    freed++;
    const w = waiters.shift();
    if (w) w();
  };

  const toReservation = (r: LedgerRow & { t: 'reserve' }, fresh: boolean): Reservation => ({
    kind: 'reserved',
    build_id: r.build_id,
    call_id: r.call_id,
    attempt: r.attempt,
    purpose: r.purpose,
    tokens: r.tokens,
    input_upper: r.input_upper,
    output_cap: r.output_cap,
    day: r.day,
    deadline: r.deadline,
    voucher: (fresh ? vouchers.issue : vouchers.reissue)(
      r.build_id,
      r.call_id,
      r.attempt,
      r.tokens,
      r.input_upper,
      r.output_cap,
    ),
  });

  type Try = Reservation | Denied | { kind: 'busy' };

  async function tryReserve(r: ReserveRequest): Promise<Try> {
    return d.ledger.withLock(async (tx: LedgerTx): Promise<Try> => {
      // now 在持锁之后才读:锁等待不得缩短占位,也不得把跨午夜的预留记到前一天(KW1h #7;M-NOW-IN-LOCK)
      // MUTATION-ANCHOR: M-NOW-IN-LOCK
      const now = d.clock.now();
      const st = tx.replay();
      // 封口先于幂等(§7.6 优先于 §7.3):封口后任何 reserve 一律 Denied(sealed),同键重试也不例外(KW1h #6)
      // MUTATION-ANCHOR: M-SEAL-BEFORE-IDEMPOTENT
      if (st.closed.has(r.build_id)) {
        await tx.append({ t: 'deny', build_id: r.build_id, layer: 'sealed', purpose: r.purpose });
        await tx.append({ t: 'violation', build_id: r.build_id, code: 'denied_phase', count: 1 });
        return { kind: 'denied', layer: 'sealed' };
      }
      const existing = st.res.get(attemptKey(r.build_id, r.call_id, r.attempt));
      // 幂等:本 issuer 签发过则同一 voucher;已结算 / 他进程签发的预留给已作废的凭证(不可再派发,Q2)
      if (existing) return toReservation(existing.reserve, false);
      const n = r.input_upper + r.output_cap;
      // 答题侧合计在幂等返回之后、额度检查之前读(同键重放不因读取失败被拒;读取失败 -> 本笔拒,不放行)
      const ans = d.answerDaily === undefined ? undefined : await d.answerDaily.snapshot();
      const lastDay =
        ans === undefined ||
        ans.lastDay === null ||
        (st.lastDay !== null && st.lastDay >= ans.lastDay)
          ? st.lastDay
          : ans.lastDay;
      const day = dayOf(now, d.budget.timezone, lastDay);
      const deny = async (layer: DenyLayer): Promise<Denied> => {
        await tx.append({ t: 'deny', build_id: r.build_id, layer, purpose: r.purpose });
        return { kind: 'denied', layer };
      };
      // 比较一律写成「!(x <= max) 即拒」:NaN 不会让上限悄悄失效(KW1h #4 第二道;M-LEDGER-NAN-GUARD)
      // MUTATION-ANCHOR: M-LEDGER-NAN-GUARD
      if (!(n <= d.budget.call_max_tokens)) return deny('call');
      if (!(buildCharged(st, r.build_id) + n <= d.budget.build_max_tokens)) return deny('build');
      if (quota !== undefined) {
        // 归属只认 build_id 前缀;不属于本额度的预留不得占用 / 绕过它(M-BATCHQUOTA-BELONGS)
        // MUTATION-ANCHOR: M-BATCHQUOTA-BELONGS(去掉归属核对 -> 别的额度 / 无前缀 build_id 的预留绕过额度层)
        if (quotaOfBuildId(r.build_id) !== quota.id) return deny('build');
        // MUTATION-ANCHOR: M-BATCHQUOTA-CAP(去掉额度层 -> 第 N+1 笔越过确认额度,不超发属性红)
        if (!(quotaCharged(st, quota.id) + n <= quota.maxTokens)) return deny('build');
      }
      // MUTATION-ANCHOR: M-QUOTA-DAILY-COMBINED-MAIN(主侧只算主账本当日 -> 两本合计越过 daily_max_tokens 而放行,合并日额度属性红)
      const dayCharged = dailyCharged(st, day) + (ans === undefined ? 0 : ans.chargedOn(day));
      if (!(dayCharged + n <= d.budget.daily_max_tokens)) return deny('daily');
      if (activeReservations(st, now.getTime()) >= d.budget.max_concurrency)
        return { kind: 'busy' }; // 排队,不是违规;等待超时才记 deny(concurrency)
      const deadline = new Date(now.getTime() + d.timeoutMs).toISOString();
      await tx.append({
        t: 'reserve',
        build_id: r.build_id,
        call_id: r.call_id,
        attempt: r.attempt,
        purpose: r.purpose,
        tokens: n,
        input_upper: r.input_upper,
        output_cap: r.output_cap,
        day,
        deadline,
      });
      const row = tx.replay().res.get(attemptKey(r.build_id, r.call_id, r.attempt));
      return toReservation((row as NonNullable<typeof row>).reserve, true);
    });
  }

  const waitForSlot = (ms: number): Promise<boolean> =>
    new Promise<boolean>((resolve) => {
      let done = false;
      const cancel = d.scheduler.after(ms, () => {
        if (done) return;
        done = true;
        const i = waiters.indexOf(onWake);
        if (i >= 0) waiters.splice(i, 1);
        resolve(false);
      });
      const onWake = (): void => {
        if (done) return;
        done = true;
        cancel();
        resolve(true);
      };
      waiters.push(onWake);
    });

  const tryOnce = async (r: ReserveRequest): Promise<Try> => {
    try {
      return await tryReserve(r);
    } catch (e) {
      if (e instanceof KwError && e.code === 'E_LEDGER_BUSY')
        return { kind: 'denied', layer: 'ledger' }; // fail-closed:宁可不调用
      throw e; // 其余(E_LEDGER_CORRUPT 等)上抛,不得吞成 busy 再记 deny(concurrency)
    }
  };

  async function admit(r: ReserveRequest, startMs: number): Promise<Reservation | Denied> {
    for (;;) {
      const seen = freed;
      const t = await tryOnce(r);
      if (t.kind !== 'busy') return t as Reservation | Denied;
      if (freed !== seen) continue; // 判定期间有预留结算:直接重判,不等唤醒
      const left = d.timeoutMs - (d.clock.now().getTime() - startMs);
      const woke = left > 0 ? await waitForSlot(left) : false;
      if (!woke) {
        // 等待超时:最后核一次,仍满才记 deny(concurrency)
        const last = await tryOnce(r);
        if (last.kind !== 'busy') return last as Reservation | Denied;
        await d.ledger.withLock(async (tx) => {
          await tx.append({
            t: 'deny',
            build_id: r.build_id,
            layer: 'concurrency',
            purpose: r.purpose,
          });
        });
        return { kind: 'denied', layer: 'concurrency' };
      }
    }
  }

  return {
    async openBuild(buildId): Promise<void> {
      await d.ledger.withLock(async (tx) => {
        if (tx.replay().rows.some((x) => x.t === 'build_open' && x.build_id === buildId)) return;
        await tx.append({ t: 'build_open', build_id: buildId });
      });
    },

    async reserve(r): Promise<Reservation | Denied> {
      if (d.adapterBound === 'none' && d.corpus === 'real') throw new KwError('E_ADAPTER_NO_BOUND');
      const startMs = d.clock.now().getTime(); // 总时限从入队时计(含排队等回合)
      // MUTATION-ANCHOR: M-FIFO-HEAD-ONLY
      await acquireTurn();
      try {
        return await admit(r, startMs);
      } finally {
        releaseTurn();
      }
    },

    async settle(res, outcome): Promise<void> {
      await d.ledger.withLock(async (tx) => {
        const st = tx.replay();
        const rec = st.res.get(attemptKey(res.build_id, res.call_id, res.attempt));
        if (!rec) throw new KwError('E_LEDGER_CONFLICT', { reason: 'settle_without_reserve' });
        const calc = settleCalc(rec.reserve.tokens, outcome);
        if (rec.settle) {
          const s = rec.settle;
          const same =
            s.charged === calc.charged &&
            s.reason === calc.reason &&
            JSON.stringify(s.actual ?? null) === JSON.stringify(calc.actual ?? null);
          if (same) return; // 幂等
          throw new KwError('E_LEDGER_CONFLICT', { reason: 'settle_differs' });
        }
        await tx.append({
          t: 'settle',
          build_id: res.build_id,
          call_id: res.call_id,
          attempt: res.attempt,
          charged: calc.charged,
          reason: calc.reason,
          ...(calc.actual ? { actual: calc.actual } : {}),
        });
      });
      // 已结算的预留其凭证作废:未派发即结算(如晚拒授权)也不得再被认领(KW1h #6 / Q2)
      vouchers.retire(res.build_id, res.call_id, res.attempt, res.tokens);
      wake();
    },

    async verdict(buildId): Promise<BudgetVerdict> {
      try {
        return await d.ledger.withLock(async (tx) => {
          const flushed = pending.get(buildId) ?? 0;
          if (flushed > 0) {
            await tx.append({
              t: 'violation',
              build_id: buildId,
              code: 'double_dispatch',
              count: flushed,
            });
            // 读取时的值已落账;await 期间新到的上报不得丢:只减去已落账数(KW1h #2 评审)
            const left = (pending.get(buildId) ?? 0) - flushed;
            if (left > 0) pending.set(buildId, left);
            else pending.delete(buildId);
          }
          const st = tx.replay();
          const violations = computeViolations(st, buildId, d.budget);
          if (!st.closed.has(buildId)) {
            for (const v of violations) {
              if (v.code !== 'double_dispatch')
                await tx.append({
                  t: 'violation',
                  build_id: buildId,
                  code: v.code,
                  count: v.count,
                });
            }
            await tx.append({ t: 'build_close', build_id: buildId, outcome: 'sealed' });
          }
          return { ok: violations.length === 0, violations };
        });
      } catch (e) {
        if (e instanceof KwError && (e.code === 'E_LEDGER_CORRUPT' || e.code === 'E_LEDGER_BUSY'))
          return { ok: false, violations: [{ code: 'ledger_error', count: 1 }] };
        throw e;
      }
    },

    async closeBuild(buildId, outcome): Promise<void> {
      await d.ledger.withLock(async (tx) => {
        await tx.append({ t: 'build_close', build_id: buildId, outcome });
      });
    },

    async usage(buildId): Promise<UsageReport> {
      return d.ledger.withLock(async (tx) => {
        const st = tx.replay();
        const day = dayOf(d.clock.now(), d.budget.timezone, st.lastDay);
        return {
          build_charged: buildCharged(st, buildId),
          day,
          day_charged: dailyCharged(st, day),
          build_max: d.budget.build_max_tokens,
          daily_max: d.budget.daily_max_tokens,
        };
      });
    },

    estimate(plan, todayCharged = 0): Estimate {
      return estimatePlan(plan, d.budget, todayCharged);
    },

    reportBypass,
    claimVoucher: (v, x) => vouchers.claim(v, x),
  };
}

/** §7.7 估算:保守上界(各调用预留额之和),按 purpose 分项。 */
export function estimatePlan(plan: CallPlan[], b: BudgetCfg, todayCharged = 0): Estimate {
  const sum = { extract: 0, verify: 0, curate: 0 };
  let over = false;
  for (const c of plan) {
    const n = c.input_upper + c.output_cap;
    sum[c.purpose] += n;
    if (n > b.call_max_tokens) over = true;
  }
  const total = sum.extract + sum.verify + sum.curate;
  return {
    extract_tokens: sum.extract,
    verify_tokens: sum.verify,
    curate_tokens: sum.curate,
    total,
    over: {
      call: over,
      build: total > b.build_max_tokens,
      daily: todayCharged + total > b.daily_max_tokens,
    },
  };
}

/** 任一阶段发生任何 deny 即否决(§7.6 denied_phase;M-VERDICT-PHASE:变异后只认抽取阶段)。 */
export function deniedPhaseCount(st: LedgerState, buildId: string): number {
  // MUTATION-ANCHOR: M-VERDICT-PHASE
  let n = 0;
  for (const r of st.rows) if (r.t === 'deny' && r.build_id === buildId) n++;
  return n;
}

/** 由账本状态算出该构建的违规(§7.6)。纯函数。 */
export function computeViolations(st: LedgerState, buildId: string, b: BudgetCfg): Violation[] {
  const out: Violation[] = [];
  const add = (code: ViolationCode, count: number): void => {
    if (count > 0) out.push({ code, count });
  };
  let overrun = 0;
  let comp = 0;
  let unsettled = 0;
  let dbl = 0;
  const days = new Set<string>();
  let tooBig = 0;
  for (const rec of st.res.values()) {
    if (rec.reserve.build_id !== buildId) continue;
    days.add(rec.reserve.day);
    if (rec.reserve.tokens > b.call_max_tokens) tooBig++;
    if (!rec.settle) unsettled++;
    else {
      if (rec.settle.reason === 'overrun') overrun++;
      const a = rec.settle.actual;
      if (a && (a.in > rec.reserve.input_upper || a.out > rec.reserve.output_cap)) comp++;
    }
  }
  for (const r of st.rows)
    if (r.t === 'violation' && r.build_id === buildId && r.code === 'double_dispatch')
      dbl += r.count;
  add('overrun', overrun);
  add('over_cap_component', comp);
  add('unsettled', unsettled);
  add('double_dispatch', dbl);
  add('denied_phase', deniedPhaseCount(st, buildId));
  let post = tooBig;
  if (buildCharged(st, buildId) > b.build_max_tokens) post++;
  for (const day of days) if (dailyCharged(st, day) > b.daily_max_tokens) post++;
  add('over_cap_post_hoc', post);
  // 并发:任一时刻未过期未结算预留数 > max_concurrency(按重放顺序检查,由本构建的预留触发才计入本构建)
  const active = new Map<string, number>();
  let conc = 0;
  for (const r of st.rows) {
    if (r.t === 'reserve') {
      const at = Date.parse(r.ts);
      for (const [k, dl] of active) if (dl <= at) active.delete(k);
      active.set(attemptKey(r.build_id, r.call_id, r.attempt), Date.parse(r.deadline));
      if (active.size > b.max_concurrency && r.build_id === buildId) conc++;
    } else if (r.t === 'settle') {
      active.delete(attemptKey(r.build_id, r.call_id, r.attempt));
    }
  }
  add('concurrency_exceeded', conc);
  return out;
}
