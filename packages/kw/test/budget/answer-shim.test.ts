import { describe, expect, it } from 'vitest';
import { proveSameModel, replayAnswerText } from '../../src/budget/answer-ledger.js';
import {
  createAnswerBudgetShim,
  createCallObserver,
  reconcileObservations,
} from '../../src/budget/answer-shim.js';
import { ANSWER_FILE, IDENT_SHA, QUOTA, makeAnswerEnv } from '../helpers/answer-env.js';
import { okText } from '../helpers/answer-pipe-env.js';
import { settled } from '../helpers/settled.js';

/**
 * KW5 S5.3b-3b:答题预算垫片与调用观测(CONTRACT §19.16 续三)。垫片把管线的预留请求翻成答题闸的请求;
 * 臂固定在垫片实例上;观测器独立于账本重放。合成数据,无网络。
 */
const PREQ = (call: string, attempt = 1, over: Record<string, unknown> = {}) => ({
  build_id: 'run-1',
  call_id: call,
  attempt,
  input_upper: 90,
  output_cap: 10,
  ...over,
});
const rowOf = (arm: 'wiki' | 'control', call: string, attempt = 1, run = 'run-1') => ({
  run_id: run,
  arm,
  call_id: call,
  attempt,
});

describe('垫片映射', () => {
  it('预留成功:账本行的 run_id = build_id、臂 = 垫片实例的臂 请求里同名字段无效,并记一笔 reserved', async () => {
    const env = makeAnswerEnv();
    const observer = createCallObserver();
    const shim = createAnswerBudgetShim({ gate: env.gate, arm: 'control', observer });
    const r = await shim.reserve({ ...PREQ('c1'), arm: 'wiki' } as never);
    expect(r.kind).toBe('reserved');
    const st = replayAnswerText(env.mem.readText(ANSWER_FILE), QUOTA).state;
    const row = [...st.res.values()][0]?.reserve;
    expect(row).toMatchObject({ run_id: 'run-1', arm: 'control', call_id: 'c1', attempt: 1 });
    expect(observer.reservedKeys()).toEqual([{ arm: 'control', call_id: 'c1', attempt: 1 }]);
  });
  it('结算句柄把预留封在闭包里:结算后账本有 settle 行;重复结算不产生第二行', async () => {
    const env = makeAnswerEnv();
    const shim = createAnswerBudgetShim({
      gate: env.gate,
      arm: 'wiki',
      observer: createCallObserver(),
    });
    const r = await shim.reserve(PREQ('c1'));
    if (r.kind !== 'reserved') throw new Error('denied');
    await r.settle(okText('x'));
    const once = replayAnswerText(env.mem.readText(ANSWER_FILE), QUOTA).state.rows.length;
    await settled(r.settle(okText('x')));
    const twice = replayAnswerText(env.mem.readText(ANSWER_FILE), QUOTA).state.rows.length;
    expect(twice).toBe(once);
    const st = replayAnswerText(env.mem.readText(ANSWER_FILE), QUOTA).state;
    expect([...st.res.values()].every((x) => x.settle !== undefined)).toBe(true);
  });
  it('闸层 run 单次评测额度对管线报 build;其它层原样;被拒不记 reserved', async () => {
    const over = makeAnswerEnv({ evalMax: 1 });
    const obs = createCallObserver();
    const shim = createAnswerBudgetShim({ gate: over.gate, arm: 'wiki', observer: obs });
    const r = await shim.reserve(PREQ('c1'));
    expect(r.kind).toBe('denied');
    expect(r).toEqual({ kind: 'denied', layer: 'build' });
    expect(obs.reservedKeys()).toEqual([]);
    const call = makeAnswerEnv({ budget: { call_max_tokens: 5, daily_max_tokens: 1_000_000 } });
    const s2 = createAnswerBudgetShim({
      gate: call.gate,
      arm: 'wiki',
      observer: createCallObserver(),
    });
    const d = await s2.reserve(PREQ('c1'));
    expect(d).toEqual({ kind: 'denied', layer: 'call' });
  });
});

describe('观测器与逐项对账', () => {
  it('observation 按臂汇总 initiated / reserved', () => {
    const o = createCallObserver();
    o.initiated('wiki', 'a');
    o.initiated('wiki', 'b');
    o.initiated('control', 'c');
    o.reserved('wiki', 'a', 1);
    expect(o.observation()).toEqual({
      wiki: { initiated: 2, reserved: 1 },
      control: { initiated: 1, reserved: 0 },
    });
  });
  it('重试:同一调用的第 2 次预留补记一次发起 同模型证明仍为 ok;没有发起记录的预留不补 仍按 coverage 失败', async () => {
    const env = makeAnswerEnv();
    const run = async (missingInit: boolean) => {
      const o = createCallObserver();
      for (const arm of ['wiki', 'control'] as const) {
        if (!(missingInit && arm === 'wiki')) o.initiated(arm, `${arm}-1`);
        else o.initiated(arm, 'other-call');
        const shim = createAnswerBudgetShim({ gate: env.gate, arm, observer: o });
        for (const n of arm === 'wiki' ? [1, 2] : [1])
          expect((await shim.reserve(PREQ(`${arm}-1`, n))).kind).toBe('reserved');
      }
      const st = replayAnswerText(env.mem.readText(ANSWER_FILE), QUOTA).state;
      return settled(
        Promise.resolve().then(() =>
          proveSameModel(st, {
            run_id: 'run-1',
            expected_ident_sha256: IDENT_SHA,
            observed: o.observation(),
          }),
        ),
      );
    };
    const good = await run(false);
    expect(good.ok).toBe(true);
    if (good.ok)
      expect(good.value).toEqual({ identity_proof: 'ok', rows: { wiki: 2, control: 1 } });
    const bad = await run(true);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.detail).toEqual({ reason: 'model', part: 'coverage' });
  });
  it('reservedKeys 返回副本:改返回值不影响观测器', () => {
    const o = createCallObserver();
    o.reserved('wiki', 'a', 1);
    const k = o.reservedKeys() as unknown as Array<{ call_id: string }>;
    (k[0] as { call_id: string }).call_id = 'zzz';
    expect(o.reservedKeys()[0]?.call_id).toBe('a');
  });
  it('对账:账本行与观测键逐项一致 -> 通过;别的 run 的行不计入', () => {
    const o = createCallObserver();
    o.initiated('wiki', 'a');
    o.initiated('control', 'b');
    o.reserved('wiki', 'a', 1);
    o.reserved('control', 'b', 1);
    const mine = [rowOf('wiki', 'a'), rowOf('control', 'b')];
    expect(() => reconcileObservations(mine, 'run-1', o)).not.toThrow();
    const mixed = [...mine, rowOf('wiki', 'zzz', 1, 'run-other')];
    expect(() => reconcileObservations(mixed, 'run-1', o)).not.toThrow();
  });
  it('对账负例:缺行 / 多行 / 重复行 / 一缺一多笔数相等 / 跨 run -> E_EVAL_ARMS coverage', () => {
    const mk = () => {
      const o = createCallObserver();
      o.initiated('wiki', 'a');
      o.initiated('control', 'b');
      o.reserved('wiki', 'a', 1);
      o.reserved('control', 'b', 1);
      return o;
    };
    const bad: Array<ReturnType<typeof rowOf>[]> = [
      [rowOf('wiki', 'a')],
      [rowOf('wiki', 'a'), rowOf('control', 'b'), rowOf('control', 'x')],
      [rowOf('wiki', 'a'), rowOf('wiki', 'a'), rowOf('control', 'b')],
      [rowOf('wiki', 'a'), rowOf('control', 'x')],
      [rowOf('wiki', 'a'), rowOf('control', 'b', 2)],
      [rowOf('wiki', 'a'), rowOf('control', 'b', 1, 'run-other')],
      [rowOf('control', 'a'), rowOf('wiki', 'b')],
    ];
    for (const [i, rows] of bad.entries()) {
      let code: unknown;
      let detail: unknown;
      try {
        reconcileObservations(rows, 'run-1', mk());
      } catch (e) {
        code = (e as { code?: unknown }).code;
        detail = (e as { detail?: unknown }).detail;
      }
      expect(code, `case ${i}`).toBe('E_EVAL_ARMS');
      expect(detail, `case ${i}`).toEqual({ reason: 'model', part: 'coverage' });
    }
  });
  it('孤立预留:从未发起的调用有一笔预留 而别的调用发起后没走到预留 总数相抵也按 coverage 拒', () => {
    const o = createCallObserver();
    o.initiated('wiki', 'a');
    o.initiated('wiki', 'b');
    o.reserved('wiki', 'c', 1);
    const obs = o.observation().wiki;
    expect(obs.reserved).toBeLessThanOrEqual(obs.initiated);
    let detail: unknown;
    try {
      reconcileObservations([rowOf('wiki', 'c')], 'run-1', o);
    } catch (e) {
      detail = (e as { detail?: unknown }).detail;
    }
    expect(detail).toEqual({ reason: 'model', part: 'coverage' });
    // 同一调用 id 由另一臂发起也不算
    const x = createCallObserver();
    x.initiated('control', 'c');
    x.reserved('wiki', 'c', 1);
    expect(() => reconcileObservations([rowOf('wiki', 'c')], 'run-1', x)).toThrow('E_EVAL_ARMS');
  });
  it('观测里同一键记两次 重复预留而账本只有一行 -> 失败', () => {
    const o = createCallObserver();
    o.initiated('wiki', 'a');
    o.reserved('wiki', 'a', 1);
    o.reserved('wiki', 'a', 1);
    expect(() => reconcileObservations([rowOf('wiki', 'a')], 'run-1', o)).toThrow('E_EVAL_ARMS');
  });
});

describe('同模型证明与观测', () => {
  it('某臂零发起 -> E_EVAL_ARMS no_calls,不能空真;两臂都有行且身份一致 -> ok', async () => {
    const env = makeAnswerEnv();
    const observer = createCallObserver();
    for (const arm of ['wiki', 'control'] as const) {
      // 调用 id 在一个 run 内唯一(发送端口按「臂-题-轮」造):两臂不得共用
      observer.initiated(arm, `${arm}-1`);
      const r = await createAnswerBudgetShim({ gate: env.gate, arm, observer }).reserve(
        PREQ(`${arm}-1`),
      );
      expect(r.kind).toBe('reserved');
    }
    const st = replayAnswerText(env.mem.readText(ANSWER_FILE), QUOTA).state;
    const proof = proveSameModel(st, {
      run_id: 'run-1',
      expected_ident_sha256: IDENT_SHA,
      observed: observer.observation(),
    });
    expect(proof.identity_proof).toBe('ok');
    const none = createCallObserver();
    const r = await settled(
      Promise.resolve().then(() =>
        proveSameModel(st, {
          run_id: 'run-1',
          expected_ident_sha256: IDENT_SHA,
          observed: none.observation(),
        }),
      ),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.detail).toEqual({ reason: 'model', part: 'no_calls' });
  });
  it('有发起但某臂一行预留都没有 都被首道闸拒了-> identity_proof absent,不是 ok', async () => {
    const env = makeAnswerEnv();
    const observer = createCallObserver();
    observer.initiated('wiki', 'w1');
    observer.initiated('control', 'c1');
    const shim = createAnswerBudgetShim({ gate: env.gate, arm: 'wiki', observer });
    expect((await shim.reserve(PREQ('w1'))).kind).toBe('reserved');
    const st = replayAnswerText(env.mem.readText(ANSWER_FILE), QUOTA).state;
    const proof = proveSameModel(st, {
      run_id: 'run-1',
      expected_ident_sha256: IDENT_SHA,
      observed: observer.observation(),
    });
    expect(proof.identity_proof).toBe('absent');
    expect(proof.rows).toEqual({ wiki: 1, control: 0 });
  });
});
