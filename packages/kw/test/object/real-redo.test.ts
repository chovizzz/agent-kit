/**
 * 真 R2 上「判无结论并限次重做」的离线闸:判定纯函数、故障分类与计数、用内存对象原语跑一条真的一致性用例走完
 * 「故障 -> 重做 -> 通过」,以及接线只在真平台入口。
 */
import { readFileSync } from 'node:fs';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { HttpSendError } from '../../src/object/https-send.js';
import { HttpTimeout } from '../../src/object/s3.js';
import type { HttpSend } from '../../src/object/s3.js';
import { KwError } from '../../src/ports/errors.js';
import { holds } from '../helpers/prop.js';
import { isTransportFault, sendTally } from '../object-real/env.js';
import { BUCKET, TARGET_ID, destinationOf, ownerBucketsOf } from './env.js';
import { describeObjectConformance } from './harness.js';
import { MemObjects } from './mem-store.js';
import { concludeCase, judgeAttempts, sweepJudged, verdictLine, verdictOffenders } from './redo.js';
import type { Judged, Verdict } from './redo.js';

/** 一次尝试的剧本:结果是否相符、期间记到几次故障。 */
type Step = { ok: boolean; faults: number };

/** 按剧本跑;剧本用完还在尝试即记下(`attempts` 会超过剧本长度)。 */
const scripted = (steps: readonly Step[], start = 0) => {
  const state = { faults: start, attempts: 0 };
  return {
    state,
    faults: () => state.faults,
    attempt: async (): Promise<void> => {
      const s = steps[state.attempts++] ?? { ok: true, faults: 0 };
      state.faults += s.faults;
      if (!s.ok) throw new Error(`mismatch ${state.attempts}`);
    },
  };
};
const BAD = { ok: false, faults: 0 };
const FAULTED = { ok: false, faults: 2 };
const OK = { ok: true, faults: 0 };

const summary = (r: Judged) => [r.verdict, r.attempts, r.faults];
const messageOf = (f: () => void): string => {
  try {
    f();
  } catch (e) {
    return (e as Error).message;
  }
  return 'returned';
};

describe('judgeAttempts:无结论需有故障,至多重做一次', () => {
  const cases: Array<[string, Step[], Verdict, number, number]> = [
    ['相符', [OK], 'pass', 1, 0],
    ['相符但有故障', [{ ok: true, faults: 3 }], 'pass', 1, 0],
    ['M-REDO-NEEDS-FAULT:不符且无故障 -> 失败,不重做', [BAD, OK], 'fail', 1, 0],
    ['不符且有故障 -> 重做通过', [FAULTED, OK], 'pass', 2, 2],
    ['M-REDO-AT-MOST-ONCE:两次都有故障 -> 无结论', [FAULTED, FAULTED, OK], 'inconclusive', 2, 4],
    ['重做不符且无故障 -> 失败', [FAULTED, BAD, OK], 'fail', 2, 2],
  ];
  it.each(cases)('%s', async (_, steps, verdict, attempts, faults) => {
    const s = scripted(steps);
    const r = await judgeAttempts(s);
    expect(summary(r)).toEqual([verdict, attempts, faults]);
    expect(s.state.attempts).toBe(attempts);
  });

  it('尝试之前就记到的故障不算本次的', async () => {
    expect(summary(await judgeAttempts(scripted([BAD, OK], 7)))).toEqual(['fail', 1, 0]);
  });

  it('框架时限已到:有故障也不重做', async () => {
    const ac = new AbortController();
    ac.abort(new Error('timed out'));
    const s = scripted([FAULTED, OK]);
    expect(summary(await judgeAttempts({ ...s, signal: ac.signal }))).toEqual(['fail', 1, 2]);
    expect(s.state.attempts).toBe(1);
  });

  it('属性:至多两次尝试,结论唯一且与剧本一致', async () => {
    const step = fc.record({ ok: fc.boolean(), faults: fc.nat({ max: 2 }) });
    await holds(
      fc.asyncProperty(fc.array(step, { minLength: 3, maxLength: 3 }), async (steps) => {
        const s = scripted(steps);
        const r = await judgeAttempts(s);
        const [a, b] = steps as [Step, Step, Step];
        const redo = !a.ok && a.faults > 0;
        const last = redo ? b : a;
        const want: Verdict = last.ok ? 'pass' : redo && b.faults > 0 ? 'inconclusive' : 'fail';
        return r.verdict === want && s.state.attempts === (redo ? 2 : 1) && s.state.attempts <= 2;
      }),
    );
  });
});

describe('concludeCase:日志与上抛', () => {
  const run = (r: Judged) => {
    const lines: string[] = [];
    const message = messageOf(() => concludeCase('CF02', r, (l) => lines.push(l)));
    return { lines, message };
  };
  it('一次通过:不打行', () => {
    expect(run({ verdict: 'pass', attempts: 1, faults: 0 })).toEqual({
      lines: [],
      message: 'returned',
    });
  });
  it('重做通过:一行 CONF-REDO', () => {
    expect(run({ verdict: 'pass', attempts: 2, faults: 2 })).toEqual({
      lines: ['CONF-REDO id=CF02 first=inconclusive faults=2 result=pass'],
      message: 'returned',
    });
  });
  it('M-REDO-INCONCLUSIVE-FAILS:无结论一定上抛(作业非 0),与失败可区分', () => {
    expect(run({ verdict: 'inconclusive', attempts: 2, faults: 4, error: new Error('x') })).toEqual(
      {
        lines: ['CONF-INCONCLUSIVE id=CF02 faults=4'],
        message: 'CONF-INCONCLUSIVE id=CF02 faults=4',
      },
    );
  });
  it('失败:原样上抛最后一次的错误', () => {
    expect(run({ verdict: 'fail', attempts: 1, faults: 0, error: new Error('mismatch') })).toEqual({
      lines: [],
      message: 'mismatch',
    });
    expect(run({ verdict: 'fail', attempts: 2, faults: 1, error: new Error('again') })).toEqual({
      lines: ['CONF-REDO id=CF02 first=inconclusive faults=1 result=fail'],
      message: 'again',
    });
  });
});

describe('结论账本:每个适用 ID 恰有一个结论', () => {
  const map = (o: Record<string, Verdict[]>) => new Map(Object.entries(o));
  it('齐全 -> 无违例;缺、重复、多登记 -> 列出', () => {
    const ids = ['A', 'B', 'C'];
    const ok = map({ A: ['pass'], B: ['fail'], C: ['inconclusive'] });
    expect(verdictOffenders(ids, ok)).toEqual([]);
    expect(verdictLine(ids, ok)).toBe('CONF-VERDICT pass=1 fail=1 inconclusive=1');
    const bad = map({ A: ['pass', 'pass'], C: ['pass'], D: ['pass'] });
    expect(verdictOffenders(ids, bad)).toEqual(['A', 'B', 'D']);
    expect(verdictLine(ids, bad)).toBe('CONF-VERDICT pass=2 fail=1 inconclusive=0');
  });
});

describe('sweepJudged:开跑前清扫按同一口径', () => {
  const run = async (redo: boolean, steps: Step[]) => {
    const s = scripted(steps);
    const lines: string[] = [];
    const out = await sweepJudged({
      redo,
      sweep: s.attempt,
      faults: s.faults,
      log: (l) => lines.push(l),
    }).then(
      () => 'resolved',
      (e: Error) => e.message,
    );
    return { out, attempts: s.state.attempts, lines };
  };
  it('故障后重做通过', async () => {
    expect(await run(true, [FAULTED, OK])).toEqual({
      out: 'resolved',
      attempts: 2,
      lines: ['CONF-REDO id=hook-stale first=inconclusive faults=2 result=pass'],
    });
  });
  it('至多重做一次,仍无结论 -> 上抛并标 hook-stale', async () => {
    expect(await run(true, [FAULTED, FAULTED, OK])).toEqual({
      out: 'mismatch 2',
      attempts: 2,
      lines: ['CONF-INCONCLUSIVE id=hook-stale faults=4'],
    });
  });
  it('无故障不重做', async () => {
    expect(await run(true, [BAD, OK])).toEqual({ out: 'mismatch 1', attempts: 1, lines: [] });
  });
  it('M-REDO-HOOK-OPT-IN:primitives 入口(不带 redo)有故障也只跑一次', async () => {
    expect(await run(false, [FAULTED, OK])).toEqual({ out: 'mismatch 1', attempts: 1, lines: [] });
  });
});

describe('非注入传输故障的分类与计数', () => {
  it('M-OREAL-FAULT-KINDS:只认网络错、超时、5xx', () => {
    for (const o of [
      'err_network',
      'err_timeout',
      'http_500',
      'http_500_InternalError',
      'http_503_-',
    ])
      expect(isTransportFault(o), o).toBe(true);
    for (const o of [
      'http_200',
      'http_403_AccessDenied',
      'http_412_-',
      'http_429_SlowDown',
      'http_other',
      'err_body_too_large',
      'err_guard_or_internal',
      'err_kw',
      'err_other',
    ])
      expect(isTransportFault(o), o).toBe(false);
  });

  const req = { method: 'GET', origin: 'o', path: '/b', headers: {}, body: new Uint8Array(0) };
  const answer =
    (status: number): HttpSend =>
    () =>
      Promise.resolve({ status, headers: {}, body: new Uint8Array(0) });
  const reject =
    (e: Error): HttpSend =>
    () =>
      Promise.reject(e);
  const sends: ReadonlyArray<readonly [HttpSend, number]> = [
    [answer(200), 0],
    [answer(404), 0],
    [answer(500), 1],
    [reject(new HttpSendError('network')), 1],
    [reject(new HttpTimeout()), 1],
    [reject(new HttpSendError('body_too_large')), 0],
    [reject(new KwError('E_INTERNAL', { reason: 'object_real_guard' })), 0],
  ];
  const faultsOf = async (send: HttpSend, injected?: boolean): Promise<number> => {
    const t = sendTally(() => 'CF01');
    await t
      .wrap(
        send,
        'publisher@ver',
        undefined,
        injected,
      )(req as Parameters<HttpSend>[0])
      .catch(() => undefined);
    return t.transportFaults();
  };
  it('发送端计数', async () => {
    for (const [i, [send, want]] of sends.entries())
      expect(await faultsOf(send), `${i}`).toBe(want);
  });
  it('M-OREAL-FAULT-NOT-INJECTED:故意造故障的发送端不计', async () => {
    for (const [send] of sends) expect(await faultsOf(send, true)).toBe(0);
  });
});

/** 真的一致性用例走一遍:第一个用例台建到一半遇「网络故障」,重做拿全新用例台后通过。 */
const demo = { labs: 0, faults: 0, lines: [] as string[] };
describeObjectConformance({
  name: 'object-redo-demo',
  ids: ['CF02'],
  redo: { faults: () => demo.faults, log: (l) => void demo.lines.push(l) },
  async lab() {
    if (++demo.labs === 1) {
      demo.faults++;
      throw new Error('simulated transport failure');
    }
    const objects = new MemObjects();
    return {
      bucket: BUCKET,
      binding: {
        store: objects.store(),
        targetId: TARGET_ID,
        destination: destinationOf(BUCKET),
        ownerBuckets: ownerBucketsOf(BUCKET),
        credentialsPresent: () => true,
      },
      raw: {
        get: (k) => objects.objects.get(k)?.bytes ?? null,
        put: (k, b) => objects.set(k, b),
        del: (k) => void objects.objects.delete(k),
        list: (p) => [...objects.objects.keys()].filter((k) => k.startsWith(p)),
      },
    };
  },
});

describe('接线', () => {
  it('上面那条用例:重做一次后通过,结论唯一', () => {
    expect(demo.labs).toBe(2);
    expect(demo.lines).toEqual([
      'CONF-REDO id=CF02 first=inconclusive faults=1 result=pass',
      'CONF-VERDICT pass=1 fail=0 inconclusive=0',
    ]);
  });
  it('只有真 R2 一致性入口给故障计数;模拟器与 primitives 不给(不重做)', () => {
    const read = (p: string): string => readFileSync(new URL(p, import.meta.url), 'utf8');
    expect(read('../object-real/conformance.test.ts').match(/\bredo: \{/g)).toHaveLength(1);
    for (const p of [
      './conformance.object-fake.test.ts',
      '../net/object-emulated.test.ts',
      '../object-real/primitives.test.ts',
      '../publish/conformance.local.test.ts',
      '../publish/conformance.remote-mem.test.ts',
      '../publish/conformance.ssh-loopback.test.ts',
      '../sshd/conformance.ssh-sshd.test.ts',
    ])
      expect(read(p), p).not.toMatch(/\bredo\b/);
    expect(read('../object-real/run.ts').match(/redo: tag === 'CONF',/g)).toHaveLength(1);
  });
});
