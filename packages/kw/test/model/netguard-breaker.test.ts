import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { FakeStep } from '../../src/adapters/fake.js';
import { NOT_SENT_STOP_STREAK, createConnectBreaker } from '../../src/model/breaker.js';
import { createModelCandidateSource } from '../../src/model/extract.js';
import type { Chunk } from '../../src/ports/types.js';
import { EXTRACT_SYSTEM } from '../helpers/extract-system.js';
import { makeModelEnv, OK_TEXT, scriptOf } from '../helpers/model-env.js';
import type { ModelEnv } from '../helpers/model-env.js';
import { holds } from '../helpers/prop.js';

/**
 * KW5 网络护栏(CONTRACT §19.26-ng):连续 N 次「未发出」尝试 -> 熔断;熔断后零新增预留、零请求;未发出尝试账面为 0。
 * fake 脚本的 retryable 步骤可声明 `usage:{kind:'not_sent'}`(只此一处)。全部合成数据,无网络。
 */
const NOT_SENT: FakeStep = { retryable: { cause: 'network', usage: { kind: 'not_sent' } } };
const NET_UNKNOWN: FakeStep = { retryable: { cause: 'network' } };
const OK: FakeStep = {
  ok: { text: OK_TEXT, usage: { kind: 'exact', input_tokens: 1, output_tokens: 1 } },
};

type Row = { t: string; reason?: string; charged?: number };
const rowsOf = (env: ModelEnv): Row[] =>
  env.mem.exists(env.ledgerPath)
    ? env.mem
        .readText(env.ledgerPath)
        .split('\n')
        .filter((l) => l !== '')
        .map((l) => JSON.parse(l) as Row)
    : [];
const settles = (env: ModelEnv): Row[] => rowsOf(env).filter((r) => r.t === 'settle');

describe('熔断器(M-NETGUARD-BREAKER-STREAK / -RESET)', () => {
  it(`阈值是常量 ${NOT_SENT_STOP_STREAK}:连续第 ${NOT_SENT_STOP_STREAK} 次才打开,打开后不再关闭`, () => {
    expect(NOT_SENT_STOP_STREAK).toBe(5);
    const b = createConnectBreaker();
    for (let i = 0; i < NOT_SENT_STOP_STREAK - 1; i++) b.record(true);
    expect(b.isOpen()).toBe(false);
    b.record(true);
    expect(b.isOpen()).toBe(true);
    b.record(false);
    expect(b.isOpen()).toBe(true);
  });
  it('不连续不累计:4 次未发出 + 1 次其它 + 4 次未发出 -> 不打开', () => {
    const b = createConnectBreaker();
    for (let i = 0; i < 4; i++) b.record(true);
    b.record(false);
    for (let i = 0; i < 4; i++) b.record(true);
    expect(b.isOpen()).toBe(false);
  });
});

describe('管线内熔断(M-NETGUARD-BREAKER-BEFORE-RESERVE / -SAME-PREDICATE)', () => {
  it('max_attempts 3:第一笔 3 次未发出(返回 retryable),第二笔第 2 次尝试触发熔断 -> denied{unreachable};之后零预留、零请求', async () => {
    const env = makeModelEnv({ script: scriptOf(NOT_SENT), maxAttempts: 3 });
    expect(await env.call('u', { out: 10 })).toMatchObject({ kind: 'retryable', cause: 'network' });
    expect(env.reserves.n).toBe(3);
    expect(await env.call('u', { out: 10 })).toEqual({ kind: 'denied', layer: 'unreachable' });
    expect(env.reserves.n).toBe(5);
    expect(env.sent).toHaveLength(5);
    for (let i = 0; i < 3; i++)
      expect(await env.call('u', { out: 10 })).toEqual({ kind: 'denied', layer: 'unreachable' });
    expect(env.reserves.n).toBe(5);
    expect(env.sent).toHaveLength(5);
    expect(env.approvalChecks.n).toBe(5);
    const s = settles(env);
    expect(s).toHaveLength(5);
    expect(s.every((r) => r.reason === 'not_sent' && r.charged === 0)).toBe(true);
    expect(rowsOf(env).filter((r) => r.t === 'reserve')).toHaveLength(5);
  });
  it('负例:未声明未发出的网络失败(usage unknown)不计入熔断,照常全额结算', async () => {
    const env = makeModelEnv({ script: scriptOf(NET_UNKNOWN), maxAttempts: 1 });
    for (let i = 0; i < NOT_SENT_STOP_STREAK + 2; i++)
      expect(await env.call('u', { out: 10, id: `c${i}` })).toMatchObject({ kind: 'retryable' });
    expect(env.reserves.n).toBe(NOT_SENT_STOP_STREAK + 2);
    expect(settles(env).every((r) => r.reason === 'unknown_full' && (r.charged ?? 0) > 0)).toBe(
      true,
    );
  });
  it('负例:中间夹一次成功 -> 计数清零,不熔断', async () => {
    const steps = [
      NOT_SENT,
      NOT_SENT,
      NOT_SENT,
      NOT_SENT,
      OK,
      NOT_SENT,
      NOT_SENT,
      NOT_SENT,
      NOT_SENT,
      OK,
    ];
    const env = makeModelEnv({ script: { responses: [{ match: {}, steps }] }, maxAttempts: 1 });
    const kinds: string[] = [];
    for (let i = 0; i < steps.length; i++)
      kinds.push((await env.call('u', { out: 10, id: `c${i}` })).kind);
    expect(kinds).not.toContain('denied');
    expect(env.reserves.n).toBe(steps.length);
  });
  it('抽取:熔断 -> 块失败 cause unreachable,不记入预算拒绝(M-NETGUARD-EXTRACT-MAP)', async () => {
    const chunk = {
      chunk_id: 'c-1',
      file: 'docs/a.md',
      format: 'md',
      text: 'x',
    } as unknown as Chunk;
    const src = createModelCandidateSource({
      system: EXTRACT_SYSTEM,
      pipeline: { call: () => Promise.resolve({ kind: 'denied', layer: 'unreachable' }) },
      buildId: 'b',
      categoryOf: () => 'docs',
      maxOutputTokens: 10,
    });
    expect(await src.extract(chunk)).toEqual({ kind: 'failed', cause: 'unreachable' });
    expect(src.stats.denied).toEqual([]);
  });
  it('单笔内触发:max_attempts 5 的一笔连续 5 次未发出 -> 第 5 次结算后即 denied{unreachable},不再重试', async () => {
    const env = makeModelEnv({ script: scriptOf(NOT_SENT), maxAttempts: 5 });
    expect(await env.call('u', { out: 10 })).toEqual({ kind: 'denied', layer: 'unreachable' });
    expect(env.reserves.n).toBe(5);
    expect(settles(env)).toHaveLength(5);
  });

  it('属性:任意「未发出 / 未知网络失败 / 成功」序列(每笔 1 次尝试):未发出账面恒 0;熔断恰在第一段连续 N 次未发出之后,之后零新增预留', async () => {
    await holds(
      fc.asyncProperty(
        fc.array(fc.constantFrom('ns', 'net', 'ok'), { minLength: 1, maxLength: 16 }),
        async (seq) => {
          const steps = seq.map((k) => (k === 'ns' ? NOT_SENT : k === 'net' ? NET_UNKNOWN : OK));
          const env = makeModelEnv({
            script: { responses: [{ match: {}, steps }] },
            maxAttempts: 1,
          });
          // 期望的熔断点:第一段连续 N 次 ns 的末位(0 起);没有则 -1
          let run = 0;
          let trip = -1;
          for (let i = 0; i < seq.length && trip < 0; i++) {
            run = seq[i] === 'ns' ? run + 1 : 0;
            if (run >= NOT_SENT_STOP_STREAK) trip = i;
          }
          const out: string[] = [];
          for (let i = 0; i < seq.length; i++) {
            const r = await env.call('u', { out: 10, id: `c${i}` });
            out.push(r.kind === 'denied' ? `denied:${r.layer}` : r.kind);
          }
          const expectedReserves = trip < 0 ? seq.length : trip + 1;
          expect(env.reserves.n).toBe(expectedReserves);
          expect(env.sent).toHaveLength(expectedReserves);
          if (trip >= 0) {
            expect(out.slice(trip)).toEqual(seq.slice(trip).map(() => 'denied:unreachable'));
          } else {
            expect(out).not.toContain('denied:unreachable');
          }
          const s = settles(env);
          expect(s).toHaveLength(expectedReserves);
          const nsSettles = s.filter((r) => r.reason === 'not_sent');
          expect(nsSettles.every((r) => r.charged === 0)).toBe(true);
          expect(nsSettles).toHaveLength(
            seq.slice(0, expectedReserves).filter((k) => k === 'ns').length,
          );
          // 全是未发出的序列:账面总计 0
          if (seq.every((k) => k === 'ns'))
            expect(s.reduce((a, r) => a + (r.charged ?? 0), 0)).toBe(0);
        },
      ),
      { numRuns: 60 },
    );
  });
});
