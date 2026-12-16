import { KwError } from '../ports/errors.js';
import type { AnswerBudgetPort } from '../model/pipeline.js';
import type { AnswerGate, AnswerReservation } from './answer-gate.js';
import type { ArmObservation } from './answer-ledger.js';
import type { AnswerArm } from './answer-row.js';

/**
 * 答题调用的观测器(CONTRACT §19.16 续三):**独立于账本重放**,在调用点上记账——每次 `pipeline.call`(一轮模型调用)记一笔
 * `initiated`;每次**真走到预留**的尝试(含每次重试)记一笔 `reserved`(键 = 调用 id + 尝试序号)。首笔就在来源校验 / 出站扫描 / 预算前被拒的调用
 * 只有 `initiated`、没有 `reserved`(合法,且账本里没有行)。
 * `observation()` 的 `initiated` 按**尝试**计(与 `proveSameModel` 的「预留笔数 <= 发起笔数」同口径):发起过的调用若重试,第 2 次起的每笔预留
 * 各补一次发起;**没有发起记录**的调用却有预留时不补(总数仍可能被别的调用抵消,所以孤立预留由 `reconcileObservations` 逐键拒)。
 * `observation()` 喂给 `proveSameModel`;`reservedKeys()` 供逐项对账(缺行 / 多行 / 重复 / 跨 run 行各自失败)。
 */
export type CallObserver = {
  initiated(arm: AnswerArm, callId: string): void;
  reserved(arm: AnswerArm, callId: string, attempt: number): void;
  observation(): Record<AnswerArm, ArmObservation>;
  reservedKeys(): ReadonlyArray<{ arm: AnswerArm; call_id: string; attempt: number }>;
  /** 发起过的调用(逐项对账核「每笔预留都有对应发起」)。 */
  initiatedCalls(): ReadonlyArray<{ arm: AnswerArm; call_id: string }>;
};

export function createCallObserver(): CallObserver {
  const init: Array<{ arm: AnswerArm; call_id: string }> = [];
  const keys: Array<{ arm: AnswerArm; call_id: string; attempt: number }> = [];
  const observe = (arm: AnswerArm): ArmObservation => {
    const calls = init.filter((c) => c.arm === arm).map((c) => c.call_id);
    const mine = keys.filter((k) => k.arm === arm);
    let retries = 0;
    for (const id of new Set(calls))
      retries += Math.max(0, mine.filter((k) => k.call_id === id).length - 1);
    return { initiated: calls.length + retries, reserved: mine.length };
  };
  return {
    initiated(arm, call_id) {
      init.push({ arm, call_id });
    },
    reserved(arm, call_id, attempt) {
      keys.push({ arm, call_id, attempt });
    },
    observation: () => ({ wiki: observe('wiki'), control: observe('control') }),
    reservedKeys: () => keys.map((k) => ({ ...k })),
    initiatedCalls: () => init.map((c) => ({ ...c })),
  };
}

/**
 * 逐项对账:观测到的每次预留键必须**恰好一次**出现在本 run 的账本预留行里,账本里本 run 的每一行也必须被观测到。
 * 缺行 / 多行 / 重复 / 跨 run 行 -> `E_EVAL_ARMS{reason:'model', part:'coverage'}`(与 `proveSameModel` 的覆盖失败同一口径,但逐键而不只是计数)。
 */
export function reconcileObservations(
  rows: ReadonlyArray<{ run_id: string; arm: AnswerArm; call_id: string; attempt: number }>,
  runId: string,
  obs: CallObserver,
): void {
  const reserved = obs.reservedKeys();
  const key = (arm: string, c: string, a: number): string => JSON.stringify([arm, c, a]);
  const mine = rows.filter((r) => r.run_id === runId);
  const have = new Map<string, number>();
  for (const r of mine)
    have.set(
      key(r.arm, r.call_id, r.attempt),
      (have.get(key(r.arm, r.call_id, r.attempt)) ?? 0) + 1,
    );
  const want = new Map<string, number>();
  for (const k of reserved)
    want.set(
      key(k.arm, k.call_id, k.attempt),
      (want.get(key(k.arm, k.call_id, k.attempt)) ?? 0) + 1,
    );
  // MUTATION-ANCHOR: M-S53B3B-RECONCILE-PER-KEY(只比计数不逐键核 -> 一行缺失、另一行重复时笔数相等而被放过)
  let ok = have.size === want.size;
  for (const [k, n] of want) if (have.get(k) !== n || n !== 1) ok = false;
  // 每笔预留都须对应一次发起过的调用(逐键,不比总数:别的调用「发起后、预留前被拒」的余额不能抵掉一笔孤立预留)
  // MUTATION-ANCHOR: M-S53B3B-RECONCILE-INITIATED(去掉 -> 从未发起的调用的预留被计数相抵而放过)
  const started = new Set(obs.initiatedCalls().map((c) => JSON.stringify([c.arm, c.call_id])));
  if (reserved.some((k) => !started.has(JSON.stringify([k.arm, k.call_id])))) ok = false;
  if (!ok) throw new KwError('E_EVAL_ARMS', { reason: 'model', part: 'coverage' });
}

/**
 * 管线的答题预算端口垫片:把管线的 `{build_id, call_id, attempt, input_upper, output_cap}` 翻成答题额度闸自己的
 * `AnswerReserveRequest{run_id, arm, ...}`(`build_id` 在评测里就是本次 run id,臂固定在垫片实例上,**请求方无法改臂**)。
 * 闸层 `run` 对管线报 `build`(管线的 `DenyLayer` 没有 `run`);预留成功才记一笔观测;结算句柄把预留封在闭包里,调用方给不了别的预留。
 */
export function createAnswerBudgetShim(d: {
  gate: AnswerGate;
  arm: AnswerArm;
  observer: CallObserver;
}): AnswerBudgetPort {
  return {
    async reserve(r) {
      const res = await d.gate.reserve({
        run_id: r.build_id,
        arm: d.arm,
        call_id: r.call_id,
        attempt: r.attempt,
        input_upper: r.input_upper,
        output_cap: r.output_cap,
      });
      if (res.kind === 'denied')
        return { kind: 'denied', layer: res.layer === 'run' ? 'build' : res.layer };
      d.observer.reserved(d.arm, r.call_id, r.attempt);
      const held: AnswerReservation = res;
      return {
        kind: 'reserved',
        voucher: held.voucher,
        settle: (outcome) => d.gate.settle(held, outcome),
      };
    },
  };
}
