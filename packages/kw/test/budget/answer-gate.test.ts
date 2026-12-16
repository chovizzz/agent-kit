import { describe, expect, it } from 'vitest';
import { createAnswerGate } from '../../src/budget/answer-gate.js';
import type { AnswerReservation } from '../../src/budget/answer-gate.js';
import { createMemoryAnswerLedger, replayAnswerText } from '../../src/budget/answer-ledger.js';
import { identSha256 } from '../../src/budget/answer-row.js';
import type { LedgerPort } from '../../src/budget/types.js';
import { KwError } from '../../src/ports/errors.js';
import { DATA, BUDGET, ManualClock } from '../helpers/budget-env.js';
import {
  ANSWER_DIR,
  ANSWER_FILE,
  IDENT,
  IDENT_SHA,
  MAIN_FILE,
  QUOTA,
  REQ,
  makeAnswerEnv,
} from '../helpers/answer-env.js';
import { settled } from '../helpers/settled.js';

/**
 * KW5 S5.3b-3a:答题额度闸——独立答题账本 + 与主账本合并核算 `daily_max_tokens`(CONTRACT §19.16 续)。
 * 锁序(主 -> 答)、崩溃恢复、幂等、身份取自闸。全部合成数据;无网络。
 * 注意:这里证明的是「答题侧」的执法;主账本写者读答题合计属 S5.2c(契约已写明),不在本文件声称。
 */
const CAPS = { call_max_tokens: 1000, build_max_tokens: 5000, daily_max_tokens: 3000 };
const MAIN_LOCK = `${DATA}/ledger/ledger.lock`;
const ANSWER_LOCK = `${ANSWER_DIR}/${QUOTA}.lock`;

const stateOf = (mem: { readText(p: string): string }) =>
  replayAnswerText(mem.readText(ANSWER_FILE), QUOTA).state;
const kindsOf = (mem: { readText(p: string): string }): string[] =>
  stateOf(mem).rows.map((r) => r.t);
const must = (r: AnswerReservation | { kind: 'denied'; layer: string }): AnswerReservation => {
  expect(r.kind).toBe('reserved');
  return r as AnswerReservation;
};
/** 把主账本当日额度推高:`n` 个各 1000 的未结算预留(全额计入)。 */
async function loadMain(env: ReturnType<typeof makeAnswerEnv>, n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    const r = await env.mainGate.reserve({
      build_id: 'b1',
      call_id: `m${i}`,
      attempt: 1,
      purpose: 'extract',
      input_upper: 900,
      output_cap: 100,
    });
    expect(r.kind).toBe('reserved');
  }
}

describe('基本预留:身份与桶取自闸,请求里的同名字段无效', () => {
  it('首次预留写 a_open + a_reserve;桶 eval_answer;身份摘要 = 闸的 ident;账本里没有 eval_judge', async () => {
    const env = makeAnswerEnv({ budget: CAPS });
    const r = must(await env.gate.reserve(REQ('c1', 100)));
    expect(r).toMatchObject({
      tokens: 100,
      arm: 'wiki',
      ident_sha256: IDENT_SHA,
      day: '2026-06-01',
    });
    expect(kindsOf(env.mem)).toEqual(['a_open', 'a_reserve']);
    const row = stateOf(env.mem).rows[1];
    expect(row).toMatchObject({ t: 'a_reserve', bucket: 'eval_answer', ident_sha256: IDENT_SHA });
    expect(env.mem.readText(ANSWER_FILE)).not.toContain('eval_judge');
  });

  it('臂自报无效(M-S53B3-LEDGER-IDENT-FROM-GATE):请求里夹带 ident_sha256 / bucket,落账的仍是闸的值', async () => {
    const env = makeAnswerEnv({ budget: CAPS });
    const forged = { ...REQ('c1'), ident_sha256: 'f'.repeat(64), bucket: 'eval_judge' };
    must(await env.gate.reserve(forged as never));
    expect(kindsOf(env.mem)).toEqual(['a_open', 'a_reserve']);
    const row = stateOf(env.mem).rows[1];
    expect(row).toMatchObject({ bucket: 'eval_answer', ident_sha256: IDENT_SHA });
  });

  it('请求形状在入口校验(E_INTERNAL,零落账):空 id / 非法臂 / attempt 0 / NaN、负数、小数、无穷', async () => {
    const env = makeAnswerEnv({ budget: CAPS });
    const bad: Array<Record<string, unknown>> = [
      { run_id: '' },
      { call_id: '' },
      // 标识形状(M-S53B3-ID-SHAPE):NUL / `|` / 控制字符 / 超长
      { run_id: 'a\0b' },
      { call_id: 'a|b' },
      { call_id: 'a\tb' },
      { call_id: 'x'.repeat(257) },
      { arm: 'judge' },
      { attempt: 0 },
      { input_upper: Number.NaN },
      { input_upper: -1 },
      { input_upper: 1.5 },
      { output_cap: Number.POSITIVE_INFINITY },
      { output_cap: '10' },
    ];
    for (const [i, b] of bad.entries()) {
      const r = await settled(env.gate.reserve({ ...REQ('c1'), ...b } as never));
      expect(r, `bad[${i}]`).toMatchObject({ ok: false, code: 'E_INTERNAL' });
    }
    expect(env.mem.exists(ANSWER_FILE)).toBe(false);
  });

  it('装配错误在构造时拒:eval 额度非正 / 身份形状错', () => {
    const env = makeAnswerEnv();
    const mk = (o: { evalMaxTokens?: number; ident?: unknown }) => () =>
      createAnswerGate({
        main: env.main,
        answer: env.answer,
        clock: env.clock,
        budget: BUDGET,
        evalMaxTokens: o.evalMaxTokens ?? 100,
        ident: (o.ident ?? IDENT) as never,
        timeoutMs: 1000,
      });
    for (const f of [
      mk({ evalMaxTokens: 0 }),
      mk({ evalMaxTokens: Number.NaN }),
      mk({ ident: {} }),
    ]) {
      let code: string | undefined;
      try {
        f();
      } catch (e) {
        code = (e as KwError).code;
      }
      expect(code).toBe('E_INTERNAL');
    }
  });
});

describe('合并核算:daily_max_tokens = 主账本当日 + 答题账本当日 + 本笔(M-S53B3-ANSWER-COMBINED-DAILY)', () => {
  it('主 2000 + 答 800 = 2800 放行;再来 300 -> 3100 > 3000 拒(只算答题 1100 或只算主 2300 都会放行)', async () => {
    const env = makeAnswerEnv({ budget: CAPS });
    await loadMain(env, 2);
    must(await env.gate.reserve(REQ('c1', 800)));
    const denied = await env.gate.reserve(REQ('c2', 300));
    expect(denied).toEqual({ kind: 'denied', layer: 'daily' });
    const st = stateOf(env.mem);
    expect(st.rows.map((r) => r.t)).toEqual(['a_open', 'a_reserve', 'a_deny']);
    expect(st.rows[2]).toMatchObject({ t: 'a_deny', layer: 'daily', arm: 'wiki', run_id: 'run-1' });
    const u = await env.gate.usage('run-1');
    expect(u).toMatchObject({
      day_charged_main: 2000,
      day_charged_answer: 800,
      day_charged_combined: 2800,
      run_charged: 800,
      daily_max: 3000,
    });
  });

  it('恰好等于上限放行(2900 + 100 = 3000),多 1 个 token 拒;拒绝不占额度', async () => {
    const env = makeAnswerEnv({ budget: CAPS });
    await loadMain(env, 2);
    must(await env.gate.reserve(REQ('c1', 900)));
    expect(await env.gate.reserve(REQ('c2', 101))).toEqual({ kind: 'denied', layer: 'daily' });
    must(await env.gate.reserve(REQ('c3', 100)));
    expect((await env.gate.usage('run-1')).day_charged_combined).toBe(3000);
  });

  it('结算释放余额:答题预留按实际用量结算后,合计下降,新的预留得以放行', async () => {
    const env = makeAnswerEnv({ budget: CAPS });
    await loadMain(env, 2);
    const r = must(await env.gate.reserve(REQ('c1', 800)));
    expect(await env.gate.reserve(REQ('c2', 300))).toEqual({ kind: 'denied', layer: 'daily' });
    await env.gate.settle(r, {
      kind: 'ok',
      text: '{}',
      usage: { kind: 'exact', input_tokens: 60, output_tokens: 40 },
    });
    must(await env.gate.reserve(REQ('c2', 300))); // 2000 + 100 + 300
    expect((await env.gate.usage('run-1')).day_charged_answer).toBe(400);
  });

  it('主账本崩溃遗留 / 未结算的预留同样全额计入(两本口径一致)', async () => {
    const env = makeAnswerEnv({ budget: CAPS });
    await loadMain(env, 3); // 3000,从不结算
    expect(await env.gate.reserve(REQ('c1', 10))).toEqual({ kind: 'denied', layer: 'daily' });
  });

  it('另一日不互相占用:前一日的主 / 答额度不计入新的一天', async () => {
    const env = makeAnswerEnv({ budget: CAPS });
    await loadMain(env, 3);
    env.clock.set('2026-06-02T08:00:00.000Z');
    const r = must(await env.gate.reserve(REQ('c1', 900)));
    expect(r.day).toBe('2026-06-02');
  });
});

describe('单笔与评测运行上限', () => {
  it('call_max_tokens:1001 拒(layer call),1000 放行', async () => {
    const env = makeAnswerEnv({ budget: CAPS });
    expect(await env.gate.reserve(REQ('c1', 1001))).toEqual({ kind: 'denied', layer: 'call' });
    must(await env.gate.reserve(REQ('c2', 1000)));
  });
  it('eval_max_tokens 按 run 计:本 run 耗尽后拒(layer run),别的 run 不受影响;拒绝落 a_deny', async () => {
    const env = makeAnswerEnv({ budget: CAPS, evalMax: 250 });
    must(await env.gate.reserve(REQ('c1', 100)));
    must(await env.gate.reserve(REQ('c2', 100, 'control')));
    expect(await env.gate.reserve(REQ('c3', 100))).toEqual({ kind: 'denied', layer: 'run' });
    must(await env.gate.reserve({ ...REQ('c3', 100), run_id: 'run-2' }));
    const denies = stateOf(env.mem).rows.filter((r) => r.t === 'a_deny');
    expect(denies).toHaveLength(1);
    expect(denies[0]).toMatchObject({ layer: 'run', run_id: 'run-1' });
    expect((await env.gate.usage('run-1')).run_charged).toBe(200);
  });
});

describe('锁序(主 -> 答)与「从不写主账本」(M-S53B3-LOCK-ORDER)', () => {
  const lockSeq = (env: ReturnType<typeof makeAnswerEnv>): string[] =>
    env.rec.events
      .filter(
        (e) =>
          (e.op === 'link' || e.op === 'unlink') &&
          (e.path === MAIN_LOCK || e.path === ANSWER_LOCK),
      )
      .map((e) => `${e.op}:${e.path === MAIN_LOCK ? 'main' : 'answer'}`);

  it('reserve:先取主账本锁、再取答题账本锁,按相反顺序释放;settle 只取答题账本锁', async () => {
    const env = makeAnswerEnv({ budget: CAPS });
    env.rec.clear();
    const r = must(await env.gate.reserve(REQ('c1', 100)));
    expect(lockSeq(env)).toEqual(['link:main', 'link:answer', 'unlink:answer', 'unlink:main']);
    env.rec.clear();
    await env.gate.settle(r, { kind: 'aborted' });
    expect(lockSeq(env)).toEqual(['link:answer', 'unlink:answer']);
  });

  it('主账本只读:预留 / 拒绝 / 结算后主账本文件字节不变;主账本不存在时也不被创建', async () => {
    const env = makeAnswerEnv({ budget: CAPS });
    const r = must(await env.gate.reserve(REQ('c1', 100)));
    await env.gate.settle(r, { kind: 'aborted' });
    expect(await env.gate.reserve(REQ('c2', 1001))).toEqual({ kind: 'denied', layer: 'call' });
    expect(env.mem.exists(MAIN_FILE)).toBe(false);
    expect(env.rec.touching(MAIN_FILE).filter((e) => e.op !== 'lstat')).toEqual([]);
    await loadMain(env, 1);
    const before = env.mem.readText(MAIN_FILE);
    must(await env.gate.reserve(REQ('c3', 100)));
    expect(env.mem.readText(MAIN_FILE)).toBe(before);
  });

  it('互斥:答题预留的临界区内,另一进程的主账本写者被挡到答题预留结束之后', async () => {
    const a = makeAnswerEnv({ budget: CAPS, pid: 100 });
    const b = makeAnswerEnv({ budget: CAPS, pid: 200, mem: a.mem, clock: a.clock });
    const timeline: string[] = [];
    let started = false;
    let bRun: Promise<unknown> = Promise.resolve();
    let bTried = (): void => undefined;
    const bContended = new Promise<void>((ok) => (bTried = ok));
    b.rec.setHook(async (ev) => {
      timeline.push(`B:${ev.phase}:${ev.op}:${ev.path}`);
      if (ev.phase === 'before' && ev.op === 'link' && ev.path === MAIN_LOCK) bTried();
    });
    a.rec.setHook(async (ev) => {
      timeline.push(`A:${ev.phase}:${ev.op}:${ev.path}`);
      // 答题预留已持有两把锁:此刻启动主账本写者
      if (!started && ev.phase === 'after' && ev.op === 'link' && ev.path === ANSWER_LOCK) {
        started = true;
        bRun = b.mainGate.reserve({
          build_id: 'b2',
          call_id: 'm1',
          attempt: 1,
          purpose: 'extract',
          input_upper: 90,
          output_cap: 10,
        });
        await Promise.race([bContended, bRun.catch(() => undefined)]); // B 提前结束也不挂死;A 仍持锁时 B 已真的来抢主锁(不是碰巧晚到)
      }
    });
    must(await a.gate.reserve(REQ('c1', 100)));
    expect(((await bRun) as { kind: string }).kind).toBe('reserved');
    const aRelease = timeline.indexOf(`A:after:unlink:${MAIN_LOCK}`);
    const bAcquire = timeline.indexOf(`B:after:link:${MAIN_LOCK}`);
    expect(aRelease).toBeGreaterThan(-1);
    const bFirstTry = timeline.indexOf(`B:before:link:${MAIN_LOCK}`);
    expect(bFirstTry).toBeGreaterThan(-1);
    expect(bFirstTry).toBeLessThan(aRelease);
    expect(bAcquire).toBeGreaterThan(aRelease);
  });
});

describe('崩溃恢复与幂等', () => {
  it('崩溃遗留的未结算预留:重启后按全额计入;同键重放不追加行、返回已作废的凭证(不能再派发一次)', async () => {
    const e1 = makeAnswerEnv({ budget: CAPS });
    const first = must(await e1.gate.reserve(REQ('c1', 800)));
    expect(
      e1.gate.claimVoucher(first.voucher, { call_id: 'c1', input_upper: 790, output_cap: 10 }),
    ).toBe('ok');
    // 「崩溃」:丢掉 e1,全新进程(新闸 / 新 voucher 签发者)读同一份文件
    const e2 = makeAnswerEnv({ budget: CAPS, mem: e1.mem, clock: e1.clock, pid: 300 });
    expect((await e2.gate.usage('run-1')).day_charged_answer).toBe(800);
    const rows = kindsOf(e1.mem).length;
    const again = must(await e2.gate.reserve(REQ('c1', 800)));
    expect(kindsOf(e1.mem)).toHaveLength(rows);
    expect(again.tokens).toBe(800);
    expect(
      e2.gate.claimVoucher(again.voucher, { call_id: 'c1', input_upper: 790, output_cap: 10 }),
    ).toBe('reused');
    expect(e2.gate.bypassCount()).toBe(1);
  });

  it('同一预留重复请求(同进程):幂等,只有一行;内容不一致 -> E_LEDGER_CONFLICT{reserve_differs}', async () => {
    const env = makeAnswerEnv({ budget: CAPS });
    must(await env.gate.reserve(REQ('c1', 100)));
    const same = must(await env.gate.reserve(REQ('c1', 100)));
    expect(same.tokens).toBe(100);
    expect(kindsOf(env.mem)).toEqual(['a_open', 'a_reserve']);
    for (const o of [REQ('c1', 200), REQ('c1', 100, 'control')]) {
      const r = await settled(env.gate.reserve(o));
      expect(r).toMatchObject({
        ok: false,
        code: 'E_LEDGER_CONFLICT',
        detail: { reason: 'reserve_differs' },
      });
    }
    expect(kindsOf(env.mem)).toEqual(['a_open', 'a_reserve']);
  });

  it('写到一半崩溃(撕裂尾部):新进程进锁时修复;已落账的预留仍全额计入', async () => {
    const e1 = makeAnswerEnv({ budget: CAPS });
    must(await e1.gate.reserve(REQ('c1', 800)));
    e1.mem.overwrite(ANSWER_FILE, e1.mem.readText(ANSWER_FILE) + '{"t":"a_settle","run_id":"run');
    const e2 = makeAnswerEnv({ budget: CAPS, mem: e1.mem, clock: e1.clock, pid: 300 });
    expect((await e2.gate.usage('run-1')).day_charged_answer).toBe(800);
    expect(e1.mem.list(ANSWER_DIR).some((n) => n.includes('.torn-'))).toBe(true);
    expect(kindsOf(e1.mem)).toEqual(['a_open', 'a_reserve']);
  });

  it('重放幂等:任何次数的只读重放不改文件字节、不改状态摘要', async () => {
    const env = makeAnswerEnv({ budget: CAPS });
    const r = must(await env.gate.reserve(REQ('c1', 100)));
    await env.gate.settle(r, { kind: 'usage_unknown', cause: 'x' });
    const before = env.mem.readText(ANSWER_FILE);
    const h1 = stateOf(env.mem).lastHash;
    await env.gate.usage('run-1');
    await env.gate.usage('run-1');
    expect(env.mem.readText(ANSWER_FILE)).toBe(before);
    expect(stateOf(env.mem).lastHash).toBe(h1);
  });

  it('时钟回拨不重置日额度:day = max(本地日, 两本账本末次预留日)', async () => {
    const env = makeAnswerEnv({ budget: { ...CAPS, daily_max_tokens: 2500 } });
    must(await env.gate.reserve(REQ('c0', 800)));
    env.clock.set('2026-06-02T08:00:00.000Z');
    must(await env.gate.reserve(REQ('c1', 1000)));
    must(await env.gate.reserve(REQ('c2', 1000)));
    env.clock.set('2026-06-01T09:00:00.000Z'); // 回拨到前一天(那天只用了 800)
    const r = await env.gate.reserve(REQ('c3', 600));
    expect(r).toEqual({ kind: 'denied', layer: 'daily' });
    expect((await env.gate.usage('run-1')).day).toBe('2026-06-02');
  });

  it('主账本的末次预留日更晚时同样不回退(两本取大)', async () => {
    const env = makeAnswerEnv({ budget: CAPS });
    env.clock.set('2026-06-02T08:00:00.000Z');
    await loadMain(env, 1);
    env.clock.set('2026-06-01T08:00:00.000Z');
    expect(must(await env.gate.reserve(REQ('c1', 100))).day).toBe('2026-06-02');
  });
});

describe('结算', () => {
  const OK = (i: number, o: number) =>
    ({
      kind: 'ok',
      text: '{}',
      usage: { kind: 'exact', input_tokens: i, output_tokens: o },
    }) as const;
  it('exact / unknown / aborted / overrun 四种结算额与原因', async () => {
    const env = makeAnswerEnv({ budget: CAPS });
    const mk = async (c: string) => must(await env.gate.reserve(REQ(c, 100)));
    const a = await mk('s1');
    const b = await mk('s2');
    const c = await mk('s3');
    const d = await mk('s4');
    await env.gate.settle(a, OK(30, 20));
    await env.gate.settle(b, { kind: 'usage_unknown', cause: 'x' });
    await env.gate.settle(c, { kind: 'aborted' });
    await env.gate.settle(d, OK(80, 60));
    const settles = stateOf(env.mem).rows.filter((r) => r.t === 'a_settle');
    expect(settles.map((r) => (r.t === 'a_settle' ? [r.charged, r.reason] : null))).toEqual([
      [50, 'exact'],
      [100, 'unknown_full'],
      [100, 'timeout_full'],
      [140, 'overrun'],
    ]);
    expect((await env.gate.usage('run-1')).run_charged).toBe(390);
  });
  it('重复结算:同结局幂等(不加行),不同结局 -> settle_differs;无预留的结算 -> settle_without_reserve', async () => {
    const env = makeAnswerEnv({ budget: CAPS });
    const r = must(await env.gate.reserve(REQ('c1', 100)));
    await env.gate.settle(r, OK(30, 20));
    const n = kindsOf(env.mem).length;
    await env.gate.settle(r, OK(30, 20));
    expect(kindsOf(env.mem)).toHaveLength(n);
    expect(await settled(env.gate.settle(r, OK(10, 10)))).toMatchObject({
      ok: false,
      code: 'E_LEDGER_CONFLICT',
      detail: { reason: 'settle_differs' },
    });
    const ghost = { ...r, call_id: 'ghost' };
    expect(await settled(env.gate.settle(ghost, OK(1, 1)))).toMatchObject({
      ok: false,
      code: 'E_LEDGER_CONFLICT',
      detail: { reason: 'settle_without_reserve' },
    });
  });
  it('结算后凭证作废:再认领 -> reused', async () => {
    const env = makeAnswerEnv({ budget: CAPS });
    const r = must(await env.gate.reserve(REQ('c1', 100)));
    await env.gate.settle(r, OK(1, 1));
    expect(
      env.gate.claimVoucher(r.voucher, { call_id: 'c1', input_upper: 90, output_cap: 10 }),
    ).toBe('reused');
  });
});

describe('身份单一与读不到可信合计就不放行', () => {
  it('同一份答题账本里换了调用身份(换模型 / 端点却沿用同一额度文件)-> ident_mismatch,不追加', async () => {
    const e1 = makeAnswerEnv({ budget: CAPS });
    must(await e1.gate.reserve(REQ('c1', 100)));
    const other = { ...IDENT, model: 'another-model' };
    expect(identSha256(other)).not.toBe(IDENT_SHA);
    const e2 = makeAnswerEnv({
      budget: CAPS,
      mem: e1.mem,
      clock: e1.clock,
      ident: other,
      pid: 300,
    });
    const r = await settled(e2.gate.reserve(REQ('c2', 100)));
    expect(r).toMatchObject({
      ok: false,
      code: 'E_LEDGER_CONFLICT',
      detail: { reason: 'ident_mismatch' },
    });
    expect(kindsOf(e1.mem)).toEqual(['a_open', 'a_reserve']);
  });
  it('身份检查先于幂等查找:匹配行身份正确、另一行身份不同 -> 同键请求也是 ident_mismatch(不是静默成功)', async () => {
    const env = makeAnswerEnv({ budget: CAPS });
    must(await env.gate.reserve(REQ('c1', 100)));
    // 账本里混入另一身份的预留(装配错误的遗留)
    await env.answer.withLock((tx) =>
      tx.append({
        t: 'a_reserve',
        run_id: 'run-1',
        arm: 'wiki',
        call_id: 'foreign',
        attempt: 1,
        bucket: 'eval_answer',
        ident_sha256: identSha256({ ...IDENT, model: 'another-model' }),
        tokens: 100,
        input_upper: 90,
        output_cap: 10,
        day: '2026-06-01',
        deadline: '2026-06-01T08:02:00.000Z',
      }),
    );
    expect(await settled(env.gate.reserve(REQ('c1', 100)))).toMatchObject({
      ok: false,
      code: 'E_LEDGER_CONFLICT',
      detail: { reason: 'ident_mismatch' },
    });
  });
  it('主账本忙 -> denied{ledger}(fail-closed,不写);主账本损坏 -> 上抛,不放行', async () => {
    const clock = new ManualClock();
    const answer = createMemoryAnswerLedger(clock, QUOTA);
    const busy: LedgerPort = {
      withLock: async () => {
        throw new KwError('E_LEDGER_BUSY');
      },
    };
    const mk = (main: LedgerPort) =>
      createAnswerGate({
        main,
        answer,
        clock,
        budget: BUDGET,
        evalMaxTokens: 5000,
        ident: IDENT,
        timeoutMs: 1000,
      });
    expect(await settled(mk(busy).reserve(REQ('c1')))).toEqual({
      ok: true,
      value: { kind: 'denied', layer: 'ledger' },
    });
    expect(answer.text()).toBe('');
    const broken: LedgerPort = {
      withLock: async () => {
        throw new KwError('E_LEDGER_CORRUPT', { reason: 'chain_broken' });
      },
    };
    expect(await settled(mk(broken).reserve(REQ('c1')))).toMatchObject({
      ok: false,
      code: 'E_LEDGER_CORRUPT',
    });
    expect(answer.text()).toBe('');
  });
  it('真文件:主账本内容被破坏 -> 答题预留拒绝(E_LEDGER_CORRUPT),答题账本不新增行', async () => {
    const env = makeAnswerEnv({ budget: CAPS });
    env.mem.writeFile(MAIN_FILE, 'not a ledger\n', 0o600);
    const r = await settled(env.gate.reserve(REQ('c1', 100)));
    expect(r).toMatchObject({ ok: false, code: 'E_LEDGER_CORRUPT' });
    expect(env.mem.exists(ANSWER_FILE)).toBe(false);
  });
  it('答题账本被破坏(链断)-> 预留与结算都上抛,不当作空账本', async () => {
    const env = makeAnswerEnv({ budget: CAPS });
    const r = must(await env.gate.reserve(REQ('c1', 100)));
    await env.gate.settle(r, { kind: 'aborted' });
    // 改第二行(仍是合法规范行),第三行(结算)的 prev 随之对不上
    env.mem.overwrite(
      ANSWER_FILE,
      env.mem.readText(ANSWER_FILE).replace('"call_id":"c1","day"', '"call_id":"c9","day"'),
    );
    expect(await settled(env.gate.reserve(REQ('c2', 100)))).toMatchObject({
      ok: false,
      code: 'E_LEDGER_CORRUPT',
    });
    expect(await settled(env.gate.settle(r, { kind: 'aborted' }))).toMatchObject({
      ok: false,
      code: 'E_LEDGER_CORRUPT',
    });
  });
});

describe('评审加固:请求快照与凭证退役取自账本', () => {
  const CLAIM = { call_id: 'c1', input_upper: 90, output_cap: 10 };
  const OK1 = {
    kind: 'ok',
    text: '{}',
    usage: { kind: 'exact', input_tokens: 1, output_tokens: 1 },
  } as const;

  it('请求快照(M-S53B3-REQUEST-SNAPSHOT):锁等待期间调用方改动原请求对象,键 / 落账 / 预留 / 凭证仍是校验时的值', async () => {
    const env = makeAnswerEnv({ budget: CAPS });
    const req = REQ('c1', 100);
    const gate = createAnswerGate({
      main: env.main,
      answer: {
        withLock: (fn) =>
          env.answer.withLock((tx) => {
            // 进入答题锁时,调用方(模拟另一个异步任务)改动了原请求
            req.call_id = 'evil';
            req.arm = 'control';
            req.input_upper = 1;
            return fn(tx);
          }),
      },
      clock: env.clock,
      budget: { ...BUDGET, ...CAPS },
      evalMaxTokens: 5000,
      ident: IDENT,
      timeoutMs: 120_000,
    });
    const res = must(await gate.reserve(req));
    expect([res.call_id, res.arm, res.input_upper, res.tokens]).toEqual(['c1', 'wiki', 90, 100]);
    const rows = stateOf(env.mem).rows;
    expect(rows.map((r) => r.t)).toEqual(['a_open', 'a_reserve']);
    expect(rows[1]).toMatchObject({ call_id: 'c1', arm: 'wiki', input_upper: 90, tokens: 100 });
    expect(gate.claimVoucher(res.voucher, CLAIM)).toBe('ok');
  });

  it('同进程重复预留、首次认领之前:重复请求拿到可用凭证,凭证仍一次性(认领 ok 一次,之后 reused)', async () => {
    const env = makeAnswerEnv({ budget: CAPS });
    const a = must(await env.gate.reserve(REQ('c1', 100)));
    const b = must(await env.gate.reserve(REQ('c1', 100)));
    expect(kindsOf(env.mem)).toEqual(['a_open', 'a_reserve']);
    expect(env.gate.claimVoucher(a.voucher, CLAIM)).toBe('ok');
    expect(env.gate.claimVoucher(b.voucher, CLAIM)).toBe('reused');
    expect(env.gate.claimVoucher(a.voucher, CLAIM)).toBe('reused');
  });

  it('结算已落盘、随后解锁步骤失败:凭证仍已作废(先退役再落结算)', async () => {
    const env = makeAnswerEnv({ budget: CAPS });
    let failAfter = false;
    const gate = createAnswerGate({
      main: env.main,
      answer: {
        withLock: async (fn) => {
          const v = await env.answer.withLock(fn);
          if (failAfter) throw new Error('injected release failure');
          return v;
        },
      },
      clock: env.clock,
      budget: { ...BUDGET, ...CAPS },
      evalMaxTokens: 5000,
      ident: IDENT,
      timeoutMs: 120_000,
    });
    const r = must(await gate.reserve(REQ('c1', 100)));
    failAfter = true;
    expect(await settled(gate.settle(r, OK1))).toMatchObject({
      ok: false,
      message: 'injected release failure',
    });
    expect(kindsOf(env.mem)).toEqual(['a_open', 'a_reserve', 'a_settle']);
    expect(gate.claimVoucher(r.voucher, CLAIM)).toBe('reused');
  });

  it('结算行已写入、append 随后报错:凭证同样已作废(退役不能排在落账之后)', async () => {
    const env = makeAnswerEnv({ budget: CAPS });
    let failAppend = false;
    const gate = createAnswerGate({
      main: env.main,
      answer: {
        withLock: (fn) =>
          env.answer.withLock((tx) =>
            fn({
              replay: () => tx.replay(),
              append: async (entry) => {
                await tx.append(entry);
                if (failAppend) throw new Error('injected append failure');
              },
            }),
          ),
      },
      clock: env.clock,
      budget: { ...BUDGET, ...CAPS },
      evalMaxTokens: 5000,
      ident: IDENT,
      timeoutMs: 120_000,
    });
    const r = must(await gate.reserve(REQ('c1', 100)));
    failAppend = true;
    expect(await settled(gate.settle(r, OK1))).toMatchObject({
      ok: false,
      message: 'injected append failure',
    });
    expect(kindsOf(env.mem)).toEqual(['a_open', 'a_reserve', 'a_settle']);
    expect(gate.claimVoucher(r.voucher, CLAIM)).toBe('reused');
  });

  it('结算按账本里的预留额退役凭证(M-S53B3-SETTLE-RETIRE-FROM-LEDGER):调用方篡改 res.tokens 也退不掉别的凭证、也不漏退', async () => {
    const env = makeAnswerEnv({ budget: CAPS });
    const r = must(await env.gate.reserve(REQ('c1', 100)));
    await env.gate.settle({ ...r, tokens: 1 }, OK1);
    expect(env.gate.claimVoucher(r.voucher, CLAIM)).toBe('reused');
    // 账本里的结算额与预留一致,不受篡改影响
    expect(stateOf(env.mem).rows.map((x) => x.t)).toEqual(['a_open', 'a_reserve', 'a_settle']);
  });
});
