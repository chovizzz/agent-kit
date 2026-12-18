import { afterEach, describe, expect, it, vi } from 'vitest';
import { aggregateAttempts } from '../../src/registry/aggregate.js';
import {
  assertAttemptCurrent,
  recordResult,
  recordScan,
  registerAttemptStart,
} from '../../src/registry/attempt.js';
import { digestOf, renderStart } from '../../src/registry/records.js';
import {
  AT,
  depsOf,
  evalOk,
  expectReg,
  h64,
  leakHit,
  leakPass,
  outcome,
  QUERY,
  REG,
  runAttempt,
  startInput,
  world,
} from './env.js';

/** KW5 S5.2b-3(CONTRACT §19.23):start 先于发送、写一次、能力不可伪造、result / scan 的写入口径。 */
afterEach(() => vi.useRealTimers());

const RUN = 'run-a1';
const START = `${REG}/${RUN}/start.json`;
const thrown = (f: () => void): { code?: string; reason?: string } | null => {
  try {
    f();
    return null;
  } catch (e) {
    const x = e as { code?: string; detail?: { reason?: string } };
    return { code: x.code, reason: x.detail?.reason };
  }
};

describe('registerAttemptStart', () => {
  it('成功:start.json 已落盘且已持久化(断电重启仍在);0600;目录 0700;写序固定', async () => {
    const fs = world();
    const cap = await registerAttemptStart(depsOf(fs), startInput(RUN));
    expect(cap.run_id).toBe(RUN);
    expect(cap.kind).toBe('eval');
    // 断电重启后 start.json 仍在、字节相同(临时名的删除不要求持久化)
    expect(fs.crash().bytes(START).equals(fs.bytes(START))).toBe(true);
    expect(fs.modeOf(START) & 0o777).toBe(0o600);
    expect(fs.modeOf(`${REG}/${RUN}`) & 0o777).toBe(0o700);
    expect(fs.names(`${REG}/${RUN}`)).toEqual(['start.json']);
    expect(fs.trace.map((t) => t.op)).toEqual([
      'mkdir',
      'fsyncDir',
      'open:create_excl',
      'write',
      'fsync',
      'link',
      'fsyncDir',
      'unlink',
    ]);
    expect(cap.start_sha256).toBe(digestOf(fs.bytes(START)));
  });

  it('start-before-send:对 start 写路径的每个 fs 操作点(失败 / 崩溃各一轮),没拿到能力就零请求;拿到能力时 start 已持久化', async () => {
    const dry = world();
    await registerAttemptStart(depsOf(dry), startInput(RUN));
    const N = dry.n;
    expect(N).toBe(8);
    const results: string[] = [];
    for (const mode of ['fail', 'crash'] as const)
      for (let n = 1; n <= N; n++) {
        const fs = world();
        if (mode === 'fail') fs.failAt = n;
        else fs.crashAt = n;
        const sends = { requests: 0, ledgerRows: 0 };
        const r = await outcome(
          (async () => {
            const cap = await registerAttemptStart(depsOf(fs), startInput(RUN));
            // 首个真请求与账本预留只在拿到能力之后
            sends.requests++;
            sends.ledgerRows++;
            return cap;
          })(),
        );
        if (r.ok) {
          results.push(`${mode}${n}:ok`);
          expect(sends).toEqual({ requests: 1, ledgerRows: 1 });
          expect(fs.crash().exists(START), `${mode}@${n} 返回能力时 start 必须已持久化`).toBe(true);
        } else {
          results.push(`${mode}${n}:rej`);
          expect(sends, `${mode}@${n}`).toEqual({ requests: 0, ledgerRows: 0 });
          expect(r.code).toBe('E_REGISTRY');
          expect(r.reason).toBe('start_io');
        }
      }
    // 只有最后的 unlink(清理本次临时名)失败不影响结果;其余 7 个点各自拒绝
    expect(results.filter((x) => x.endsWith(':rej')).length).toBe(14);
    expect(results.filter((x) => x.endsWith(':ok')).length).toBe(2);
  });

  it('同 run_id 重复登记:同一份 input -> 幂等重新签发(字节不变);不同 -> run_id_reused,磁盘字节不变、不新建 attempt', async () => {
    const fs = world();
    const d = depsOf(fs);
    const a = await registerAttemptStart(d, startInput(RUN));
    const before = fs.bytes(START);
    const b = await registerAttemptStart(d, startInput(RUN));
    expect(b.start_sha256).toBe(a.start_sha256);
    expect(a).not.toBe(b);
    expect(fs.bytes(START).equals(before)).toBe(true);
    await expectReg(
      registerAttemptStart(d, startInput(RUN, { model: 'model-b' })),
      'run_id_reused',
    );
    expect(fs.bytes(START).equals(before)).toBe(true);
    expect(fs.names(REG)).toEqual([RUN]);
    expect(fs.names(`${REG}/${RUN}`)).toEqual(['start.json']);
  });

  it('started_at 由调用方注入:函数内不取时间(时钟前进后同一份 input 读回字节全等)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const fs = world();
    const d = depsOf(fs);
    const a = await registerAttemptStart(d, startInput(RUN));
    vi.setSystemTime(new Date('2030-06-06T06:06:06.000Z'));
    const b = await registerAttemptStart(d, startInput(RUN));
    expect(b.start_sha256).toBe(a.start_sha256);
    expect(fs.text(START)).toContain(AT);
  });

  it('两个进程抢同一 run_id(不同 input):link 单赢,败者读回不等即拒;磁盘上是胜者的字节', async () => {
    const fs = world();
    const ia = startInput(RUN, { model: 'model-a' });
    const ib = startInput(RUN, { model: 'model-b' });
    const rs = await Promise.allSettled([
      registerAttemptStart(depsOf(fs), ia),
      registerAttemptStart(depsOf(fs), ib),
    ]);
    const ok = rs.filter((r) => r.status === 'fulfilled');
    const bad = rs.filter((r) => r.status === 'rejected');
    expect(ok.length).toBe(1);
    expect(bad.length).toBe(1);
    const win = ok[0] as PromiseFulfilledResult<{ start_sha256: string }>;
    expect(digestOf(fs.bytes(START))).toBe(win.value.start_sha256);
    const reason = ((bad[0] as PromiseRejectedResult).reason as { detail: { reason: string } })
      .detail.reason;
    expect(reason).toBe('run_id_reused');
    // 两个都同一 input 时:都成功,字节唯一
    const fs2 = world();
    const rs2 = await Promise.allSettled([
      registerAttemptStart(depsOf(fs2), ia),
      registerAttemptStart(depsOf(fs2), ia),
    ]);
    expect(rs2.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(fs2.names(`${REG}/${RUN}`)).toEqual(['start.json']);
  });

  it('崩溃留下的临时名不影响重启后的重新登记(同 run_id 可补发);目录项经同步', async () => {
    const fs = world();
    fs.crashAt = 6; // link 之前:临时文件已写全,目标未出现
    await expectReg(registerAttemptStart(depsOf(fs), startInput(RUN)), 'start_io');
    const fs2 = fs.crash();
    expect(fs2.exists(START)).toBe(false);
    const cap = await registerAttemptStart(depsOf(fs2), startInput(RUN));
    expect(fs2.crash().exists(START)).toBe(true);
    expect(cap.run_id).toBe(RUN);
  });

  it.each([['../x'], ['A'], [''], ['a b'], ['x'.repeat(65)]])(
    'run_id 形状不符 %j:input,且零 fs 变更',
    async (rid) => {
      const fs = world();
      await expectReg(registerAttemptStart(depsOf(fs), startInput(rid)), 'input');
      expect(fs.n).toBe(0);
    },
  );

  it('已存在的 run 目录权限过宽 / 是符号链接:拒,不返回能力', async () => {
    const fs = world();
    fs.mkdirp(`${REG}/${RUN}`, 0o755);
    await expectReg(registerAttemptStart(depsOf(fs), startInput(RUN)), 'entry');
    const fs2 = world();
    fs2.symlink(`${REG}/${RUN}`, '/elsewhere');
    await expectReg(registerAttemptStart(depsOf(fs2), startInput(RUN)), 'entry');
    expect(fs2.exists('/elsewhere')).toBe(false);
  });
});

describe('AttemptStarted 能力不可伪造', () => {
  it('签发物通过;结构相同的字面量 / 序列化往返 / 原型派生 / 冻结克隆 / 别的 run / 非对象一律 E_REGISTRY{attempt}', async () => {
    const fs = world();
    const cap = await registerAttemptStart(depsOf(fs), startInput(RUN));
    expect(thrown(() => assertAttemptCurrent(cap, RUN))).toBeNull();
    const forged: unknown[] = [
      { run_id: RUN, kind: 'eval', start_sha256: cap.start_sha256 },
      JSON.parse(JSON.stringify(cap)),
      Object.create(cap),
      Object.freeze({ ...cap }),
      null,
      undefined,
      'run-a1',
      42,
    ];
    for (const f of forged)
      expect(thrown(() => assertAttemptCurrent(f, RUN))).toEqual({
        code: 'E_REGISTRY',
        reason: 'attempt',
      });
    // 跨 run:同一枚真能力问另一个 run
    expect(thrown(() => assertAttemptCurrent(cap, 'run-b2'))).toEqual({
      code: 'E_REGISTRY',
      reason: 'attempt',
    });
    expect(Object.isFrozen(cap)).toBe(true);
  });

  it('result 写入口只收签发物:伪造能力 -> attempt,磁盘零变更', async () => {
    const fs = world();
    const cap = await registerAttemptStart(depsOf(fs), startInput(RUN));
    const n0 = fs.n;
    const forged = { ...cap } as typeof cap;
    await expectReg(recordResult(depsOf(fs), forged, evalOk), 'attempt');
    expect(fs.n).toBe(n0);
  });
});

describe('recordResult / recordScan', () => {
  it('完整三步:聚合出 complete / pass;result 与 scan 各写一次,幂等重放字节不变', async () => {
    const fs = world();
    const d = depsOf(fs);
    const cap = await registerAttemptStart(d, startInput(RUN));
    const r1 = await recordResult(d, cap, evalOk);
    const r2 = await recordResult(d, cap, evalOk);
    expect(r2.result_sha256).toBe(r1.result_sha256);
    const s1 = await recordScan(d, { run_id: RUN, leak_scan: leakPass, at: AT });
    const s2 = await recordScan(d, { run_id: RUN, leak_scan: leakPass, at: AT });
    expect(s1.run_verdict).toBe('pass');
    expect(s2.scan_sha256).toBe(s1.scan_sha256);
    expect(fs.names(`${REG}/${RUN}`)).toEqual(['result.json', 'scan.json', 'start.json']);
    const after = fs.crash();
    for (const n of ['start.json', 'result.json', 'scan.json'])
      expect(after.bytes(`${REG}/${RUN}/${n}`).equals(fs.bytes(`${REG}/${RUN}/${n}`)), n).toBe(
        true,
      );
    const agg = await aggregateAttempts(d, QUERY.eval);
    expect(agg.attempts).toEqual([{ run_id: RUN, state: 'complete', verdict: 'pass' }]);
  });

  it('写一次:不同的 result / scan 再写 -> write_once,磁盘字节不变;封存后不再接受 result', async () => {
    const fs = world();
    const d = depsOf(fs);
    const cap = await runAttempt(d, RUN, 'result');
    const rb = fs.bytes(`${REG}/${RUN}/result.json`);
    await expectReg(recordResult(d, cap, { ...evalOk, tokens_charged: 11 }), 'write_once');
    expect(fs.bytes(`${REG}/${RUN}/result.json`).equals(rb)).toBe(true);
    await recordScan(d, { run_id: RUN, leak_scan: leakPass, at: AT });
    const sb = fs.bytes(`${REG}/${RUN}/scan.json`);
    await expectReg(recordScan(d, { run_id: RUN, leak_scan: leakHit, at: AT }), 'write_once');
    expect(fs.bytes(`${REG}/${RUN}/scan.json`).equals(sb)).toBe(true);
    // 封存后(scan 已在)新 result 不再写
    const fs2 = world();
    const d2 = depsOf(fs2);
    const cap2 = await runAttempt(d2, RUN, 'start');
    await recordScan(d2, { run_id: RUN, leak_scan: leakPass, at: AT });
    await expectReg(recordResult(d2, cap2, evalOk), 'write_once');
    expect(fs2.names(`${REG}/${RUN}`)).toEqual(['scan.json', 'start.json']);
  });

  it('扫描行的 run_verdict 由判定函数派生:命中 -> fail;无终态(崩溃)-> result_sha256 为空且 fail', async () => {
    const fs = world();
    const d = depsOf(fs);
    await runAttempt(d, RUN, 'result');
    expect((await recordScan(d, { run_id: RUN, leak_scan: leakHit, at: AT })).run_verdict).toBe(
      'fail',
    );
    const fs2 = world();
    const d2 = depsOf(fs2);
    await runAttempt(d2, 'run-b2', 'start');
    const s = await recordScan(d2, { run_id: 'run-b2', leak_scan: leakPass, at: AT });
    expect(s.run_verdict).toBe('fail');
    expect(fs2.text(`${REG}/run-b2/scan.json`)).toContain('"result_sha256":null');
  });

  it('start 缺失 / 被换成别的合法 start:chain;扫描摘要自相矛盾:input;不改磁盘', async () => {
    const fs = world();
    const d = depsOf(fs);
    const cap = await runAttempt(d, RUN, 'start');
    // 换成另一份合法 start(started_at 不同):摘要与能力不符
    fs.overwrite(
      START,
      renderStart(startInput(RUN, { started_at: '2027-01-01T00:00:00.000Z' })).bytes,
    );
    await expectReg(recordResult(d, cap, evalOk), 'chain');
    fs.remove(START);
    await expectReg(recordResult(d, cap, evalOk), 'chain');
    await expectReg(recordScan(d, { run_id: RUN, leak_scan: leakPass, at: AT }), 'chain');
    expect(fs.names(`${REG}/${RUN}`)).toEqual([]);
    const fs2 = world();
    const d2 = depsOf(fs2);
    await runAttempt(d2, RUN, 'result');
    await expectReg(
      recordScan(d2, { run_id: RUN, leak_scan: { ...leakPass, seal_id: null }, at: AT }),
      'input',
    );
    await expectReg(recordScan(d2, { run_id: '../x', leak_scan: leakPass, at: AT }), 'input');
  });
});

describe('登记根核验与错误形态', () => {
  it('每个入口先核登记根:核验器拒 -> E_REGISTRY{root},零 fs 变更;核验器抛出的值(含标记)不外传', async () => {
    const fs = world();
    const MARK = `mk${h64('mark').slice(0, 10)}`;
    const verifyRoot = async (): Promise<void> => {
      throw new Error(MARK);
    };
    const d = depsOf(fs, { verifyRoot });
    const ok = depsOf(fs);
    const cap = await registerAttemptStart(ok, startInput('run-z9'));
    const n0 = fs.n;
    const rs = await Promise.all([
      outcome(registerAttemptStart(d, startInput(RUN))),
      outcome(recordResult(d, cap, evalOk)),
      outcome(recordScan(d, { run_id: 'run-z9', leak_scan: leakPass, at: AT })),
      outcome(aggregateAttempts(d, QUERY.eval)),
    ]);
    for (const r of rs) {
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.code).toBe('E_REGISTRY');
        expect(r.reason).toBe('root');
      }
    }
    expect(fs.n).toBe(n0);
    const e = await Promise.allSettled([registerAttemptStart(d, startInput(RUN))]);
    expect(JSON.stringify((e[0] as PromiseRejectedResult).reason)).not.toContain(MARK);
    expect(String((e[0] as PromiseRejectedResult).reason)).not.toContain(MARK);
  });

  it('写盘中途 I/O 失败:收成固定 reason(io),不带路径 / 原消息', async () => {
    const fs = world();
    const d = depsOf(fs);
    const cap = await runAttempt(d, RUN, 'start');
    fs.failAt = fs.n + 3;
    const r = await outcome(recordResult(d, cap, evalOk));
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.code).toBe('E_REGISTRY');
      expect(r.reason).toBe('io');
    }
    expect(fs.names(`${REG}/${RUN}`).filter((n) => n === 'result.json')).toEqual([]);
  });
});
