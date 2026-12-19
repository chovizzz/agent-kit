import { randomBytes } from 'node:crypto';
import type { BudgetCfg } from '../config/types.js';
import { KwError } from '../ports/errors.js';
import type { Clock } from '../ports/fs.js';
import type { DispatchVoucher, VoucherClaimer } from '../ports/model.js';
import { activeReservations, attemptKey, dailyCharged, dayOf, settleCalc } from './accounting.js';
import {
  activeAnswerReservations,
  answerDailyCharged,
  answerQuotaCharged,
  answerRunCharged,
} from './answer-ledger.js';
import type { AnswerLedgerPort, AnswerLedgerTx } from './answer-ledger.js';
import { identSha256, isAnswerId } from './answer-row.js';
import type { AnswerArm, AnswerDenyLayer, AnswerIdent, AnswerReserveRow } from './answer-row.js';
import type { LedgerPort, LedgerTx, SettleOutcome } from './types.js';
import { createVoucherIssuer } from './voucher.js';

/**
 * 答题额度闸(CONTRACT §19.16 续,S5.3b-3a):答题调用走**独立答题账本**(桶 `eval_answer`),
 * 额度与主账本**合并核算**:`daily_max_tokens` 的已计额 = 主账本当日 + 答题账本当日 + 本笔。
 *
 * **锁顺序(固定,不得颠倒)**:主账本锁(外层)-> 答题账本锁(内层)。
 * - `reserve`:先取主账本锁(只读重放,**从不向主账本追加业务行**;文件版 `withLock` 进锁时仍会修复主账本的撕裂尾部),再取答题账本锁,持有两把锁读两本合计、判定、向答题账本追加预留行;
 * - `usage` 同样按「主 -> 答」取两把锁(要读两本一致的快照);只有 `settle` 单取答题账本锁(结算只改本账本里已有预留的计额);
 * - 任何持有答题账本锁的路径**不得**再去取主账本锁(会与 `reserve` 形成环)。
 * 两个文件各自有「每次只向一本追加」的原子性,没有跨文件原子写;跨文件的正确性由「所有会消耗当日额度的写者在同一锁序下读两本合计再预留」承担——
 * 主账本一侧的写者(`BudgetGate.reserve`)经可选依赖 `answerDaily` 读答题账本合计(S5.2c-1b,§19.24b;同一锁序:主 -> 答,逐本取锁);
 * 不传该依赖时主侧不读答题合计(现状)。**不声明生产合并限额已实现**:生产端口仍恒拒,real 路径恒停在预算闸之前,没有真实占用。
 *
 * 崩溃恢复:预留行 fsync 之后才派发;崩溃遗留的未结算预留按**全额**计入两本合计(没有回收操作);重放同键 `reserve` 幂等(不追加、返回
 * 已有预留 + 一张已作废的凭证,不能再派发一次);撕裂尾部由账本在进锁时修复;`day = max(本地日, 两本账本末次预留日)`,回拨时钟不重置额度。
 */

export type AnswerGateDeps = {
  /** 主账本:只在持锁期间**重放读取**,闸从不向它追加。 */
  main: LedgerPort;
  answer: AnswerLedgerPort;
  clock: Clock;
  /** `call_max_tokens`、`daily_max_tokens`、`timezone` 取自它(与主账本同一份配置)。 */
  budget: BudgetCfg;
  /** 评测预算(`eval_max_tokens`):单次评测运行(run_id)的已计额上限,正安全整数。 */
  evalMaxTokens: number;
  /** 调用身份:装配处由已签发授权与已钉死端点给出,逐行写进预留行;**臂没有任何入口能改它**。 */
  ident: AnswerIdent;
  /** 预留的 deadline 占位(= `model.timeout`);本块不据它做并发准入。 */
  timeoutMs: number;
  gateKey?: Uint8Array;
  /**
   * 运行额度的比较范围(CONTRACT §19.24b,S5.2c-1b;可选,缺省 `'run'` = 行为逐字节不变):
   * `'run'` = 按 `run_id`(夹具路径);`'quota'` = 本账本文件(= 一个额度身份)内**全部 run** 的已计额(真路径:k 次 attempt 共用同一份额度,
   * 第 k+1 次 attempt 不再另得一份)。不新增层枚举、行类型或账本版本:`run` 层在真路径下读作「`eval_max_tokens` 桶」。
   */
  capScope?: 'run' | 'quota';
  /**
   * 并发准入(S5.2c-1b;可选,缺省不设 = 现状):主账本与本答题账本里**未过期的未结算预留数之和** ≥ 它 -> 返回未记账的 `denied{layer:'ledger'}`
   * (fail-closed,不排队:评测两臂顺序执行,等待没有意义)。
   */
  maxConcurrency?: number;
};

export type AnswerReserveRequest = {
  run_id: string;
  arm: AnswerArm;
  call_id: string;
  attempt: number;
  input_upper: number;
  output_cap: number;
};

export type AnswerReservation = {
  kind: 'reserved';
  run_id: string;
  arm: AnswerArm;
  call_id: string;
  attempt: number;
  tokens: number;
  input_upper: number;
  output_cap: number;
  day: string;
  deadline: string;
  ident_sha256: string;
  voucher: DispatchVoucher;
};
/** `ledger` = 取不到锁(忙):不落账(没有锁就不能写),fail-closed 当拒。其余三层落 `a_deny` 行。 */
export type AnswerDenied = { kind: 'denied'; layer: AnswerDenyLayer | 'ledger' };

export type AnswerUsage = {
  day: string;
  run_charged: number;
  day_charged_main: number;
  day_charged_answer: number;
  /** 主 + 答:`daily_max_tokens` 比较的对象。 */
  day_charged_combined: number;
  run_max: number;
  daily_max: number;
};

export interface AnswerGate {
  reserve(r: AnswerReserveRequest): Promise<AnswerReservation | AnswerDenied>;
  settle(res: AnswerReservation, outcome: SettleOutcome): Promise<void>;
  usage(runId: string): Promise<AnswerUsage>;
  /** 适配器侧认领 voucher 的窄端口(与主闸同一类型)。 */
  claimVoucher: VoucherClaimer['claim'];
  /** 凭证被重复认领的进程内累计次数(报告用;本块不落账)。 */
  bypassCount(): number;
}

const isCount = (n: unknown): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const isPos = (n: unknown): n is number => isCount(n) && n >= 1;
const nonEmpty = isAnswerId;

function assertRequest(r: AnswerReserveRequest): void {
  const ok =
    nonEmpty(r.run_id) &&
    (r.arm === 'wiki' || r.arm === 'control') &&
    nonEmpty(r.call_id) &&
    isPos(r.attempt) &&
    isCount(r.input_upper) &&
    isCount(r.output_cap);
  if (!ok) throw new KwError('E_INTERNAL', { reason: 'answer_reserve_request' });
}

export function createAnswerGate(d: AnswerGateDeps): AnswerGate {
  if (!isPos(d.evalMaxTokens)) throw new KwError('E_INTERNAL', { reason: 'answer_eval_max' });
  const identDigest = identSha256(d.ident); // 装配错误在构造时就抛
  // 可选依赖在装配期校验:半成品配置不得悄悄变成缺省(fail-closed)
  if (d.capScope !== undefined && d.capScope !== 'run' && d.capScope !== 'quota')
    throw new KwError('E_INTERNAL', { reason: 'answer_cap_scope' });
  if (d.maxConcurrency !== undefined && !isPos(d.maxConcurrency))
    throw new KwError('E_INTERNAL', { reason: 'answer_max_concurrency' });
  const capScope = d.capScope ?? 'run';
  const maxConcurrency = d.maxConcurrency;
  const key = d.gateKey ?? randomBytes(32);
  let bypass = 0;
  const vouchers = createVoucherIssuer(key, () => {
    bypass++;
  });

  const toReservation = (r: AnswerReserveRow, fresh: boolean): AnswerReservation => ({
    kind: 'reserved',
    run_id: r.run_id,
    arm: r.arm,
    call_id: r.call_id,
    attempt: r.attempt,
    tokens: r.tokens,
    input_upper: r.input_upper,
    output_cap: r.output_cap,
    day: r.day,
    deadline: r.deadline,
    ident_sha256: r.ident_sha256,
    voucher: (fresh ? vouchers.issue : vouchers.reissue)(
      r.run_id,
      r.call_id,
      r.attempt,
      r.tokens,
      r.input_upper,
      r.output_cap,
    ),
  });

  /** 两本账本的末次预留日取大:任一本的日界都不得被时钟回拨重置。 */
  const dayFor = (now: Date, mainLast: string | null, answerLast: string | null): string => {
    const last =
      mainLast === null
        ? answerLast
        : answerLast === null || mainLast > answerLast
          ? mainLast
          : answerLast;
    return dayOf(now, d.budget.timezone, last);
  };

  async function reserveLocked(
    mainTx: LedgerTx,
    tx: AnswerLedgerTx,
    r: AnswerReserveRequest,
  ): Promise<AnswerReservation | AnswerDenied> {
    // now 在两把锁都持有之后才读:锁等待不得缩短占位,也不得把跨午夜的预留记到前一天
    const now = d.clock.now();
    const mst = mainTx.replay();
    const ast = tx.replay();
    // 同一份账本里的身份必须单一:额度身份绑定运行计划(含模型 / 协议 / 端点),换了身份却写进同一个文件 = 装配错误,拒
    for (const rec of ast.res.values())
      if (rec.reserve.ident_sha256 !== identDigest)
        throw new KwError('E_LEDGER_CONFLICT', { reason: 'ident_mismatch' });
    const existing = ast.res.get(attemptKey(r.run_id, r.call_id, r.attempt));
    if (existing !== undefined) {
      // 幂等:同键重放不追加、不改额度;但内容必须一致(同一个 (run, call, attempt) 不能被改成别的臂 / 别的额度)
      const e = existing.reserve;
      if (
        e.arm !== r.arm ||
        e.input_upper !== r.input_upper ||
        e.output_cap !== r.output_cap ||
        e.ident_sha256 !== identDigest
      )
        throw new KwError('E_LEDGER_CONFLICT', { reason: 'reserve_differs' });
      return toReservation(e, false);
    }
    const n = r.input_upper + r.output_cap;
    const day = dayFor(now, mst.lastDay, ast.lastDay);
    const deny = async (layer: AnswerDenyLayer): Promise<AnswerDenied> => {
      await tx.append({ t: 'a_deny', run_id: r.run_id, arm: r.arm, layer });
      return { kind: 'denied', layer };
    };
    // 比较一律写成「!(合计 <= 上限) 即拒」,并要求合计是安全整数:NaN / 溢出不会让上限悄悄失效
    const within = (total: number, max: number): boolean =>
      Number.isSafeInteger(total) && total <= max;
    // MUTATION-ANCHOR: M-S53B3-ANSWER-CALL-CAP(去掉单笔上限 -> 超过 call_max_tokens 的答题调用被预留)
    if (!within(n, d.budget.call_max_tokens)) return deny('call');
    if (capScope === 'quota') {
      // MUTATION-ANCHOR: M-QUOTA-CAPSCOPE(真路径仍按 run 计 -> 同一额度第 k+1 个 run 越过确认额度而放行)
      if (!within(answerQuotaCharged(ast) + n, d.evalMaxTokens)) return deny('run');
    }
    // MUTATION-ANCHOR: M-S53B3-ANSWER-RUN-CAP(去掉运行额度 -> 评测运行越过 eval_max_tokens 仍被预留)
    if (!within(answerRunCharged(ast, r.run_id) + n, d.evalMaxTokens)) return deny('run');
    // MUTATION-ANCHOR: M-S53B3-ANSWER-COMBINED-DAILY(只算答题账本 / 只算主账本 -> 两本合计越过 daily_max_tokens 而放行)
    const combined = dailyCharged(mst, day) + answerDailyCharged(ast, day);
    if (!within(combined + n, d.budget.daily_max_tokens)) return deny('daily');
    if (maxConcurrency !== undefined) {
      // 两侧之和:答题调用与主账本调用共用一份并发名额;已拒的请求不占名额,所以放在所有落账拒绝之后,只返回未记账的 ledger 拒
      // MUTATION-ANCHOR: M-QUOTA-CONCURRENCY(不做并发准入 / 只数一侧 -> 并发预留超过 max_concurrency 仍放行)
      const active =
        activeReservations(mst, now.getTime()) + activeAnswerReservations(ast, now.getTime());
      if (!(active < maxConcurrency)) return { kind: 'denied', layer: 'ledger' };
    }
    const deadline = new Date(now.getTime() + d.timeoutMs).toISOString();
    await tx.append({
      t: 'a_reserve',
      run_id: r.run_id,
      arm: r.arm,
      call_id: r.call_id,
      attempt: r.attempt,
      // 身份由闸写入,取自装配处钉死的 ident;请求里没有这个字段
      // MUTATION-ANCHOR: M-S53B3-LEDGER-IDENT-FROM-GATE(身份改取请求 / 臂自报 -> 臂可以自称任何模型)
      bucket: 'eval_answer',
      ident_sha256: identDigest,
      tokens: n,
      input_upper: r.input_upper,
      output_cap: r.output_cap,
      day,
      deadline,
    });
    const row = tx.replay().res.get(attemptKey(r.run_id, r.call_id, r.attempt));
    return toReservation((row as NonNullable<typeof row>).reserve, true);
  }

  /** 凭证作废:额度取账本里的预留行,不取调用方手里的 `res.tokens`。 */
  // MUTATION-ANCHOR: M-S53B3-SETTLE-RETIRE-FROM-LEDGER(退役改用调用方 res.tokens -> 篡改 tokens 的结算让凭证留存可认领)
  const retireLedgerRow = (r: AnswerReserveRow): void =>
    vouchers.retire(r.run_id, r.call_id, r.attempt, r.tokens);

  return {
    async reserve(raw): Promise<AnswerReservation | AnswerDenied> {
      // MUTATION-ANCHOR: M-S53B3-REQUEST-SNAPSHOT(直接用调用方的原请求对象 -> 锁等待期间被改动的 call_id / 臂 / 额度落进账本)
      // 先取标量快照再校验快照(校验与使用读的是同一份值):之后的 await(锁等待 / 追加)期间调用方改动原对象,不得影响键、落账内容与返回的预留
      const r: AnswerReserveRequest = {
        run_id: raw.run_id,
        arm: raw.arm,
        call_id: raw.call_id,
        attempt: raw.attempt,
        input_upper: raw.input_upper,
        output_cap: raw.output_cap,
      };
      assertRequest(r);
      try {
        // 锁序:主账本(外)-> 答题账本(内)。主账本在此只读。
        // MUTATION-ANCHOR: M-S53B3-LOCK-ORDER(两把锁颠倒 / 不取主账本锁 -> 与主账本写者交错时读到过期合计,合计越线)
        return await d.main.withLock((mainTx) =>
          d.answer.withLock((tx) => reserveLocked(mainTx, tx, r)),
        );
      } catch (e) {
        if (e instanceof KwError && e.code === 'E_LEDGER_BUSY')
          return { kind: 'denied', layer: 'ledger' }; // fail-closed:宁可不调用
        throw e; // E_LEDGER_CORRUPT 等上抛:读不到可信的合计就不放行
      }
    },

    async settle(res, outcome): Promise<void> {
      const runId = res.run_id;
      const callId = res.call_id;
      const attempt = res.attempt;
      await d.answer.withLock(async (tx) => {
        const rec = tx.replay().res.get(attemptKey(runId, callId, attempt));
        if (!rec) throw new KwError('E_LEDGER_CONFLICT', { reason: 'settle_without_reserve' });
        const calc = settleCalc(rec.reserve.tokens, outcome);
        if (rec.settle) {
          const s = rec.settle;
          const same =
            s.charged === calc.charged &&
            s.reason === calc.reason &&
            JSON.stringify(s.actual ?? null) === JSON.stringify(calc.actual ?? null);
          if (same) {
            retireLedgerRow(rec.reserve);
            return; // 幂等
          }
          throw new KwError('E_LEDGER_CONFLICT', { reason: 'settle_differs' });
        }
        // 先退役、再落结算:结算一旦落盘就会释放额度,此后凭证必须已不可认领(解锁等后续步骤失败也不例外);
        // 反过来「退役了但结算没落盘」只会让这张凭证多作废一次,是保守方向
        retireLedgerRow(rec.reserve);
        await tx.append({
          t: 'a_settle',
          run_id: runId,
          call_id: callId,
          attempt,
          charged: calc.charged,
          reason: calc.reason,
          ...(calc.actual ? { actual: calc.actual } : {}),
        });
      });
    },

    async usage(runId): Promise<AnswerUsage> {
      return d.main.withLock((mainTx) =>
        d.answer.withLock(async (tx) => {
          const mst = mainTx.replay();
          const ast = tx.replay();
          const day = dayFor(d.clock.now(), mst.lastDay, ast.lastDay);
          const m = dailyCharged(mst, day);
          const a = answerDailyCharged(ast, day);
          return {
            day,
            run_charged: answerRunCharged(ast, runId),
            day_charged_main: m,
            day_charged_answer: a,
            day_charged_combined: m + a,
            run_max: d.evalMaxTokens,
            daily_max: d.budget.daily_max_tokens,
          };
        }),
      );
    },

    claimVoucher: (v, x) => vouchers.claim(v, x),
    bypassCount: () => bypass,
  };
}
